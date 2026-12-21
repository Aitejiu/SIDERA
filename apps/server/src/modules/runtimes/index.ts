import fs from 'node:fs';
import os from 'node:os';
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
import { getRuntimeBrand, listRuntimeBrands } from '../../shared/runtime-brands.js';
import { isUiClientRequest, wrapUiData, type UiEventBus } from '../../shared/ui-events.js';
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
  readonly preferences?: Record<string, string>;
}

interface RuntimeSettingsState {
  readonly version: 1;
  readonly binaryPaths: Record<string, string>;
  readonly preferences: Record<string, string>;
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
  readonly uiEvents?: UiEventBus;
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

type RuntimeModelWithDefault = RuntimeModelEntry & {
  readonly isDefault?: boolean;
};

export interface UiRuntimeInstall {
  readonly runtimeId: string;
  readonly kind: string;
  readonly version: string;
  readonly executablePath: string;
  readonly installed: boolean;
  readonly brand: ReturnType<typeof getRuntimeBrand>;
  readonly capabilities: {
    readonly version: { readonly status: 'supported' | 'unsupported' };
    readonly session: { readonly status: 'supported' };
    readonly execution: { readonly status: 'supported' };
    readonly resources: { readonly status: 'supported' | 'unsupported' };
    readonly permissionModes: {
      readonly status: 'supported';
      readonly constraints: {
        readonly defaultMode: 'full-access';
        readonly supportedModes: readonly string[];
      };
    };
    readonly manualCompaction: { readonly status: 'supported' | 'unsupported' };
  };
}

export interface UiUpdateItem {
  readonly runtimeId: string;
  readonly kind: string;
  readonly status:
    | 'up_to_date'
    | 'update_available'
    | 'self_managed'
    | 'unsupported'
    | 'check_failed';
  readonly installedVersion: string;
  readonly latestVersion: string;
  readonly updateAvailable: boolean;
  readonly canOneClickUpdate: boolean;
  readonly strategyLabel: string;
  readonly displayCommand: string;
  readonly checkedAt: string;
  readonly reason: string;
}

export interface UiUpdateJob {
  readonly jobId: string;
  readonly runtimeId: string;
  readonly kind: string;
  readonly status: RuntimeUpdateJob['status'];
  readonly previousVersion: string;
  readonly currentVersion: string;
  readonly targetVersion: string;
  readonly strategyLabel: string;
  readonly displayCommand: string;
  readonly outputSummary: string;
  readonly errorMessage: string;
  readonly queuedAt: string;
  readonly migratedRuntimeConfigIds: readonly string[];
  readonly preferenceMigrated: boolean;
}

export function buildUiRuntimeInstall(entry: RuntimeOverviewEntry): UiRuntimeInstall {
  const descriptor = entry.descriptor as unknown as RuntimeDescriptor & {
    readonly label?: string;
    readonly supportsSkillMount?: boolean;
    readonly supportsMcpMount?: boolean;
    readonly supportsReadOnlyMode?: boolean;
    readonly supportsOsSandboxReadOnlyFallback?: boolean;
    readonly supportsManualCompaction?: boolean;
  };
  const capabilities = entry.probe?.capabilities;
  const hasResourceFlags =
    typeof descriptor.supportsSkillMount === 'boolean' ||
    typeof descriptor.supportsMcpMount === 'boolean';
  const supportsResources = hasResourceFlags
    ? descriptor.supportsSkillMount === true || descriptor.supportsMcpMount === true
    : capabilities !== undefined;
  const hasPermissionFlags =
    typeof descriptor.supportsReadOnlyMode === 'boolean' ||
    typeof descriptor.supportsOsSandboxReadOnlyFallback === 'boolean';
  const supportsPlan = hasPermissionFlags
    ? descriptor.supportsReadOnlyMode === true ||
      descriptor.supportsOsSandboxReadOnlyFallback === true
    : capabilities?.supportsNativeReadOnly === true ||
      capabilities?.supportsSandboxReadOnlyFallback === true;
  const supportsManualCompaction =
    typeof descriptor.supportsManualCompaction === 'boolean'
      ? descriptor.supportsManualCompaction
      : capabilities?.manualCompaction === true;
  return {
    runtimeId: entry.id,
    kind: entry.id,
    version: entry.probe?.version || '0.0.0',
    executablePath:
      entry.binaryPath ||
      entry.probe?.binaryPath ||
      entry.descriptor.binaryNames?.[0] ||
      entry.id,
    installed: Boolean(entry.probe?.installed || entry.binaryPath),
    brand: getRuntimeBrand(entry.id, descriptor.brand?.name || descriptor.label || entry.id),
    capabilities: {
      version: { status: entry.probe?.version ? 'supported' : 'unsupported' },
      session: { status: 'supported' },
      execution: { status: 'supported' },
      resources: { status: supportsResources ? 'supported' : 'unsupported' },
      permissionModes: {
        status: 'supported',
        constraints: {
          defaultMode: 'full-access',
          supportedModes: supportsPlan
            ? ['full-access', 'plan', 'inherit']
            : ['full-access', 'inherit']
        }
      },
      manualCompaction: {
        status: supportsManualCompaction ? 'supported' : 'unsupported'
      }
    }
  };
}

function buildUiUpdateJob(job: RuntimeUpdateJob): UiUpdateJob {
  const raw = job as unknown as Record<string, unknown>;
  return {
    jobId: job.id,
    runtimeId: job.runtimeId,
    kind: job.runtimeId,
    status: job.status,
    previousVersion: job.previousVersion || '',
    currentVersion: job.installedVersion || '',
    targetVersion: '',
    strategyLabel: 'CLI Upgrade',
    displayCommand: typeof raw.manualCommand === 'string' ? raw.manualCommand : '',
    outputSummary: job.output || '',
    errorMessage: job.error || '',
    queuedAt: job.queuedAt,
    migratedRuntimeConfigIds: [],
    preferenceMigrated: false
  };
}

function inferProviderId(runtimeId: string): string {
  switch (runtimeId) {
    case 'claude':
      return 'anthropic';
    case 'codex':
      return 'openai';
    case 'antigravity':
      return 'google';
    case 'dsh':
      return 'deepseek';
    case 'muse':
      return 'meta';
    default:
      return runtimeId;
  }
}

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
  const hostHomeDir = options.hostHomeDir ?? os.homedir();
  const dataDir = path.resolve(options.dataDir);
  const l4Dir = path.join(dataDir, 'l4');
  const settingsPath = path.join(l4Dir, 'runtime-settings.json');
  const shimsDir = path.join(l4Dir, 'bin-shims');

  const loadSettings = (): RuntimeSettingsState => {
    const raw = readJsonFile<Partial<RuntimeSettingsFile> | null>(settingsPath, null);
    const binaryPaths: Record<string, string> = {};
    if (raw && typeof raw === 'object' && raw.binaryPaths && typeof raw.binaryPaths === 'object') {
      for (const [runtimeId, value] of Object.entries(raw.binaryPaths)) {
        if (typeof value === 'string' && value.trim().length > 0) {
          binaryPaths[runtimeId] = value;
        }
      }
    }
    const preferences: Record<string, string> = {};
    if (raw && typeof raw === 'object' && raw.preferences && typeof raw.preferences === 'object') {
      for (const [kind, value] of Object.entries(raw.preferences)) {
        if (typeof value === 'string' && value.trim().length > 0) {
          preferences[kind] = value.trim();
        }
      }
    }
    return { version: 1, binaryPaths, preferences };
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
      binaryPaths: settings.binaryPaths,
      preferences: settings.preferences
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

  const listModelsWithTimeout = async (
    runtimeId: string,
    timeoutMs = 2500
  ): Promise<readonly RuntimeModelEntry[]> => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const timeoutPromise = new Promise<readonly RuntimeModelEntry[]>((resolve) => {
        timer = setTimeout(() => resolve([]), timeoutMs);
      });
      const modelsPromise = Promise.resolve()
        .then(() => runtimeEngine.listModels(runtimeId))
        .catch(() => [] as readonly RuntimeModelEntry[]);
      return await Promise.race([modelsPromise, timeoutPromise]);
    } catch {
      return [];
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };

  const readCodexCachedModels = (): RuntimeModelWithDefault[] => {
    const codexDir = path.join(hostHomeDir, '.codex');
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(codexDir, 'models_cache.json'), 'utf8'));
    } catch {
      return [];
    }
    const rawModels = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>).models
        : undefined;
    if (!Array.isArray(rawModels)) return [];
    let defaultSlug: string | null = null;
    try {
      const configToml = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8');
      const match = /^\s*model\s*=\s*["']([^"']+)["']/m.exec(configToml);
      if (match?.[1] && match[1].trim().length > 0) defaultSlug = match[1].trim();
    } catch {
      // Missing/unreadable config.toml falls back to the first cached model.
    }
    const models: RuntimeModelWithDefault[] = [];
    rawModels.forEach((rawEntry, index) => {
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) return;
      const entry = rawEntry as Record<string, unknown>;
      const slug = typeof entry.slug === 'string' ? entry.slug.trim() : '';
      if (!slug) return;
      const displayName =
        typeof entry.display_name === 'string' && entry.display_name.trim().length > 0
          ? entry.display_name.trim()
          : slug;
      const rawLevels = Array.isArray(entry.supported_reasoning_levels)
        ? entry.supported_reasoning_levels
        : [];
      const effortLevels = rawLevels
        .map((level) => {
          if (typeof level === 'string') return level;
          if (level && typeof level === 'object' && !Array.isArray(level)) {
            const effort = (level as Record<string, unknown>).effort;
            return typeof effort === 'string' ? effort : undefined;
          }
          return undefined;
        })
        .filter((level): level is string => typeof level === 'string' && level.length > 0);
      models.push({
        id: slug,
        label: displayName,
        effortLevels,
        isDefault: defaultSlug ? slug === defaultSlug : index === 0
      });
    });
    return models;
  };

  const resolveRuntimeModels = async (
    runtimeId: string
  ): Promise<RuntimeModelWithDefault[]> => {
    let models: RuntimeModelWithDefault[] = [...(await listModelsWithTimeout(runtimeId))];
    if (runtimeId === 'antigravity' && models.length === 0) {
      models = [{ ...ANTIGRAVITY_FALLBACK_MODEL }];
    }
    if (runtimeId === 'codex' && models.length === 0) {
      models = readCodexCachedModels();
    }
    return models;
  };

  const overviewEntry = (descriptor: RuntimeDescriptor): RuntimeOverviewEntry => ({
    id: descriptor.id,
    descriptor,
    probe: probes.get(descriptor.id) ?? null,
    binaryPath: settings.binaryPaths[descriptor.id] ?? null
  });

  const overviewEntries = (): readonly RuntimeOverviewEntry[] =>
    runtimeEngine.listDescriptors().map(overviewEntry);

  const effectivePreferences = (): Record<string, string> => {
    const preferences: Record<string, string> = {};
    for (const descriptor of runtimeEngine.listDescriptors()) {
      preferences[descriptor.id] = settings.preferences[descriptor.id] ?? descriptor.id;
    }
    for (const [kind, runtimeId] of Object.entries(settings.preferences)) {
      if (!Object.hasOwn(preferences, kind)) preferences[kind] = runtimeId;
    }
    return preferences;
  };

  const buildUiInstalls = (): readonly UiRuntimeInstall[] => {
    const entries = overviewEntries();
    const configured = entries.filter(
      (entry) => entry.probe?.installed === true || entry.binaryPath !== null
    );
    return (configured.length > 0 ? configured : entries).map(buildUiRuntimeInstall);
  };

  const validateExecutablePath = (raw: string): string => {
    if (raw.includes('\0')) throw badRequest('binaryPath must not contain NUL bytes');
    const target = path.resolve(raw.trim());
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
    return target;
  };

  const checkRuntimeUpdate = async (
    runtimeId: string
  ): Promise<{ readonly info: RuntimeUpdateInfo | null; readonly failed: boolean; readonly error?: string }> => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const timeoutPromise = new Promise<{ readonly timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), checkUpdateTimeoutMs);
      });
      const result = await Promise.race([
        Promise.resolve()
          .then(() => runtimeEngine.checkUpdate(runtimeId))
          .then((info) => ({ timedOut: false as const, info })),
        timeoutPromise
      ]);
      if (result.timedOut) return { info: null, failed: false };
      return { info: result.info ?? null, failed: false };
    } catch (error) {
      return {
        info: null,
        failed: true,
        error: error instanceof Error ? error.message : String(error)
      };
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };

  const buildUiUpdateItem = async (entry: RuntimeOverviewEntry): Promise<UiUpdateItem> => {
    const checkedAt = new Date().toISOString();
    const probeVersion = entry.probe?.version;
    const checked = await checkRuntimeUpdate(entry.id);
    if (checked.failed) {
      return {
        runtimeId: entry.id,
        kind: entry.id,
        status: 'check_failed',
        installedVersion: probeVersion || '0.0.0',
        latestVersion: '',
        updateAvailable: false,
        canOneClickUpdate: false,
        strategyLabel: 'CLI Upgrade',
        displayCommand: '',
        checkedAt,
        reason: checked.error || 'check_failed'
      };
    }
    const info = checked.info;
    if (!info) {
      return {
        runtimeId: entry.id,
        kind: entry.id,
        status: 'unsupported',
        installedVersion: probeVersion || '0.0.0',
        latestVersion: probeVersion || '0.0.0',
        updateAvailable: false,
        canOneClickUpdate: false,
        strategyLabel: 'CLI Upgrade',
        displayCommand: '',
        checkedAt,
        reason: ''
      };
    }
    const installedVersion = info.currentVersion || probeVersion || '0.0.0';
    const latestVersion = info.latestVersion || installedVersion;
    const updateAvailable = info.updateAvailable === true;
    const status = info.managedExternally
      ? 'self_managed'
      : updateAvailable
        ? 'update_available'
        : 'up_to_date';
    return {
      runtimeId: entry.id,
      kind: entry.id,
      status,
      installedVersion,
      latestVersion,
      updateAvailable,
      canOneClickUpdate: status === 'update_available',
      strategyLabel: 'CLI Upgrade',
      displayCommand: '',
      checkedAt,
      reason: info.unavailableReason || ''
    };
  };

  let cachedUpdates: { fetchedAtMs: number; items: Record<string, UiUpdateItem> } | null = null;
  const UPDATE_CACHE_TTL_MS = 60_000;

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
    refreshProbe,
    onJobChanged: () => {
      cachedUpdates = null;
      options.uiEvents?.publish('runtimes.updates_changed', {});
    }
  });

  return {
    name: 'runtimes',

    dispose(): void {
      updateJobs.dispose();
    },

    register(app: FastifyInstance): void {
      app.get('/api/runtime-brands', async () => wrapUiData(listRuntimeBrands()));

      app.get('/api/runtimes', async (request) => {
        await ensureProbes();
        if (isUiClientRequest(request)) {
          return {
            ok: true,
            data: buildUiInstalls(),
            preferences: effectivePreferences(),
            runtimes: overviewEntries()
          };
        }
        return { runtimes: overviewEntries() };
      });

      app.post('/api/runtimes', async (request) => {
        const body = asRecord(request.body);
        if (typeof body.kind !== 'string' || body.kind.trim().length === 0) {
          throw badRequest('kind must be a non-empty string');
        }
        const descriptor = getDescriptorOrThrow(body.kind.trim());
        if (typeof body.executablePath !== 'string' || body.executablePath.trim().length === 0) {
          throw badRequest('executablePath must be a non-empty string');
        }
        const target = validateExecutablePath(body.executablePath.trim());
        applyOverride(descriptor, target);
        settings = {
          ...settings,
          binaryPaths: { ...settings.binaryPaths, [descriptor.id]: target }
        };
        saveSettings();
        await refreshProbe(descriptor.id);
        options.uiEvents?.publish('catalog.changed', { resource: 'runtimes' });
        return wrapUiData(buildUiRuntimeInstall(overviewEntry(descriptor)));
      });

      app.post('/api/runtimes/sync', async () => {
        await refreshAllProbes();
        cachedUpdates = null;
        options.uiEvents?.publish('catalog.changed', { resource: 'runtimes' });
        return wrapUiData({ synced: true, count: buildUiInstalls().length });
      });

      app.put('/api/runtimes/preferences/:kind', async (request) => {
        const params = (request.params ?? {}) as { kind?: string };
        const kind = typeof params.kind === 'string' ? params.kind.trim() : '';
        if (kind.length === 0) throw badRequest('kind is required');
        getDescriptorOrThrow(kind);
        const body = asRecord(request.body);
        if (typeof body.runtimeId !== 'string' || body.runtimeId.trim().length === 0) {
          throw badRequest('runtimeId must be a non-empty string');
        }
        const runtimeId = body.runtimeId.trim();
        getDescriptorOrThrow(runtimeId);
        settings = {
          ...settings,
          preferences: { ...settings.preferences, [kind]: runtimeId }
        };
        saveSettings();
        options.uiEvents?.publish('catalog.changed', { resource: 'runtimes' });
        return wrapUiData({ kind, runtimeId });
      });

      app.get('/api/runtimes/updates', async (request) => {
        const query = optionalRecord(request.query, 'Query parameters');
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
        await ensureProbes();
        if (
          !refresh &&
          cachedUpdates !== null &&
          Date.now() - cachedUpdates.fetchedAtMs < UPDATE_CACHE_TTL_MS
        ) {
          const jobsRecord: Record<string, UiUpdateJob> = {};
          for (const job of updateJobs.list()) jobsRecord[job.id] = buildUiUpdateJob(job);
          return wrapUiData({ items: cachedUpdates.items, jobs: jobsRecord });
        }
        const entries = overviewEntries().filter(
          (entry) => entry.probe?.installed === true || entry.binaryPath !== null
        );
        const items: Record<string, UiUpdateItem> = {};
        for (const entry of entries) {
          items[entry.id] = await buildUiUpdateItem(entry);
        }
        cachedUpdates = { fetchedAtMs: Date.now(), items };
        const jobsRecord: Record<string, UiUpdateJob> = {};
        for (const job of updateJobs.list()) jobsRecord[job.id] = buildUiUpdateJob(job);
        return wrapUiData({ items, jobs: jobsRecord });
      });

      app.post('/api/runtimes/updates/batch', async (request) => {
        const body = asRecord(request.body);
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
          getDescriptorOrThrow(id);
          requested.push(id);
        }
        const jobs = requested.length > 0 ? updateJobs.enqueue(requested) : [];
        if (jobs.length > 0) {
          cachedUpdates = null;
          options.uiEvents?.publish('runtimes.updates_changed', {});
        }
        return wrapUiData({ jobs: jobs.map(buildUiUpdateJob) });
      });

      app.post('/api/runtimes/:runtimeId/update', async (request) => {
        const params = (request.params ?? {}) as { runtimeId?: string };
        const runtimeId = typeof params.runtimeId === 'string' ? params.runtimeId.trim() : '';
        if (runtimeId.length === 0) throw badRequest('runtimeId is required');
        getDescriptorOrThrow(runtimeId);
        const jobs = updateJobs.enqueue([runtimeId]);
        cachedUpdates = null;
        options.uiEvents?.publish('runtimes.updates_changed', {});
        return wrapUiData(buildUiUpdateJob(jobs[0]!));
      });

      app.get('/api/runtimes/usage', async (request) => {
        const query = parseUsageAnalyticsQuery(request.query);
        const analytics = await usageAnalytics.getAnalytics(query);
        if (!isUiClientRequest(request)) return analytics;
        return wrapUiData({
          computedAt: analytics.computedAt,
          refreshing: false,
          availableProviders: analytics.availableProviders.map((providerId) => ({ providerId })),
          totals: {
            ...analytics.totals,
            succeeded: analytics.totals.completedRequests,
            failed: analytics.totals.failedRequests
          },
          series: analytics.series.map((day) => ({
            date: day.date,
            totalTokens: day.totals.totalTokens,
            costUsd: day.totals.costUsd,
            byModel: Object.entries(day.byModel).map(([modelKey, bucket]) => ({
              modelKey,
              totalTokens: bucket.totalTokens,
              costUsd: bucket.costUsd
            }))
          })),
          byModel: analytics.byModel.map((row) => ({
            modelKey: `${row.provider || 'unknown'}/${row.key}`,
            modelId: row.model || row.key,
            providerId: row.provider || 'unknown',
            sessions: row.sessions,
            requests: row.requests,
            totalTokens: row.totalTokens,
            costUsd: row.costUsd,
            priced: row.unpricedRequests < row.requests || row.costUsd > 0
          })),
          byProvider: analytics.byProvider.map((row) => ({
            providerId: row.key,
            sessions: row.sessions,
            requests: row.requests,
            totalTokens: row.totalTokens,
            costUsd: row.costUsd,
            priced: true
          })),
          byRuntimeKind: analytics.byRuntimeKind.map((row) => ({
            kind: row.key,
            sessions: row.sessions,
            requests: row.requests,
            totalTokens: row.totalTokens,
            costUsd: row.costUsd,
            priced: true
          })),
          byRole: analytics.byRole.map((row) => ({
            roleId: row.roleId || row.key,
            name: row.roleName || row.label,
            sessions: row.sessions,
            requests: row.requests,
            totalTokens: row.totalTokens,
            costUsd: row.costUsd,
            priced: true
          }))
        });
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
        settings = { ...settings, binaryPaths: nextBinaryPaths };
        saveSettings();
        const probe = await refreshProbe(runtimeId);
        options.uiEvents?.publish('catalog.changed', { resource: 'runtimes' });
        return {
          id: descriptor.id,
          descriptor,
          probe,
          binaryPath: target
        };
      });

      app.get('/api/runtimes/:runtimeId/auth-status', async (request) => {
        const params = (request.params ?? {}) as { runtimeId?: string };
        const runtimeId = typeof params.runtimeId === 'string' ? params.runtimeId.trim() : '';
        if (runtimeId.length === 0) throw badRequest('runtimeId is required');
        getDescriptorOrThrow(runtimeId);
        const [auth, models] = await Promise.all([
          runtimeEngine.authStatus(runtimeId),
          resolveRuntimeModels(runtimeId)
        ]);
        const providerId = inferProviderId(runtimeId);
        return wrapUiData({
          runtimeId,
          checkedAt: new Date().toISOString(),
          auth: {
            providerId,
            status: auth.authenticated ? 'present' : 'missing',
            connectionCount: auth.authenticated ? 1 : 0,
            ...(auth.method !== undefined ? { method: auth.method } : {}),
            ...(auth.accountLabel !== undefined ? { accountLabel: auth.accountLabel } : {})
          },
          models: models.map((model, index) => {
            const raw = model as unknown as Record<string, unknown>;
            const supportedEfforts = Array.isArray(raw.supportedEfforts)
              ? raw.supportedEfforts.filter((entry): entry is string => typeof entry === 'string')
              : Array.isArray(model.effortLevels) && model.effortLevels.length > 0
                ? [...model.effortLevels]
                : ['low', 'medium', 'high'];
            return {
              providerId:
                typeof raw.provider === 'string' && raw.provider.trim().length > 0
                  ? raw.provider
                  : providerId,
              modelId: model.id,
              displayName: model.label || model.id,
              isDefault:
                typeof raw.isDefault === 'boolean' ? raw.isDefault : index === 0,
              efforts: supportedEfforts
            };
          })
        });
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
        const models = await resolveRuntimeModels(runtimeId);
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
