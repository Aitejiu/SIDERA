import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type {
  RuntimeDescriptor,
  RuntimeEngine,
  RuntimeModelEntry,
  RuntimeProbeResult,
  RuntimeUpdateInfo
} from '@sidera/runtime';
import { ensureDir0700, readJsonFile, writeJsonAtomic0600 } from '../../shared/atomic-json.js';
import { asRecord, badRequest, notFound, optionalRecord } from '../../shared/http-errors.js';
import type { OarVersionCheckerPort } from '../../shared/oar-version-checker.js';

export interface RuntimeSettingsFile {
  readonly version: 1;
  readonly binaryPaths: Record<string, string>;
}

export interface RuntimeOverviewEntry {
  readonly id: string;
  readonly descriptor: RuntimeDescriptor;
  readonly probe: RuntimeProbeResult | null;
  readonly binaryPath: string | null;
}

export interface RuntimesModuleOptions {
  readonly runtimeEngine: RuntimeEngine;
  readonly dataDir: string;
  readonly runtimeHostEnv: NodeJS.ProcessEnv;
  readonly oarVersionChecker: OarVersionCheckerPort;
  readonly checkUpdateTimeoutMs?: number;
}

export interface RuntimesModule {
  readonly name: 'runtimes';
  register(app: FastifyInstance): void;
}

const ANTIGRAVITY_FALLBACK_MODEL: RuntimeModelEntry = {
  id: 'gemini-4-neon',
  label: 'Gemini 4 Neon'
};

export function createRuntimesModule(options: RuntimesModuleOptions): RuntimesModule {
  const { runtimeEngine, runtimeHostEnv, oarVersionChecker } = options;
  const checkUpdateTimeoutMs = options.checkUpdateTimeoutMs ?? 4_500;
  const dataDir = path.resolve(options.dataDir);
  const l4Dir = path.join(dataDir, 'l4');
  const settingsPath = path.join(l4Dir, 'runtime-settings.json');
  const shimsDir = path.join(l4Dir, 'bin-shims');

  const loadSettings = (): RuntimeSettingsFile => {
    const raw = readJsonFile<Partial<RuntimeSettingsFile> | null>(settingsPath, null);
    const binaryPaths: Record<string, string> = {};
    if (raw && typeof raw === 'object' && raw.binaryPaths && typeof raw.binaryPaths === 'object') {
      for (const [runtimeId, value] of Object.entries(raw.binaryPaths)) {
        if (typeof value === 'string' && value.trim().length > 0) {
          binaryPaths[runtimeId] = value;
        }
      }
    }
    return { version: 1, binaryPaths };
  };

  let settings = loadSettings();
  const probes = new Map<string, RuntimeProbeResult>();
  const initialOverrideEnv = new Map<string, string | undefined>();
  for (const descriptor of runtimeEngine.listDescriptors()) {
    if (descriptor.binaryOverrideEnv) {
      initialOverrideEnv.set(descriptor.binaryOverrideEnv, runtimeHostEnv[descriptor.binaryOverrideEnv]);
    }
  }

  const ensureShimsDir = (): void => {
    ensureDir0700(shimsDir);
    try {
      fs.chmodSync(shimsDir, 0o700);
    } catch {
      // Best-effort mode enforcement.
    }
  };

  const prependShimsToPath = (): void => {
    ensureShimsDir();
    const current = runtimeHostEnv.PATH ?? '';
    if (current === shimsDir || current.startsWith(`${shimsDir}${path.delimiter}`)) return;
    runtimeHostEnv.PATH = current.length > 0 ? `${shimsDir}${path.delimiter}${current}` : shimsDir;
  };

  const removePathIfExists = (targetPath: string): void => {
    try {
      fs.lstatSync(targetPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    try {
      fs.unlinkSync(targetPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return;
      if (code === 'EISDIR' || code === 'EPERM') {
        fs.rmSync(targetPath, { recursive: true, force: true });
        return;
      }
      throw err;
    }
  };

  const safeShimNames = (descriptor: RuntimeDescriptor): readonly string[] => {
    const names = new Set<string>();
    const addName = (raw: unknown): void => {
      if (typeof raw !== 'string') return;
      const trimmed = raw.trim();
      if (
        trimmed.length === 0 ||
        trimmed === '.' ||
        trimmed === '..' ||
        trimmed.includes('/') ||
        trimmed.includes('\\') ||
        trimmed.includes('\0')
      ) {
        return;
      }
      names.add(trimmed);
    };
    addName(descriptor.id);
    for (const name of descriptor.binaryNames ?? []) addName(name);
    return [...names];
  };

  const applyOverride = (descriptor: RuntimeDescriptor, binaryPath: string | null): void => {
    ensureShimsDir();
    const shimNames = safeShimNames(descriptor);
    for (const name of shimNames) {
      removePathIfExists(path.join(shimsDir, name));
    }
    if (binaryPath !== null) {
      for (const name of shimNames) {
        fs.symlinkSync(binaryPath, path.join(shimsDir, name));
      }
    }
    if (descriptor.binaryOverrideEnv) {
      if (binaryPath !== null) {
        runtimeHostEnv[descriptor.binaryOverrideEnv] = binaryPath;
      } else {
        const original = initialOverrideEnv.get(descriptor.binaryOverrideEnv);
        if (original !== undefined) {
          runtimeHostEnv[descriptor.binaryOverrideEnv] = original;
        } else {
          delete runtimeHostEnv[descriptor.binaryOverrideEnv];
        }
      }
    }
    prependShimsToPath();
  };

  const saveSettings = (): void => {
    writeJsonAtomic0600(settingsPath, {
      version: 1,
      binaryPaths: settings.binaryPaths
    });
  };

  // Apply persisted binary path overrides on boot.
  prependShimsToPath();
  const activeShimNames = new Set<string>();
  for (const [runtimeId, binaryPath] of Object.entries(settings.binaryPaths)) {
    const descriptor = runtimeEngine.getDescriptor(runtimeId);
    if (descriptor) {
      for (const name of safeShimNames(descriptor)) activeShimNames.add(name);
      try {
        applyOverride(descriptor, binaryPath);
      } catch {
        // Keep booting even if a persisted shim target became unavailable.
      }
    }
  }
  // Sweep stale shims for overrides that were removed outside the API.
  try {
    for (const entry of fs.readdirSync(shimsDir)) {
      if (entry === 'sidera' || activeShimNames.has(entry)) continue;
      removePathIfExists(path.join(shimsDir, entry));
    }
  } catch {
    // Best-effort stale shim cleanup.
  }

  const getDescriptorOrThrow = (runtimeId: string): RuntimeDescriptor => {
    const descriptor = runtimeEngine.getDescriptor(runtimeId);
    if (!descriptor) {
      throw notFound(`Runtime not found: ${runtimeId}`, 'runtime_not_found');
    }
    return descriptor;
  };

  const refreshProbe = async (runtimeId: string): Promise<RuntimeProbeResult> => {
    const descriptor = getDescriptorOrThrow(runtimeId);
    const result = await runtimeEngine.probe(descriptor.id);
    probes.set(descriptor.id, result);
    return result;
  };

  const refreshAllProbes = async (): Promise<readonly RuntimeProbeResult[]> => {
    const results = await runtimeEngine.probeAll();
    for (const result of results) {
      probes.set(result.runtimeId, result);
    }
    return results;
  };

  const ensureProbes = async (): Promise<void> => {
    if (probes.size > 0) return;
    await refreshAllProbes();
  };

  const checkUpdateWithTimeout = async (
    runtimeId: string
  ): Promise<RuntimeUpdateInfo | null> => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const timeoutPromise = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), checkUpdateTimeoutMs);
      });
      const updatePromise = Promise.resolve()
        .then(() => runtimeEngine.checkUpdate(runtimeId))
        .catch(() => null);
      return await Promise.race([updatePromise, timeoutPromise]);
    } catch {
      return null;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };

  const overviewEntry = (descriptor: RuntimeDescriptor): RuntimeOverviewEntry => ({
    id: descriptor.id,
    descriptor,
    probe: probes.get(descriptor.id) ?? null,
    binaryPath: settings.binaryPaths[descriptor.id] ?? null
  });

  const overviewEntries = (): readonly RuntimeOverviewEntry[] =>
    runtimeEngine.listDescriptors().map(overviewEntry);

  return {
    name: 'runtimes',

    register(app: FastifyInstance): void {
      app.get('/api/runtimes', async () => {
        await ensureProbes();
        return { runtimes: overviewEntries() };
      });

      app.post('/api/runtimes/probe', async (request) => {
        const body = optionalRecord(request.body);
        if (body.runtimeId !== undefined) {
          if (typeof body.runtimeId !== 'string' || body.runtimeId.trim().length === 0) {
            throw badRequest('runtimeId must be a non-empty string');
          }
          const runtimeId = body.runtimeId.trim();
          getDescriptorOrThrow(runtimeId);
          const probe = await refreshProbe(runtimeId);
          return { probes: [probe], runtimes: overviewEntries() };
        }
        const fresh = await refreshAllProbes();
        return { probes: fresh, runtimes: overviewEntries() };
      });

      app.put('/api/runtimes/:runtimeId/binary-path', async (request) => {
        const params = (request.params ?? {}) as { runtimeId?: string };
        const runtimeId = typeof params.runtimeId === 'string' ? params.runtimeId.trim() : '';
        if (runtimeId.length === 0) throw badRequest('runtimeId is required');
        const descriptor = getDescriptorOrThrow(runtimeId);
        const body = asRecord(request.body);
        if (!Object.hasOwn(body, 'binaryPath')) {
          throw badRequest('binaryPath is required (string or null)');
        }
        const raw = body.binaryPath;
        if (raw !== null && typeof raw !== 'string') {
          throw badRequest('binaryPath must be a string or null');
        }
        let target: string | null = null;
        if (typeof raw === 'string' && raw.trim().length > 0) {
          if (raw.includes('\0')) throw badRequest('binaryPath must not contain NUL bytes');
          target = path.resolve(raw.trim());
          let stat: fs.Stats;
          try {
            stat = fs.statSync(target);
          } catch {
            throw badRequest(`Binary path does not exist: ${target}`, 'binary_not_found');
          }
          if (!stat.isFile()) {
            throw badRequest('Binary path must point to a regular file', 'binary_not_file');
          }
          try {
            fs.accessSync(target, fs.constants.X_OK);
          } catch {
            throw badRequest('Binary path is not executable', 'binary_not_executable');
          }
        }

        applyOverride(descriptor, target);
        const nextBinaryPaths = { ...settings.binaryPaths };
        if (target !== null) {
          nextBinaryPaths[runtimeId] = target;
        } else {
          delete nextBinaryPaths[runtimeId];
        }
        settings = { version: 1, binaryPaths: nextBinaryPaths };
        saveSettings();
        const probe = await refreshProbe(runtimeId);
        return {
          id: descriptor.id,
          descriptor,
          probe,
          binaryPath: target
        };
      });

      app.get('/api/runtimes/:runtimeId/auth', async (request) => {
        const params = (request.params ?? {}) as { runtimeId?: string };
        const runtimeId = typeof params.runtimeId === 'string' ? params.runtimeId.trim() : '';
        if (runtimeId.length === 0) throw badRequest('runtimeId is required');
        getDescriptorOrThrow(runtimeId);
        return runtimeEngine.authStatus(runtimeId);
      });

      app.get('/api/runtimes/:runtimeId/models', async (request) => {
        const params = (request.params ?? {}) as { runtimeId?: string };
        const runtimeId = typeof params.runtimeId === 'string' ? params.runtimeId.trim() : '';
        if (runtimeId.length === 0) throw badRequest('runtimeId is required');
        getDescriptorOrThrow(runtimeId);
        let models = [...(await runtimeEngine.listModels(runtimeId))];
        if (runtimeId === 'antigravity' && models.length === 0) {
          models = [{ ...ANTIGRAVITY_FALLBACK_MODEL }];
        }
        return { runtimeId, models };
      });

      app.get('/api/runtimes/:runtimeId/usage', async (request) => {
        const params = (request.params ?? {}) as { runtimeId?: string };
        const runtimeId = typeof params.runtimeId === 'string' ? params.runtimeId.trim() : '';
        if (runtimeId.length === 0) throw badRequest('runtimeId is required');
        getDescriptorOrThrow(runtimeId);
        return runtimeEngine.accountUsage(runtimeId);
      });

      app.post('/api/runtimes/check-updates', async () => {
        await ensureProbes();
        const descriptors = runtimeEngine.listDescriptors();
        const installed = descriptors.filter(
          (descriptor) => probes.get(descriptor.id)?.installed === true
        );
        const [oarDriver, runtimeUpdates] = await Promise.all([
          oarVersionChecker.check(),
          Promise.all(
            installed.map(async (descriptor) => {
              const info = await checkUpdateWithTimeout(descriptor.id);
              return [descriptor.id, info] as const;
            })
          )
        ]);
        const runtimes: Record<string, RuntimeUpdateInfo | null> = {};
        for (const [runtimeId, info] of runtimeUpdates) {
          runtimes[runtimeId] = info;
        }
        return {
          checkedAt: new Date().toISOString(),
          oarDriver,
          runtimes
        };
      });
    }
  };
}
