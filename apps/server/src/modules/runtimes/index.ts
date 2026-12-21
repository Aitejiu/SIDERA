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
import { createHostUsageScanner } from '../../shared/host-usage-scanner.js';
import { asRecord, badRequest, notFound, optionalRecord } from '../../shared/http-errors.js';
import type { OarVersionCheckerPort } from '../../shared/oar-version-checker.js';
import type {
  HostUsageScannerPort,
  SideraUsageReaderPort
} from '../../shared/usage-ports.js';
import {
  createRuntimeUpdateJobManager,
  type RuntimeUpdateJob
} from './update-jobs.js';
import {
  createUsageAnalyticsManager,
  type UsageAnalyticsQuery,
  type UsageScope
} from './usage-analytics.js';

export type { RuntimeUpdateJob, RuntimeUpdateJobStatus } from './update-jobs.js';
export type {
  UsageAnalyticsQuery,
  UsageScope
} from './usage-analytics.js';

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
  readonly sideraUsageReader?: SideraUsageReaderPort;
  readonly hostUsageScanner?: HostUsageScannerPort;
  readonly hostHomeDir?: string;
  readonly usageCacheTtlMs?: number;
}

export interface RuntimesModule {
  readonly name: 'runtimes';
  register(app: FastifyInstance): void;
  dispose(): void;
}

const ANTIGRAVITY_FALLBACK_MODEL: RuntimeModelEntry = {
  id: 'gemini-4-neon',
  label: 'Gemini 4 Neon'
};

function parseUsageAnalyticsQuery(rawQuery: unknown): UsageAnalyticsQuery {
  const query = optionalRecord(rawQuery, 'Query parameters');
  let kind = 'all';
  if (query.kind !== undefined && query.kind !== null && query.kind !== '') {
    if (typeof query.kind !== 'string') {
      throw badRequest('kind must be a string');
    }
    const trimmed = query.kind.trim().toLowerCase();
    kind = trimmed.length > 0 ? trimmed : 'all';
  }

  let days = 30;
  if (query.days !== undefined && query.days !== null && query.days !== '') {
    const rawDays =
      typeof query.days === 'number'
        ? query.days
        : typeof query.days === 'string'
          ? Number(query.days)
          : Number.NaN;
    if (rawDays !== 7 && rawDays !== 30 && rawDays !== 90) {
      throw badRequest('days must be 7, 30, or 90');
    }
    days = rawDays;
  }

  let scope: UsageScope = 'all';
  if (query.scope !== undefined && query.scope !== null && query.scope !== '') {
    if (query.scope !== 'all' && query.scope !== 'sidera' && query.scope !== 'local') {
      throw badRequest('scope must be all, sidera, or local');
    }
    scope = query.scope;
  }

  let provider: string | null = null;
  if (query.provider !== undefined && query.provider !== null && query.provider !== '') {
    if (typeof query.provider !== 'string') {
      throw badRequest('provider must be a string');
    }
    const trimmed = query.provider.trim().toLowerCase();
    provider = trimmed.length === 0 || trimmed === 'all' ? null : trimmed;
  }

  let refresh = false;
  if (query.refresh !== undefined && query.refresh !== null && query.refresh !== '') {
    if (
      query.refresh === '1' ||
      query.refresh === 'true' ||
      query.refresh === 1 ||
      query.refresh === true
    ) {
      refresh = true;
    } else if (
      query.refresh === '0' ||
      query.refresh === 'false' ||
      query.refresh === 0 ||
      query.refresh === false
    ) {
      refresh = false;
    } else {
      throw badRequest('refresh must be 0 or 1');
    }
  }

  return { kind, days, scope, provider, refresh };
}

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

  const hostUsageScanner =
    options.hostUsageScanner ??
    createHostUsageScanner(
      options.hostHomeDir ? { hostHomeDir: options.hostHomeDir } : {}
    );
  const usageAnalytics = createUsageAnalyticsManager({
    dataDir,
    ...(options.hostHomeDir ? { hostHomeDir: options.hostHomeDir } : {}),
    ...(options.sideraUsageReader ? { sideraUsageReader: options.sideraUsageReader } : {}),
    hostUsageScanner,
    ...(options.usageCacheTtlMs !== undefined
      ? { cacheTtlMs: options.usageCacheTtlMs }
      : {})
  });
  const updateJobs = createRuntimeUpdateJobManager({
    runtimeEngine,
    dataDir,
    refreshProbe
  });

  return {
    name: 'runtimes',

    dispose(): void {
      updateJobs.dispose();
    },

    register(app: FastifyInstance): void {
      app.get('/api/runtimes', async () => {
        await ensureProbes();
        return { runtimes: overviewEntries() };
      });

      app.get('/api/runtimes/usage', async (request) => {
        const query = parseUsageAnalyticsQuery(request.query);
        return usageAnalytics.getAnalytics(query);
      });

      app.get('/api/runtimes/update-jobs', async () => ({
        jobs: updateJobs.list()
      }));

      app.post('/api/runtimes/update-jobs', async (request) => {
        const body = optionalRecord(request.body);
        let runtimeIds: string[];
        if (body.runtimeIds !== undefined && body.runtimeIds !== null) {
          if (!Array.isArray(body.runtimeIds)) {
            throw badRequest('runtimeIds must be an array of runtime IDs');
          }
          const seen = new Set<string>();
          const requested: string[] = [];
          for (const entry of body.runtimeIds) {
            if (typeof entry !== 'string' || entry.trim().length === 0) {
              throw badRequest('runtimeIds entries must be non-empty strings');
            }
            const id = entry.trim();
            if (seen.has(id)) continue;
            seen.add(id);
            requested.push(id);
          }
          for (const id of requested) {
            getDescriptorOrThrow(id);
          }
          runtimeIds = requested;
        } else {
          await ensureProbes();
          runtimeIds = runtimeEngine
            .listDescriptors()
            .filter((descriptor) => probes.get(descriptor.id)?.installed === true)
            .map((descriptor) => descriptor.id);
        }
        if (runtimeIds.length === 0) {
          return { jobs: [] };
        }
        const jobs = updateJobs.enqueue(runtimeIds);
        return { jobs };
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
