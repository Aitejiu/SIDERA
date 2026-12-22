import { createHash, randomBytes } from 'node:crypto';
import fsSync, {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type {
  HostUsageRecord,
  HostUsageScannerPort,
  SideraRoleCatalogSummary,
  SideraUsageReaderPort,
  SideraUsageRecord
} from '../../../shared/usage-ports.js';
import {
  DEFAULT_NATIVE_USAGE_CACHE_WINDOW_DAYS,
  NATIVE_HISTORICAL_USAGE_KINDS,
  NativeHistoricalUsageCache,
  defaultClaudeConfigDir,
  defaultCodexHome,
  defaultNativeDataDirectory,
  readNativeHistoricalUsage,
  type NativeHistoricalUsageRecord
} from './native-usage-reader.js';
import type {
  RuntimeAnalyticsDays,
  RuntimeAnalyticsKindRow,
  RuntimeAnalyticsModelRow,
  RuntimeAnalyticsProviderOption,
  RuntimeAnalyticsProviderRow,
  RuntimeAnalyticsQuery,
  RuntimeAnalyticsRoleRow,
  RuntimeAnalyticsScope,
  RuntimeAnalyticsScopeCounter,
  RuntimeAnalyticsSeriesBucket,
  RuntimeAnalyticsSeriesKindSlice,
  RuntimeAnalyticsSeriesModelSlice,
  RuntimeAnalyticsSeriesProviderSlice,
  RuntimeAnalyticsSummary,
  RuntimeUsageAnalytics
} from './contracts.js';
import { computeCostSplit } from './pricing.js';

const CACHE_FILE_NAME = 'runtime-usage-analytics-cache.json';
const CACHE_SCHEMA_VERSION = 1;
const HORIZON_DAYS = DEFAULT_NATIVE_USAGE_CACHE_WINDOW_DAYS;
const DAY_MS = 86_400_000;
const MAX_FINGERPRINT_DEPTH = 8;
const MAX_FINGERPRINT_ENTRIES = 5_000;
const DEFAULT_CACHE_TTL_MS = 10_000;

export interface RuntimeUsageAnalyticsServiceOptions {
  readonly dataDir: string;
  readonly sideraUsageReader?: SideraUsageReaderPort;
  readonly hostUsageScanner?: HostUsageScannerPort;
  readonly hostHomeDir?: string;
  readonly nativeHistoricalUsage?: {
    readonly enabled?: boolean;
    readonly homeDir?: string;
    readonly env?: NodeJS.ProcessEnv;
  };
  readonly nativeDataDirectory?: string;
  readonly codexHomeDirectory?: string;
  readonly codexEnvironment?: Readonly<Record<string, string>>;
  readonly claudeConfigDirectory?: string;
  readonly claudeEnvironment?: Readonly<Record<string, string>>;
  readonly piAgentDirectory?: string;
  readonly piEnvironment?: Readonly<Record<string, string>>;
  readonly runtimeEnvironmentOverrides?: Readonly<
    Record<string, Readonly<Record<string, string>>>
  >;
  readonly listRoleSummaries?: () =>
    | Promise<readonly SideraRoleCatalogSummary[]>
    | readonly SideraRoleCatalogSummary[];
  readonly now?: () => Date;
  readonly onUpdated?: (computedAt: string) => void;
  readonly usageCacheTtlMs?: number;
  readonly cacheTtlMs?: number;
}

interface AnalyticsSourceFingerprint {
  readonly sideraDb: string;
  readonly nativeFs: string;
}

interface PreAggregatedUsageCell {
  readonly date: string;
  readonly source: 'sidera' | 'local';
  readonly kind: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly scopeId: string | null;
  readonly roleName?: string | null;
  readonly requests: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly running: number;
  readonly inputTokens: number;
  readonly uncachedInputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly baseCostUsd: number;
  readonly cacheSavingsUsd: number;
  readonly pricedRequests: number;
  readonly unpricedRequests: number;
  readonly lastUsedAt: string;
  readonly sessionIds: readonly number[];
}

interface PersistedAnalyticsSnapshot {
  readonly version: typeof CACHE_SCHEMA_VERSION;
  readonly computedAt: string;
  readonly windowEndDate: string;
  readonly horizonDays: number;
  readonly fingerprint: AnalyticsSourceFingerprint;
  readonly cells: readonly PreAggregatedUsageCell[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function roundUsd(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 1e8) / 1e8;
}

function formatUtcDateKey(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10);
}

function resolveUtcDayWindow(
  days: number,
  nowDate: Date
): {
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly windowStart: string;
  readonly windowEnd: string;
  readonly windowStartDate: string;
  readonly windowEndDate: string;
  readonly dates: readonly string[];
} {
  const endMs = nowDate.getTime();
  const utcDayStartMs = Date.UTC(
    nowDate.getUTCFullYear(),
    nowDate.getUTCMonth(),
    nowDate.getUTCDate()
  );
  const windowStartMs = utcDayStartMs - (days - 1) * DAY_MS;
  const dates: string[] = [];
  for (let offset = 0; offset < days; offset += 1) {
    dates.push(formatUtcDateKey(windowStartMs + offset * DAY_MS));
  }
  return {
    windowStartMs,
    windowEndMs: endMs,
    windowStart: new Date(windowStartMs).toISOString(),
    windowEnd: nowDate.toISOString(),
    windowStartDate: dates[0]!,
    windowEndDate: dates[dates.length - 1]!,
    dates
  };
}

function nonNegativeNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return value;
}

function optionalNonNegativeNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return value;
}

function normalizeProviderId(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  return trimmed === '' ? 'unknown' : trimmed;
}

function normalizeRuntimeKind(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim().toLowerCase();
  return trimmed === '' ? 'unknown' : trimmed;
}

function resolveSideraProviderModel(record: SideraUsageRecord): {
  readonly providerId: string;
  readonly modelId: string;
} {
  const rawModel = (typeof record.model === 'string' ? record.model.trim() : '') || 'unknown';
  let provider = typeof record.providerId === 'string' ? record.providerId.trim() : '';
  let modelId = rawModel;
  if (provider.length > 0) {
    if (modelId.toLowerCase().startsWith(`${provider.toLowerCase()}/`)) {
      modelId = modelId.slice(provider.length + 1);
    }
  } else {
    const slash = rawModel.indexOf('/');
    if (slash > 0 && slash < rawModel.length - 1) {
      provider = rawModel.slice(0, slash).trim();
      modelId = rawModel.slice(slash + 1).trim();
    } else {
      switch (normalizeRuntimeKind(record.runtimeId)) {
        case 'claude':
          provider = 'anthropic';
          break;
        case 'codex':
          provider = 'openai';
          break;
        case 'antigravity':
          provider = 'google';
          break;
        case 'dsh':
          provider = 'deepseek';
          break;
        case 'muse':
          provider = 'meta';
          break;
        default:
          provider = 'unknown';
      }
    }
  }
  return {
    providerId: normalizeProviderId(provider),
    modelId: modelId.trim() || 'unknown'
  };
}

function resolveMockLocalProvider(model: string, runtimeId: string): string {
  const normalizedModel = model.toLowerCase();
  const normalizedRuntime = runtimeId.toLowerCase();
  if (
    normalizedModel.includes('claude') ||
    normalizedModel.includes('anthropic') ||
    normalizedModel.includes('sonnet') ||
    normalizedModel.includes('opus') ||
    normalizedModel.includes('haiku')
  ) {
    return 'anthropic';
  }
  if (
    normalizedModel.startsWith('gpt') ||
    normalizedModel.includes('openai') ||
    normalizedModel.includes('codex') ||
    /^o[134](?:[-.]|$)/.test(normalizedModel) ||
    normalizedModel.includes('o3-') ||
    normalizedModel.includes('o4-')
  ) {
    return 'openai';
  }
  if (normalizedModel.includes('gemini') || normalizedModel.includes('google')) {
    return 'google';
  }
  if (normalizedModel.includes('deepseek')) return 'deepseek';
  if (normalizedModel.length > 0 && normalizedModel !== 'unknown') return 'unknown';
  if (normalizedRuntime === 'claude') return 'anthropic';
  if (normalizedRuntime === 'codex') return 'openai';
  if (normalizedRuntime === 'antigravity') return 'google';
  return 'unknown';
}

function mapStateToOutcome(
  outcome: string | undefined
): 'succeeded' | 'failed' | 'running' | 'other' {
  if (outcome === undefined || outcome.trim() === '') return 'succeeded';
  const normalized = outcome.trim().toLowerCase();
  if (normalized === 'running' || normalized === 'pending' || normalized === 'queued') {
    return 'running';
  }
  if (
    normalized === 'failed' ||
    normalized === 'error' ||
    normalized === 'aborted' ||
    normalized === 'abort' ||
    normalized.includes('fail') ||
    normalized.includes('error') ||
    normalized.includes('abort') ||
    normalized.includes('cancel') ||
    normalized.includes('timeout') ||
    normalized === 'interrupted'
  ) {
    return 'failed';
  }
  if (normalized === 'completed' || normalized === 'succeeded' || normalized === 'success') {
    return 'succeeded';
  }
  return 'succeeded';
}

function isValidPersistedSnapshot(raw: unknown): raw is PersistedAnalyticsSnapshot {
  if (!isPlainRecord(raw)) return false;
  if (raw.version !== CACHE_SCHEMA_VERSION) return false;
  if (typeof raw.computedAt !== 'string' || typeof raw.windowEndDate !== 'string') return false;
  if (typeof raw.horizonDays !== 'number' || !Number.isFinite(raw.horizonDays)) return false;
  if (!isPlainRecord(raw.fingerprint)) return false;
  if (
    typeof raw.fingerprint.sideraDb !== 'string' ||
    typeof raw.fingerprint.nativeFs !== 'string'
  ) {
    return false;
  }
  if (!Array.isArray(raw.cells)) return false;
  return true;
}

function resolveHomeDir(opts: RuntimeUsageAnalyticsServiceOptions): string {
  const configured = opts.nativeHistoricalUsage?.homeDir?.trim();
  if (configured !== undefined && configured !== '') return configured;
  const hostHome = opts.hostHomeDir?.trim();
  if (hostHome !== undefined && hostHome !== '') return hostHome;
  const envHome = opts.nativeHistoricalUsage?.env?.HOME?.trim();
  if (envHome !== undefined && envHome !== '' && path.isAbsolute(envHome)) return envHome;
  return os.homedir();
}

function resolvePiDir(opts: RuntimeUsageAnalyticsServiceOptions, home: string): string {
  const env = opts.nativeHistoricalUsage?.env ?? {};
  const configured =
    opts.piAgentDirectory ??
    opts.piEnvironment?.PI_CODING_AGENT_DIR ??
    opts.runtimeEnvironmentOverrides?.pi?.PI_CODING_AGENT_DIR ??
    env.PI_CODING_AGENT_DIR;
  if (configured === undefined || configured.trim() === '') {
    return path.join(home, '.pi', 'agent');
  }
  const value = configured.trim();
  if (path.isAbsolute(value)) return path.normalize(value);
  if (value.startsWith('~/')) return path.join(home, value.slice(2));
  return path.join(home, '.pi', 'agent');
}

async function statFileToken(filePath: string): Promise<string | null> {
  try {
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    return `${stat.ino}:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
  } catch {
    return null;
  }
}

async function collectDirFingerprintTokens(
  tag: string,
  rootDir: string,
  extension: string,
  horizonStartMs: number,
  tokens: string[]
): Promise<void> {
  let rootStat;
  try {
    rootStat = await fs.lstat(rootDir);
  } catch {
    return;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return;

  const queue: Array<{ readonly dir: string; readonly depth: number }> = [
    { dir: rootDir, depth: 0 }
  ];
  let visited = 0;
  while (queue.length > 0 && visited < MAX_FINGERPRINT_ENTRIES) {
    const current = queue.shift()!;
    if (current.depth > MAX_FINGERPRINT_DEPTH) continue;
    let dirHandle;
    try {
      dirHandle = await fs.opendir(current.dir, { bufferSize: 64 });
    } catch {
      continue;
    }
    try {
      while (visited < MAX_FINGERPRINT_ENTRIES) {
        const entry = await dirHandle.read();
        if (entry === null) break;
        visited += 1;
        if (entry.isSymbolicLink()) continue;
        const full = path.join(current.dir, entry.name);
        if (entry.isDirectory()) {
          if (current.depth < MAX_FINGERPRINT_DEPTH) {
            queue.push({ dir: full, depth: current.depth + 1 });
          }
        } else if (entry.isFile() && entry.name.endsWith(extension)) {
          try {
            const st = await fs.lstat(full);
            if (!st.isSymbolicLink() && st.isFile() && st.mtimeMs >= horizonStartMs) {
              const rel = path.relative(rootDir, full);
              tokens.push(`${tag}:${rel}:${st.ino}:${st.size}:${Math.trunc(st.mtimeMs)}`);
            }
          } catch {
            // Ignore transient vanished file.
          }
        }
      }
    } catch {
      // Ignore transient directory errors.
    } finally {
      await dirHandle.close().catch(() => undefined);
    }
  }
}

async function collectAntigravityFingerprintTokens(
  geminiRoot: string,
  horizonStartMs: number,
  tokens: string[]
): Promise<void> {
  const brainDirs = [
    path.join(geminiRoot, 'antigravity-cli', 'brain'),
    path.join(geminiRoot, 'antigravity', 'brain'),
    path.join(geminiRoot, 'brain')
  ];
  let visited = 0;
  for (const brainDir of brainDirs) {
    if (visited >= MAX_FINGERPRINT_ENTRIES) break;
    let dirHandle;
    try {
      const rootStat = await fs.lstat(brainDir);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) continue;
      dirHandle = await fs.opendir(brainDir, { bufferSize: 64 });
    } catch {
      continue;
    }
    try {
      while (visited < MAX_FINGERPRINT_ENTRIES) {
        const entry = await dirHandle.read();
        if (entry === null) break;
        visited += 1;
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        const transcriptPath = path.join(
          brainDir,
          entry.name,
          '.system_generated',
          'logs',
          'transcript.jsonl'
        );
        try {
          const st = await fs.lstat(transcriptPath);
          if (!st.isSymbolicLink() && st.isFile() && st.mtimeMs >= horizonStartMs) {
            tokens.push(
              `antigravity:${path.basename(path.dirname(brainDir))}/${entry.name}:${st.ino}:${st.size}:${Math.trunc(st.mtimeMs)}`
            );
          }
        } catch {
          // Missing transcript is normal.
        }
      }
    } catch {
      // Ignore directory errors.
    } finally {
      await dirHandle.close().catch(() => undefined);
    }
  }
}

function nativeScanningEnabled(opts: RuntimeUsageAnalyticsServiceOptions): boolean {
  if (opts.hostUsageScanner !== undefined) return false;
  return opts.nativeHistoricalUsage?.enabled !== false;
}

async function computeNativeSourcesFingerprint(
  opts: RuntimeUsageAnalyticsServiceOptions,
  horizonStartMs: number
): Promise<string> {
  if (!nativeScanningEnabled(opts)) {
    return 'disabled';
  }
  const home = resolveHomeDir(opts);
  const env = opts.nativeHistoricalUsage?.env ?? {};
  const tokens: string[] = [];

  const overrideXdg = opts.runtimeEnvironmentOverrides?.opencode?.XDG_DATA_HOME?.trim();
  const dataRoot =
    opts.nativeDataDirectory ??
    (overrideXdg !== undefined && overrideXdg !== '' && path.isAbsolute(overrideXdg)
      ? overrideXdg
      : defaultNativeDataDirectory(env, process.platform, home));
  const opencodeDir = path.join(dataRoot, 'opencode');
  const rawDbOverride =
    opts.runtimeEnvironmentOverrides?.opencode?.OPENCODE_DB?.trim() ?? env.OPENCODE_DB?.trim();
  const dbPath =
    rawDbOverride !== undefined && rawDbOverride !== '' && path.isAbsolute(rawDbOverride)
      ? path.resolve(rawDbOverride)
      : path.join(opencodeDir, 'opencode.db');
  const legacyMessageDir = path.join(opencodeDir, 'storage', 'message');

  const claudeOverride =
    opts.claudeConfigDirectory ??
    opts.claudeEnvironment?.CLAUDE_CONFIG_DIR ??
    opts.runtimeEnvironmentOverrides?.claude?.CLAUDE_CONFIG_DIR;
  const claudeConfigDir =
    claudeOverride !== undefined && claudeOverride.trim() !== '' && path.isAbsolute(claudeOverride)
      ? claudeOverride
      : defaultClaudeConfigDir(env, home);

  const codexOverride =
    opts.codexHomeDirectory ??
    opts.codexEnvironment?.CODEX_HOME ??
    opts.runtimeEnvironmentOverrides?.codex?.CODEX_HOME;
  const codexHome =
    codexOverride !== undefined && codexOverride.trim() !== '' && path.isAbsolute(codexOverride)
      ? codexOverride
      : defaultCodexHome(env, home);

  const piDir = resolvePiDir(opts, home);
  const geminiOverride =
    opts.runtimeEnvironmentOverrides?.antigravity?.GEMINI_HOME?.trim() ?? env.GEMINI_HOME?.trim();
  const geminiRoot =
    geminiOverride !== undefined && geminiOverride !== '' && path.isAbsolute(geminiOverride)
      ? path.resolve(geminiOverride)
      : path.join(home, '.gemini');

  const [dbTok, walTok] = await Promise.all([
    statFileToken(dbPath),
    statFileToken(`${dbPath}-wal`),
    collectDirFingerprintTokens('opencode', legacyMessageDir, '.json', horizonStartMs, tokens),
    collectDirFingerprintTokens(
      'claude',
      path.join(claudeConfigDir, 'projects'),
      '.jsonl',
      horizonStartMs,
      tokens
    ),
    collectDirFingerprintTokens(
      'codex',
      path.join(codexHome, 'sessions'),
      '.jsonl',
      horizonStartMs,
      tokens
    ),
    collectDirFingerprintTokens('pi', path.join(piDir, 'sessions'), '.jsonl', horizonStartMs, tokens),
    collectAntigravityFingerprintTokens(geminiRoot, horizonStartMs, tokens)
  ]);

  if (dbTok !== null) tokens.push(`opencode:db:${dbTok}`);
  if (walTok !== null) tokens.push(`opencode:wal:${walTok}`);
  tokens.sort();
  return createHash('sha256').update(tokens.join('\n')).digest('hex');
}

function hashRecords(value: unknown): string {
  try {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
  } catch {
    return 'unavailable';
  }
}

export class RuntimeUsageAnalyticsService implements RuntimeUsageAnalytics {
  readonly #options: RuntimeUsageAnalyticsServiceOptions;
  readonly #cachePath: string;
  readonly #now: () => Date;
  readonly #nativeCache = new NativeHistoricalUsageCache();
  readonly #scannerMode: boolean;
  readonly #ttlMs: number;
  #snapshot: PersistedAnalyticsSnapshot | null = null;
  #lastScanMs = 0;
  #verifiedSinceStartup = false;
  #inFlightRefresh: Promise<void> | undefined;
  #inFlightBgCheck: Promise<void> | undefined;
  #bgCheckTimer: NodeJS.Immediate | undefined;
  #closing = false;

  constructor(options: RuntimeUsageAnalyticsServiceOptions) {
    this.#options = options;
    this.#cachePath = path.join(
      path.resolve(options.dataDir),
      'l4',
      CACHE_FILE_NAME
    );
    this.#now = options.now ?? (() => new Date());
    this.#scannerMode = options.hostUsageScanner !== undefined;
    this.#ttlMs = options.usageCacheTtlMs ?? options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.#snapshot = this.#loadDiskCache();
  }

  #loadDiskCache(): PersistedAnalyticsSnapshot | null {
    try {
      const stat = lstatSync(this.#cachePath);
      if (stat.isSymbolicLink() || !stat.isFile()) return null;
      const content = readFileSync(this.#cachePath, 'utf8');
      const parsed: unknown = JSON.parse(content);
      return isValidPersistedSnapshot(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  #persistDiskCache(snapshot: PersistedAnalyticsSnapshot): void {
    if (this.#closing) return;
    try {
      const dir = path.dirname(this.#cachePath);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        const existingStat = lstatSync(this.#cachePath);
        if (existingStat.isSymbolicLink()) return;
      } catch {
        // File does not exist yet.
      }
      const tmpPath = `${this.#cachePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      writeFileSync(tmpPath, JSON.stringify(snapshot), { encoding: 'utf8', mode: 0o600 });
      chmodSync(tmpPath, 0o600);
      renameSync(tmpPath, this.#cachePath);
      try {
        chmodSync(this.#cachePath, 0o600);
      } catch {
        // Best-effort mode assertion.
      }
    } catch {
      // Cache persistence is best-effort and never breaks analytics reads.
      try {
        const dir = path.dirname(this.#cachePath);
        for (const entry of fsSync.readdirSync(dir)) {
          if (entry.startsWith(`${CACHE_FILE_NAME}.${process.pid}.`) && entry.endsWith('.tmp')) {
            rmSync(path.join(dir, entry), { force: true });
          }
        }
      } catch {
        // Ignore cleanup failure.
      }
    }
  }

  async #readKnownSessions(): Promise<{
    readonly global: ReadonlySet<string>;
    readonly byKind: ReadonlyMap<string, ReadonlySet<string>>;
  }> {
    const reader = this.#options.sideraUsageReader;
    const global = new Set<string>();
    const byKind = new Map<string, Set<string>>();
    if (reader?.readKnownSessionIds !== undefined) {
      try {
        const known = await reader.readKnownSessionIds();
        if (Array.isArray(known)) {
          for (const id of known) {
            if (typeof id === 'string' && id.length > 0) global.add(id);
          }
        }
      } catch {
        // Ignore known-session failures.
      }
    }
    if (reader?.readKnownSessionIdsByKind !== undefined) {
      try {
        const known = await reader.readKnownSessionIdsByKind();
        if (isPlainRecord(known)) {
          for (const [kind, ids] of Object.entries(known)) {
            if (!Array.isArray(ids)) continue;
            const normalizedKind = normalizeRuntimeKind(kind);
            let set = byKind.get(normalizedKind);
            if (set === undefined) {
              set = new Set<string>();
              byKind.set(normalizedKind, set);
            }
            for (const id of ids) {
              if (typeof id === 'string' && id.length > 0) set.add(id);
            }
          }
        }
      } catch {
        // Ignore known-session failures.
      }
    }
    return { global, byKind };
  }

  #knownSetFor(
    known: {
      readonly global: ReadonlySet<string>;
      readonly byKind: ReadonlyMap<string, ReadonlySet<string>>;
    },
    kind: string
  ): ReadonlySet<string> {
    const specific = known.byKind.get(normalizeRuntimeKind(kind));
    if (specific === undefined || specific.size === 0) return known.global;
    if (known.global.size === 0) return specific;
    const merged = new Set<string>(known.global);
    for (const id of specific) merged.add(id);
    return merged;
  }

  async #scanAndBuildSnapshot(notifyOnChange: boolean): Promise<void> {
    if (this.#closing) return;
    const nowDate = this.#now();
    const horizon = resolveUtcDayWindow(HORIZON_DAYS, nowDate);
    const known = await this.#readKnownSessions();

    interface NormalizedRecord {
      readonly date: string;
      readonly source: 'sidera' | 'local';
      readonly kind: string;
      readonly providerId: string;
      readonly modelId: string;
      readonly scopeId: string | null;
      readonly roleName: string | null;
      readonly sessionKey: string;
      readonly state: 'succeeded' | 'failed' | 'running' | 'other';
      readonly inputTokens: number;
      readonly cacheReadTokens: number;
      readonly cacheWriteTokens: number;
      readonly outputTokens: number;
      readonly reasoningTokens: number;
      readonly nativeCostUsd?: number;
      readonly usedAtIso: string;
    }

    const normalizedRecords: NormalizedRecord[] = [];
    let sideraRecords: readonly SideraUsageRecord[] = [];
    if (this.#options.sideraUsageReader !== undefined) {
      try {
        const records = await this.#options.sideraUsageReader.readUsage();
        if (Array.isArray(records)) sideraRecords = [...records];
      } catch {
        sideraRecords = [];
      }
    }
    for (const record of sideraRecords) {
      const timestampMs = Date.parse(record.timestamp);
      if (!Number.isFinite(timestampMs)) continue;
      const date = formatUtcDateKey(timestampMs);
      const kind = normalizeRuntimeKind(record.runtimeId);
      const { providerId, modelId } = resolveSideraProviderModel(record);
      const nativeCostUsd = optionalNonNegativeNumber(record.costUsd);
      const sessionId =
        typeof record.sessionId === 'string' && record.sessionId.length > 0
          ? record.sessionId
          : `sidera-${record.requestId ?? timestampMs}`;
      normalizedRecords.push({
        date,
        source: 'sidera',
        kind,
        providerId,
        modelId,
        scopeId:
          typeof record.profileId === 'string' && record.profileId.trim().length > 0
            ? record.profileId.trim()
            : null,
        roleName:
          typeof record.roleName === 'string' && record.roleName.trim().length > 0
            ? record.roleName.trim()
            : null,
        sessionKey: `sidera\0${kind}\0${sessionId}`,
        state: mapStateToOutcome(record.outcome),
        inputTokens: nonNegativeNumber(record.inputTokens),
        cacheReadTokens: nonNegativeNumber(record.cacheReadTokens),
        cacheWriteTokens: nonNegativeNumber(record.cacheWriteTokens),
        outputTokens: nonNegativeNumber(record.outputTokens),
        reasoningTokens: nonNegativeNumber(record.reasoningTokens),
        ...(nativeCostUsd === undefined ? {} : { nativeCostUsd }),
        usedAtIso: new Date(timestampMs).toISOString()
      });
    }

    let localRawRecords: readonly HostUsageRecord[] = [];
    const nativeRecordsByKind = new Map<string, readonly NativeHistoricalUsageRecord[]>();
    if (this.#options.hostUsageScanner !== undefined) {
      try {
        const scanned = await this.#options.hostUsageScanner.scan({
          ...(this.#options.hostHomeDir !== undefined
            ? { hostHomeDir: this.#options.hostHomeDir }
            : {}),
          excludeDataDir: this.#options.dataDir
        });
        if (Array.isArray(scanned)) localRawRecords = [...scanned];
      } catch {
        localRawRecords = [];
      }
      for (const record of localRawRecords) {
        const timestampMs = Date.parse(record.timestamp);
        if (!Number.isFinite(timestampMs)) continue;
        if (timestampMs < horizon.windowStartMs || timestampMs > horizon.windowEndMs) continue;
        const kind = normalizeRuntimeKind(record.runtimeId);
        const kindKnown = this.#knownSetFor(known, kind);
        if (kindKnown.has(record.sessionId)) continue;
        const model = (typeof record.model === 'string' ? record.model.trim() : '') || 'unknown';
        const providerId = normalizeProviderId(resolveMockLocalProvider(model, kind));
        normalizedRecords.push({
          date: formatUtcDateKey(timestampMs),
          source: 'local',
          kind,
          providerId,
          modelId: model,
          scopeId: null,
          roleName:
            typeof record.roleName === 'string' && record.roleName.trim().length > 0
              ? record.roleName.trim()
              : null,
          sessionKey: `local\0${kind}\0${record.sessionId}`,
          state: mapStateToOutcome(record.outcome),
          inputTokens: nonNegativeNumber(record.inputTokens),
          cacheReadTokens: nonNegativeNumber(record.cacheReadTokens),
          cacheWriteTokens: nonNegativeNumber(record.cacheWriteTokens),
          outputTokens: nonNegativeNumber(record.outputTokens),
          reasoningTokens: 0,
          usedAtIso: new Date(timestampMs).toISOString()
        });
      }
    } else if (nativeScanningEnabled(this.#options)) {
      const homeDir = this.#options.hostHomeDir ?? this.#options.nativeHistoricalUsage?.homeDir;
      const entries = await Promise.all(
        NATIVE_HISTORICAL_USAGE_KINDS.map(async (kind) => {
          if (this.#closing) return [kind, [] as readonly NativeHistoricalUsageRecord[]] as const;
          const res = await readNativeHistoricalUsage({
            kind,
            windowStartMs: horizon.windowStartMs,
            windowEndMs: horizon.windowEndMs,
            knownWorkbenchSessionIds: this.#knownSetFor(known, kind),
            cache: this.#nativeCache,
            cacheHorizonStartMs: horizon.windowStartMs,
            ...(homeDir === undefined ? {} : { homeDir }),
            ...(this.#options.nativeHistoricalUsage?.env === undefined
              ? {}
              : { env: this.#options.nativeHistoricalUsage.env }),
            ...(this.#options.nativeDataDirectory === undefined
              ? {}
              : { nativeDataDirectory: this.#options.nativeDataDirectory }),
            ...(this.#options.codexHomeDirectory === undefined
              ? {}
              : { codexHomeDirectory: this.#options.codexHomeDirectory }),
            ...(this.#options.codexEnvironment === undefined
              ? {}
              : { codexEnvironment: this.#options.codexEnvironment }),
            ...(this.#options.claudeConfigDirectory === undefined
              ? {}
              : { claudeConfigDirectory: this.#options.claudeConfigDirectory }),
            ...(this.#options.claudeEnvironment === undefined
              ? {}
              : { claudeEnvironment: this.#options.claudeEnvironment }),
            ...(this.#options.piAgentDirectory === undefined
              ? {}
              : { piAgentDirectory: this.#options.piAgentDirectory }),
            ...(this.#options.piEnvironment === undefined
              ? {}
              : { piEnvironment: this.#options.piEnvironment }),
            ...(this.#options.runtimeEnvironmentOverrides === undefined
              ? {}
              : { runtimeEnvironmentOverrides: this.#options.runtimeEnvironmentOverrides })
          });
          return [kind, res.records] as const;
        })
      );
      for (const [kind, recs] of entries) {
        nativeRecordsByKind.set(kind, recs);
      }
      for (const [kind, recs] of nativeRecordsByKind.entries()) {
        const kindKnown = this.#knownSetFor(known, kind);
        for (const rec of recs) {
          if (kindKnown.has(rec.sessionId)) continue;
          if (rec.timestampMs < horizon.windowStartMs || rec.timestampMs > horizon.windowEndMs) {
            continue;
          }
          normalizedRecords.push({
            date: formatUtcDateKey(rec.timestampMs),
            source: 'local',
            kind,
            providerId: normalizeProviderId(rec.providerId),
            modelId: rec.modelId.trim() || 'unknown',
            scopeId: null,
            roleName: null,
            sessionKey: `local\0${kind}\0${rec.sessionId}`,
            state: 'succeeded',
            inputTokens:
              kind === 'claude'
                ? Math.max(
                    0,
                    rec.inputTokens - rec.cacheReadTokens - rec.cacheWriteTokens
                  )
                : nonNegativeNumber(rec.inputTokens),
            cacheReadTokens: nonNegativeNumber(rec.cacheReadTokens),
            cacheWriteTokens: nonNegativeNumber(rec.cacheWriteTokens),
            outputTokens: nonNegativeNumber(rec.outputTokens),
            reasoningTokens: nonNegativeNumber(rec.reasoningTokens),
            usedAtIso: new Date(rec.timestampMs).toISOString()
          });
        }
      }
    }

    if (this.#closing) return;

    const sessionIndexByKey = new Map<string, number>();
    const sessionIndex = (key: string): number => {
      const existing = sessionIndexByKey.get(key);
      if (existing !== undefined) return existing;
      const next = sessionIndexByKey.size;
      sessionIndexByKey.set(key, next);
      return next;
    };

    interface MutableCell {
      readonly date: string;
      readonly source: 'sidera' | 'local';
      readonly kind: string;
      readonly providerId: string;
      readonly modelId: string;
      readonly scopeId: string | null;
      roleName: string | null;
      requests: number;
      succeeded: number;
      failed: number;
      running: number;
      inputTokens: number;
      uncachedInputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      outputTokens: number;
      reasoningTokens: number;
      totalTokens: number;
      costUsd: number;
      baseCostUsd: number;
      cacheSavingsUsd: number;
      pricedRequests: number;
      unpricedRequests: number;
      lastUsedAt: string;
      readonly sessionSet: Set<number>;
    }

    const cellsMap = new Map<string, MutableCell>();
    for (const record of normalizedRecords) {
      const cellKey = `${record.date}\0${record.source}\0${record.kind}\0${record.providerId}\0${record.modelId}\0${record.scopeId ?? ''}`;
      let cell = cellsMap.get(cellKey);
      if (cell === undefined) {
        cell = {
          date: record.date,
          source: record.source,
          kind: record.kind,
          providerId: record.providerId,
          modelId: record.modelId,
          scopeId: record.scopeId,
          roleName: record.roleName,
          requests: 0,
          succeeded: 0,
          failed: 0,
          running: 0,
          inputTokens: 0,
          uncachedInputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          costUsd: 0,
          baseCostUsd: 0,
          cacheSavingsUsd: 0,
          pricedRequests: 0,
          unpricedRequests: 0,
          lastUsedAt: record.usedAtIso,
          sessionSet: new Set<number>()
        };
        cellsMap.set(cellKey, cell);
      }
      if (cell.roleName === null && record.roleName !== null) {
        cell.roleName = record.roleName;
      }
      const cost = computeCostSplit({
        providerId: record.providerId,
        modelId: record.modelId,
        inputTokens: record.inputTokens,
        cacheReadTokens: record.cacheReadTokens,
        cacheWriteTokens: record.cacheWriteTokens,
        outputTokens: record.outputTokens,
        ...(record.nativeCostUsd === undefined ? {} : { nativeCostUsd: record.nativeCostUsd })
      });
      const safeInput = Math.max(0, record.inputTokens);
      const safeCacheRead = Math.min(safeInput, Math.max(0, record.cacheReadTokens));
      const safeCacheWrite = Math.min(
        Math.max(0, safeInput - safeCacheRead),
        Math.max(0, record.cacheWriteTokens)
      );
      const safeOutput = Math.max(0, record.outputTokens);
      cell.requests += 1;
      if (record.state === 'succeeded') cell.succeeded += 1;
      else if (record.state === 'failed') cell.failed += 1;
      else if (record.state === 'running') cell.running += 1;
      cell.inputTokens += safeInput;
      cell.uncachedInputTokens += cost.uncachedInputTokens;
      cell.cacheReadTokens += safeCacheRead;
      cell.cacheWriteTokens += safeCacheWrite;
      cell.outputTokens += safeOutput;
      cell.reasoningTokens += Math.max(0, record.reasoningTokens);
      cell.totalTokens += safeInput + safeOutput;
      cell.costUsd += cost.costUsd;
      cell.baseCostUsd += cost.baseCostUsd;
      cell.cacheSavingsUsd += cost.cacheSavingsUsd;
      if (cost.priced) cell.pricedRequests += 1;
      else cell.unpricedRequests += 1;
      if (record.usedAtIso > cell.lastUsedAt) cell.lastUsedAt = record.usedAtIso;
      cell.sessionSet.add(sessionIndex(record.sessionKey));
    }

    const cells: PreAggregatedUsageCell[] = [...cellsMap.values()].map((cell) => ({
      date: cell.date,
      source: cell.source,
      kind: cell.kind,
      providerId: cell.providerId,
      modelId: cell.modelId,
      scopeId: cell.scopeId,
      roleName: cell.roleName,
      requests: cell.requests,
      succeeded: cell.succeeded,
      failed: cell.failed,
      running: cell.running,
      inputTokens: cell.inputTokens,
      uncachedInputTokens: cell.uncachedInputTokens,
      cacheReadTokens: cell.cacheReadTokens,
      cacheWriteTokens: cell.cacheWriteTokens,
      outputTokens: cell.outputTokens,
      reasoningTokens: cell.reasoningTokens,
      totalTokens: cell.totalTokens,
      costUsd: roundUsd(cell.costUsd),
      baseCostUsd: roundUsd(cell.baseCostUsd),
      cacheSavingsUsd: roundUsd(cell.cacheSavingsUsd),
      pricedRequests: cell.pricedRequests,
      unpricedRequests: cell.unpricedRequests,
      lastUsedAt: cell.lastUsedAt,
      sessionIds: [...cell.sessionSet]
    }));

    const sideraFingerprint = hashRecords(sideraRecords);
    const nativeFsFingerprint = this.#scannerMode
      ? hashRecords(localRawRecords)
      : await computeNativeSourcesFingerprint(this.#options, horizon.windowStartMs);
    if (this.#closing) return;

    const prevFingerprint = this.#snapshot?.fingerprint;
    const computedAt = this.#now().toISOString();
    const nextSnapshot: PersistedAnalyticsSnapshot = {
      version: CACHE_SCHEMA_VERSION,
      computedAt,
      windowEndDate: horizon.windowEndDate,
      horizonDays: HORIZON_DAYS,
      fingerprint: {
        sideraDb: sideraFingerprint,
        nativeFs: nativeFsFingerprint
      },
      cells
    };
    const changed =
      prevFingerprint === undefined ||
      prevFingerprint.sideraDb !== nextSnapshot.fingerprint.sideraDb ||
      prevFingerprint.nativeFs !== nextSnapshot.fingerprint.nativeFs ||
      this.#snapshot?.windowEndDate !== nextSnapshot.windowEndDate;
    this.#snapshot = nextSnapshot;
    this.#lastScanMs = Date.now();
    this.#verifiedSinceStartup = true;
    this.#persistDiskCache(nextSnapshot);
    if (notifyOnChange && changed && !this.#closing) {
      try {
        this.#options.onUpdated?.(computedAt);
      } catch {
        // Never allow observer errors to break analytics.
      }
    }
  }

  #runSingleflightRefresh(notifyOnChange: boolean): Promise<void> {
    if (this.#closing) return Promise.resolve();
    if (this.#inFlightRefresh !== undefined) return this.#inFlightRefresh;
    const task = this.#scanAndBuildSnapshot(notifyOnChange).finally(() => {
      if (this.#inFlightRefresh === task) this.#inFlightRefresh = undefined;
    });
    this.#inFlightRefresh = task;
    return task;
  }

  #scheduleBackgroundRevalidate(): void {
    if (
      this.#closing ||
      this.#scannerMode ||
      this.#inFlightRefresh !== undefined ||
      this.#inFlightBgCheck !== undefined ||
      this.#bgCheckTimer !== undefined
    ) {
      return;
    }
    this.#bgCheckTimer = setImmediate(() => {
      this.#bgCheckTimer = undefined;
      if (this.#closing || this.#inFlightRefresh !== undefined || this.#inFlightBgCheck !== undefined) {
        return;
      }
      const checkTask = (async () => {
        if (this.#closing) return;
        const current = this.#snapshot;
        if (current === null) {
          await this.#runSingleflightRefresh(true);
          return;
        }
        const nowDate = this.#now();
        const horizon = resolveUtcDayWindow(HORIZON_DAYS, nowDate);
        let sideraHash = 'unavailable';
        if (this.#options.sideraUsageReader !== undefined) {
          try {
            const records = await this.#options.sideraUsageReader.readUsage();
            sideraHash = hashRecords(Array.isArray(records) ? records : []);
          } catch {
            sideraHash = 'unavailable';
          }
        } else {
          sideraHash = hashRecords([]);
        }
        const nativeFs = await computeNativeSourcesFingerprint(
          this.#options,
          horizon.windowStartMs
        );
        if (this.#closing) return;
        const dirty =
          current.windowEndDate !== horizon.windowEndDate ||
          current.fingerprint.sideraDb !== sideraHash ||
          current.fingerprint.nativeFs !== nativeFs;
        if (dirty) {
          await this.#runSingleflightRefresh(true);
        } else {
          this.#verifiedSinceStartup = true;
        }
      })().finally(() => {
        if (this.#inFlightBgCheck === checkTask) this.#inFlightBgCheck = undefined;
      });
      this.#inFlightBgCheck = checkTask;
    });
    this.#bgCheckTimer.unref?.();
  }

  #sumTotals(cells: readonly PreAggregatedUsageCell[]): {
    readonly sessions: number;
    readonly requests: number;
    readonly succeeded: number;
    readonly failed: number;
    readonly running: number;
    readonly inputTokens: number;
    readonly uncachedInputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens: number;
    readonly outputTokens: number;
    readonly reasoningTokens: number;
    readonly totalTokens: number;
    readonly costUsd: number;
    readonly baseCostUsd: number;
    readonly cacheSavingsUsd: number;
    readonly pricedRequests: number;
    readonly unpricedRequests: number;
  } {
    const sessions = new Set<number>();
    let requests = 0;
    let succeeded = 0;
    let failed = 0;
    let running = 0;
    let inputTokens = 0;
    let uncachedInputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let outputTokens = 0;
    let reasoningTokens = 0;
    let totalTokens = 0;
    let costUsd = 0;
    let baseCostUsd = 0;
    let cacheSavingsUsd = 0;
    let pricedRequests = 0;
    let unpricedRequests = 0;
    for (const cell of cells) {
      requests += cell.requests;
      succeeded += cell.succeeded;
      failed += cell.failed;
      running += cell.running;
      inputTokens += cell.inputTokens;
      uncachedInputTokens += cell.uncachedInputTokens;
      cacheReadTokens += cell.cacheReadTokens;
      cacheWriteTokens += cell.cacheWriteTokens;
      outputTokens += cell.outputTokens;
      reasoningTokens += cell.reasoningTokens;
      totalTokens += cell.totalTokens;
      costUsd += cell.costUsd;
      baseCostUsd += cell.baseCostUsd;
      cacheSavingsUsd += cell.cacheSavingsUsd;
      pricedRequests += cell.pricedRequests;
      unpricedRequests += cell.unpricedRequests;
      for (const sid of cell.sessionIds) sessions.add(sid);
    }
    return {
      sessions: sessions.size,
      requests,
      succeeded,
      failed,
      running,
      inputTokens,
      uncachedInputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      reasoningTokens,
      totalTokens,
      costUsd: roundUsd(costUsd),
      baseCostUsd: roundUsd(baseCostUsd),
      cacheSavingsUsd: roundUsd(cacheSavingsUsd),
      pricedRequests,
      unpricedRequests
    };
  }

  async #projectSnapshot(
    snapshot: PersistedAnalyticsSnapshot,
    params: {
      readonly kind: 'all' | string;
      readonly days: RuntimeAnalyticsDays;
      readonly scope: RuntimeAnalyticsScope;
      readonly providerFilter: string | null;
      readonly stale: boolean;
      readonly refreshing: boolean;
    }
  ): Promise<RuntimeAnalyticsSummary> {
    const nowDate = this.#now();
    const win = resolveUtcDayWindow(params.days, nowDate);

    const kindWindowCells = snapshot.cells.filter(
      (cell) =>
        cell.date >= win.windowStartDate &&
        cell.date <= win.windowEndDate &&
        (params.kind === 'all' || cell.kind === params.kind)
    );

    const providerOptMap = new Map<
      string,
      { requests: number; totalTokens: number; costUsd: number }
    >();
    for (const cell of kindWindowCells) {
      if (params.scope !== 'all' && cell.source !== params.scope) continue;
      let entry = providerOptMap.get(cell.providerId);
      if (entry === undefined) {
        entry = { requests: 0, totalTokens: 0, costUsd: 0 };
        providerOptMap.set(cell.providerId, entry);
      }
      entry.requests += cell.requests;
      entry.totalTokens += cell.totalTokens;
      entry.costUsd += cell.costUsd;
    }
    const availableProviders: RuntimeAnalyticsProviderOption[] = [...providerOptMap.entries()]
      .map(([providerId, agg]) => ({
        providerId,
        requests: agg.requests,
        totalTokens: agg.totalTokens,
        costUsd: roundUsd(agg.costUsd)
      }))
      .sort(
        (left, right) =>
          left.providerId.localeCompare(right.providerId)
      );

    const sideraScopeSessions = new Set<number>();
    const localScopeSessions = new Set<number>();
    let sideraReq = 0;
    let sideraTokens = 0;
    let sideraCost = 0;
    let localReq = 0;
    let localTokens = 0;
    let localCost = 0;
    for (const cell of kindWindowCells) {
      if (params.providerFilter !== null && cell.providerId !== params.providerFilter) continue;
      if (cell.source === 'sidera') {
        sideraReq += cell.requests;
        sideraTokens += cell.totalTokens;
        sideraCost += cell.costUsd;
        for (const sid of cell.sessionIds) sideraScopeSessions.add(sid);
      } else {
        localReq += cell.requests;
        localTokens += cell.totalTokens;
        localCost += cell.costUsd;
        for (const sid of cell.sessionIds) localScopeSessions.add(sid);
      }
    }
    const sideraCounter: RuntimeAnalyticsScopeCounter = {
      sessions: sideraScopeSessions.size,
      requests: sideraReq,
      totalTokens: sideraTokens,
      costUsd: roundUsd(sideraCost)
    };
    const localCounter: RuntimeAnalyticsScopeCounter = {
      sessions: localScopeSessions.size,
      requests: localReq,
      totalTokens: localTokens,
      costUsd: roundUsd(localCost)
    };
    const allCounter: RuntimeAnalyticsScopeCounter = {
      sessions: sideraCounter.sessions + localCounter.sessions,
      requests: sideraCounter.requests + localCounter.requests,
      totalTokens: sideraCounter.totalTokens + localCounter.totalTokens,
      costUsd: roundUsd(sideraCost + localCost)
    };

    const filteredCells = kindWindowCells.filter(
      (cell) =>
        (params.scope === 'all' || cell.source === params.scope) &&
        (params.providerFilter === null || cell.providerId === params.providerFilter)
    );

    const totalSessions = new Set<number>();
    let requests = 0;
    let succeeded = 0;
    let failed = 0;
    let running = 0;
    let inputTokens = 0;
    let uncachedInputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let outputTokens = 0;
    let reasoningTokens = 0;
    let totalTokens = 0;
    let costUsd = 0;
    let baseCostUsd = 0;
    let cacheSavingsUsd = 0;
    let pricedRequests = 0;
    let unpricedRequests = 0;

    interface MutableDayBucket {
      readonly date: string;
      readonly sessions: Set<number>;
      requests: number;
      inputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      outputTokens: number;
      totalTokens: number;
      costUsd: number;
      readonly byModel: Map<
        string,
        {
          readonly modelKey: string;
          readonly providerId: string;
          readonly modelId: string;
          requests: number;
          totalTokens: number;
          costUsd: number;
        }
      >;
      readonly byProvider: Map<
        string,
        {
          readonly providerId: string;
          requests: number;
          totalTokens: number;
          costUsd: number;
        }
      >;
      readonly byRuntimeKind: Map<
        string,
        {
          readonly kind: string;
          requests: number;
          totalTokens: number;
          costUsd: number;
        }
      >;
    }

    const dayBucketsMap = new Map<string, MutableDayBucket>();
    for (const date of win.dates) {
      dayBucketsMap.set(date, {
        date,
        sessions: new Set<number>(),
        requests: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        byModel: new Map(),
        byProvider: new Map(),
        byRuntimeKind: new Map()
      });
    }

    interface MutableModelAgg {
      readonly modelKey: string;
      readonly providerId: string;
      readonly modelId: string;
      readonly runtimeKinds: Set<string>;
      readonly sessions: Set<number>;
      requests: number;
      inputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      outputTokens: number;
      totalTokens: number;
      costUsd: number;
      baseCostUsd: number;
      cacheSavingsUsd: number;
      pricedRequests: number;
      unpricedRequests: number;
    }
    interface MutableProviderAgg {
      readonly providerId: string;
      readonly sessions: Set<number>;
      requests: number;
      inputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      outputTokens: number;
      totalTokens: number;
      costUsd: number;
      pricedRequests: number;
      unpricedRequests: number;
    }
    interface MutableKindAgg {
      readonly kind: string;
      readonly sessions: Set<number>;
      requests: number;
      totalTokens: number;
      costUsd: number;
      pricedRequests: number;
      unpricedRequests: number;
    }
    interface MutableRoleAgg {
      readonly scopeId: string;
      readonly roleName: string | null;
      readonly sessions: Set<number>;
      requests: number;
      totalTokens: number;
      costUsd: number;
      lastUsedAt: string;
    }

    const modelAggMap = new Map<string, MutableModelAgg>();
    const providerAggMap = new Map<string, MutableProviderAgg>();
    const kindAggMap = new Map<string, MutableKindAgg>();
    const roleAggMap = new Map<string, MutableRoleAgg>();

    for (const cell of filteredCells) {
      requests += cell.requests;
      succeeded += cell.succeeded;
      failed += cell.failed;
      running += cell.running;
      inputTokens += cell.inputTokens;
      uncachedInputTokens += cell.uncachedInputTokens;
      cacheReadTokens += cell.cacheReadTokens;
      cacheWriteTokens += cell.cacheWriteTokens;
      outputTokens += cell.outputTokens;
      reasoningTokens += cell.reasoningTokens;
      totalTokens += cell.totalTokens;
      costUsd += cell.costUsd;
      baseCostUsd += cell.baseCostUsd;
      cacheSavingsUsd += cell.cacheSavingsUsd;
      pricedRequests += cell.pricedRequests;
      unpricedRequests += cell.unpricedRequests;
      for (const sid of cell.sessionIds) totalSessions.add(sid);

      const modelKey = `${cell.providerId}/${cell.modelId}`;
      const dayBucket = dayBucketsMap.get(cell.date);
      if (dayBucket !== undefined) {
        dayBucket.requests += cell.requests;
        dayBucket.inputTokens += cell.inputTokens;
        dayBucket.cacheReadTokens += cell.cacheReadTokens;
        dayBucket.cacheWriteTokens += cell.cacheWriteTokens;
        dayBucket.outputTokens += cell.outputTokens;
        dayBucket.totalTokens += cell.totalTokens;
        dayBucket.costUsd += cell.costUsd;
        for (const sid of cell.sessionIds) dayBucket.sessions.add(sid);

        let slice = dayBucket.byModel.get(modelKey);
        if (slice === undefined) {
          slice = {
            modelKey,
            providerId: cell.providerId,
            modelId: cell.modelId,
            requests: 0,
            totalTokens: 0,
            costUsd: 0
          };
          dayBucket.byModel.set(modelKey, slice);
        }
        slice.requests += cell.requests;
        slice.totalTokens += cell.totalTokens;
        slice.costUsd += cell.costUsd;

        let providerSlice = dayBucket.byProvider.get(cell.providerId);
        if (providerSlice === undefined) {
          providerSlice = {
            providerId: cell.providerId,
            requests: 0,
            totalTokens: 0,
            costUsd: 0
          };
          dayBucket.byProvider.set(cell.providerId, providerSlice);
        }
        providerSlice.requests += cell.requests;
        providerSlice.totalTokens += cell.totalTokens;
        providerSlice.costUsd += cell.costUsd;

        let kindSlice = dayBucket.byRuntimeKind.get(cell.kind);
        if (kindSlice === undefined) {
          kindSlice = {
            kind: cell.kind,
            requests: 0,
            totalTokens: 0,
            costUsd: 0
          };
          dayBucket.byRuntimeKind.set(cell.kind, kindSlice);
        }
        kindSlice.requests += cell.requests;
        kindSlice.totalTokens += cell.totalTokens;
        kindSlice.costUsd += cell.costUsd;
      }

      let modelAgg = modelAggMap.get(modelKey);
      if (modelAgg === undefined) {
        modelAgg = {
          modelKey,
          providerId: cell.providerId,
          modelId: cell.modelId,
          runtimeKinds: new Set<string>(),
          sessions: new Set<number>(),
          requests: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          costUsd: 0,
          baseCostUsd: 0,
          cacheSavingsUsd: 0,
          pricedRequests: 0,
          unpricedRequests: 0
        };
        modelAggMap.set(modelKey, modelAgg);
      }
      modelAgg.runtimeKinds.add(cell.kind);
      for (const sid of cell.sessionIds) modelAgg.sessions.add(sid);
      modelAgg.requests += cell.requests;
      modelAgg.inputTokens += cell.inputTokens;
      modelAgg.cacheReadTokens += cell.cacheReadTokens;
      modelAgg.cacheWriteTokens += cell.cacheWriteTokens;
      modelAgg.outputTokens += cell.outputTokens;
      modelAgg.totalTokens += cell.totalTokens;
      modelAgg.costUsd += cell.costUsd;
      modelAgg.baseCostUsd += cell.baseCostUsd;
      modelAgg.cacheSavingsUsd += cell.cacheSavingsUsd;
      modelAgg.pricedRequests += cell.pricedRequests;
      modelAgg.unpricedRequests += cell.unpricedRequests;

      let provAgg = providerAggMap.get(cell.providerId);
      if (provAgg === undefined) {
        provAgg = {
          providerId: cell.providerId,
          sessions: new Set<number>(),
          requests: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          costUsd: 0,
          pricedRequests: 0,
          unpricedRequests: 0
        };
        providerAggMap.set(cell.providerId, provAgg);
      }
      for (const sid of cell.sessionIds) provAgg.sessions.add(sid);
      provAgg.requests += cell.requests;
      provAgg.inputTokens += cell.inputTokens;
      provAgg.cacheReadTokens += cell.cacheReadTokens;
      provAgg.cacheWriteTokens += cell.cacheWriteTokens;
      provAgg.outputTokens += cell.outputTokens;
      provAgg.totalTokens += cell.totalTokens;
      provAgg.costUsd += cell.costUsd;
      provAgg.pricedRequests += cell.pricedRequests;
      provAgg.unpricedRequests += cell.unpricedRequests;

      let kindAgg = kindAggMap.get(cell.kind);
      if (kindAgg === undefined) {
        kindAgg = {
          kind: cell.kind,
          sessions: new Set<number>(),
          requests: 0,
          totalTokens: 0,
          costUsd: 0,
          pricedRequests: 0,
          unpricedRequests: 0
        };
        kindAggMap.set(cell.kind, kindAgg);
      }
      for (const sid of cell.sessionIds) kindAgg.sessions.add(sid);
      kindAgg.requests += cell.requests;
      kindAgg.totalTokens += cell.totalTokens;
      kindAgg.costUsd += cell.costUsd;
      kindAgg.pricedRequests += cell.pricedRequests;
      kindAgg.unpricedRequests += cell.unpricedRequests;

      if (cell.source === 'sidera' && cell.scopeId !== null) {
        let roleAgg = roleAggMap.get(cell.scopeId);
        if (roleAgg === undefined) {
          roleAgg = {
            scopeId: cell.scopeId,
            roleName: cell.roleName ?? null,
            sessions: new Set<number>(),
            requests: 0,
            totalTokens: 0,
            costUsd: 0,
            lastUsedAt: cell.lastUsedAt
          };
          roleAggMap.set(cell.scopeId, roleAgg);
        }
        if (roleAgg.roleName === null && cell.roleName) {
          (roleAgg as { roleName: string | null }).roleName = cell.roleName;
        }
        for (const sid of cell.sessionIds) roleAgg.sessions.add(sid);
        roleAgg.requests += cell.requests;
        roleAgg.totalTokens += cell.totalTokens;
        roleAgg.costUsd += cell.costUsd;
        if (cell.lastUsedAt > roleAgg.lastUsedAt) {
          (roleAgg as { lastUsedAt: string }).lastUsedAt = cell.lastUsedAt;
        }
      }
    }

    const series: RuntimeAnalyticsSeriesBucket[] = win.dates.map((date) => {
      const bucket = dayBucketsMap.get(date)!;
      const modelSlices: RuntimeAnalyticsSeriesModelSlice[] = [...bucket.byModel.values()]
        .map((s) => ({
          modelKey: s.modelKey,
          providerId: s.providerId,
          modelId: s.modelId,
          requests: s.requests,
          totalTokens: s.totalTokens,
          costUsd: roundUsd(s.costUsd)
        }))
        .sort(
          (left, right) =>
            right.totalTokens - left.totalTokens ||
            right.costUsd - left.costUsd ||
            left.modelKey.localeCompare(right.modelKey)
        );
      const providerSlices: RuntimeAnalyticsSeriesProviderSlice[] = [...bucket.byProvider.values()]
        .map((s) => ({
          providerId: s.providerId,
          requests: s.requests,
          totalTokens: s.totalTokens,
          costUsd: roundUsd(s.costUsd)
        }))
        .sort(
          (left, right) =>
            right.totalTokens - left.totalTokens ||
            right.costUsd - left.costUsd ||
            left.providerId.localeCompare(right.providerId)
        );
      const kindSlices: RuntimeAnalyticsSeriesKindSlice[] = [...bucket.byRuntimeKind.values()]
        .map((s) => ({
          kind: s.kind,
          requests: s.requests,
          totalTokens: s.totalTokens,
          costUsd: roundUsd(s.costUsd)
        }))
        .sort(
          (left, right) =>
            right.totalTokens - left.totalTokens ||
            right.costUsd - left.costUsd ||
            left.kind.localeCompare(right.kind)
        );
      return {
        date: bucket.date,
        sessions: bucket.sessions.size,
        requests: bucket.requests,
        inputTokens: bucket.inputTokens,
        cacheReadTokens: bucket.cacheReadTokens,
        cacheWriteTokens: bucket.cacheWriteTokens,
        outputTokens: bucket.outputTokens,
        totalTokens: bucket.totalTokens,
        costUsd: roundUsd(bucket.costUsd),
        byModel: modelSlices,
        byProvider: providerSlices,
        byRuntimeKind: kindSlices
      };
    });

    const byModel: RuntimeAnalyticsModelRow[] = [...modelAggMap.values()]
      .map((m) => ({
        modelKey: m.modelKey,
        providerId: m.providerId,
        modelId: m.modelId,
        runtimeKinds: [...m.runtimeKinds].sort(),
        sessions: m.sessions.size,
        requests: m.requests,
        inputTokens: m.inputTokens,
        cacheReadTokens: m.cacheReadTokens,
        cacheWriteTokens: m.cacheWriteTokens,
        outputTokens: m.outputTokens,
        totalTokens: m.totalTokens,
        costUsd: roundUsd(m.costUsd),
        baseCostUsd: roundUsd(m.baseCostUsd),
        cacheSavingsUsd: roundUsd(m.cacheSavingsUsd),
        priced: m.pricedRequests > 0 || m.requests === 0
      }))
      .sort(
        (left, right) =>
          right.totalTokens - left.totalTokens ||
          right.costUsd - left.costUsd ||
          left.modelKey.localeCompare(right.modelKey)
      );

    const byProvider: RuntimeAnalyticsProviderRow[] = [...providerAggMap.values()]
      .map((p) => ({
        providerId: p.providerId,
        sessions: p.sessions.size,
        requests: p.requests,
        inputTokens: p.inputTokens,
        cacheReadTokens: p.cacheReadTokens,
        cacheWriteTokens: p.cacheWriteTokens,
        outputTokens: p.outputTokens,
        totalTokens: p.totalTokens,
        costUsd: roundUsd(p.costUsd),
        priced: p.pricedRequests > 0 || p.requests === 0,
        unpricedRequests: p.unpricedRequests
      }))
      .sort(
        (left, right) =>
          right.totalTokens - left.totalTokens ||
          right.costUsd - left.costUsd ||
          left.providerId.localeCompare(right.providerId)
      );

    const byRuntimeKind: RuntimeAnalyticsKindRow[] = [...kindAggMap.values()]
      .map((k) => ({
        kind: k.kind,
        sessions: k.sessions.size,
        requests: k.requests,
        totalTokens: k.totalTokens,
        costUsd: roundUsd(k.costUsd),
        priced: k.pricedRequests > 0 || k.requests === 0,
        unpricedRequests: k.unpricedRequests
      }))
      .sort(
        (left, right) =>
          right.totalTokens - left.totalTokens ||
          right.costUsd - left.costUsd ||
          left.kind.localeCompare(right.kind)
      );

    const byRole: RuntimeAnalyticsRoleRow[] = [];
    if (params.scope !== 'local') {
      let summaries: readonly SideraRoleCatalogSummary[] = [];
      const listRoleSummaries =
        this.#options.listRoleSummaries ?? this.#options.sideraUsageReader?.listRoleSummaries;
      if (listRoleSummaries !== undefined) {
        try {
          summaries = await listRoleSummaries();
        } catch {
          summaries = [];
        }
      }
      const summaryById = new Map<string, SideraRoleCatalogSummary>();
      for (const summary of summaries) {
        if (typeof summary.roleId === 'string' && summary.roleId.length > 0) {
          summaryById.set(summary.roleId, summary);
        }
      }
      const roleIds = new Set<string>([...summaryById.keys(), ...roleAggMap.keys()]);
      for (const roleId of roleIds) {
        const summary = summaryById.get(roleId);
        const agg = roleAggMap.get(roleId);
        if (agg === undefined && summary === undefined) continue;
        if (summary !== undefined && agg === undefined && params.providerFilter !== null) {
          // A role summary with zero usage does not belong to a specific provider filter.
          continue;
        }
        const roleTokens = agg?.totalTokens ?? 0;
        const tokenShare = totalTokens > 0 ? roleTokens / totalTokens : null;
        byRole.push({
          roleId,
          name: summary?.name ?? agg?.roleName ?? roleId,
          boundToRuntime: Boolean(summary?.runtimeKind || summary?.runtimeId),
          ...(summary?.runtimeKind === undefined ? {} : { runtimeKind: summary.runtimeKind }),
          ...(summary?.runtimeId === undefined ? {} : { runtimeId: summary.runtimeId }),
          ...(summary?.providerId !== undefined || summary?.modelId !== undefined
            ? {
                model: {
                  providerId: summary?.providerId ?? 'unknown',
                  modelId: summary?.modelId ?? 'unknown'
                }
              }
            : {}),
          sessions: agg?.sessions.size ?? 0,
          requests: agg?.requests ?? 0,
          activeExecutions: summary?.activeExecutions ?? 0,
          totalTokens: roleTokens,
          costUsd: roundUsd(agg?.costUsd ?? 0),
          tokenShare,
          ...(agg?.lastUsedAt === undefined ? {} : { lastUsedAt: agg.lastUsedAt })
        });
      }
      byRole.sort(
        (left, right) =>
          right.totalTokens - left.totalTokens ||
          right.requests - left.requests ||
          Number(right.boundToRuntime) - Number(left.boundToRuntime) ||
          left.name.localeCompare(right.name) ||
          left.roleId.localeCompare(right.roleId)
      );
    }

    const cacheHitRate = inputTokens > 0 ? Math.min(1, cacheReadTokens / inputTokens) : null;
    let projectedTotals: RuntimeAnalyticsSummary['totals'] = {
      sessions: totalSessions.size,
      requests,
      succeeded,
      failed,
      running,
      inputTokens,
      uncachedInputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      reasoningTokens,
      totalTokens,
      cacheHitRate,
      costUsd: roundUsd(costUsd),
      baseCostUsd: roundUsd(baseCostUsd),
      cacheSavingsUsd: roundUsd(cacheSavingsUsd),
      pricedRequests,
      unpricedRequests
    };
    if (params.scope === 'all') {
      const sideraTotals = this.#sumTotals(
        filteredCells.filter((cell) => cell.source === 'sidera')
      );
      const localTotals = this.#sumTotals(
        filteredCells.filter((cell) => cell.source === 'local')
      );
      const combinedInput = sideraTotals.inputTokens + localTotals.inputTokens;
      const combinedCacheRead = sideraTotals.cacheReadTokens + localTotals.cacheReadTokens;
      projectedTotals = {
        sessions: sideraTotals.sessions + localTotals.sessions,
        requests: sideraTotals.requests + localTotals.requests,
        succeeded: sideraTotals.succeeded + localTotals.succeeded,
        failed: sideraTotals.failed + localTotals.failed,
        running: sideraTotals.running + localTotals.running,
        inputTokens: combinedInput,
        uncachedInputTokens:
          sideraTotals.uncachedInputTokens + localTotals.uncachedInputTokens,
        cacheReadTokens: combinedCacheRead,
        cacheWriteTokens: sideraTotals.cacheWriteTokens + localTotals.cacheWriteTokens,
        outputTokens: sideraTotals.outputTokens + localTotals.outputTokens,
        reasoningTokens: sideraTotals.reasoningTokens + localTotals.reasoningTokens,
        totalTokens: sideraTotals.totalTokens + localTotals.totalTokens,
        cacheHitRate: combinedInput > 0 ? Math.min(1, combinedCacheRead / combinedInput) : null,
        costUsd: sideraTotals.costUsd + localTotals.costUsd,
        baseCostUsd: sideraTotals.baseCostUsd + localTotals.baseCostUsd,
        cacheSavingsUsd: sideraTotals.cacheSavingsUsd + localTotals.cacheSavingsUsd,
        pricedRequests: sideraTotals.pricedRequests + localTotals.pricedRequests,
        unpricedRequests: sideraTotals.unpricedRequests + localTotals.unpricedRequests
      };
    }
    return {
      kind: params.kind,
      days: params.days,
      scope: params.scope,
      providerFilter: params.providerFilter,
      windowStart: win.windowStart,
      windowEnd: win.windowEnd,
      computedAt: snapshot.computedAt,
      stale: params.stale,
      refreshing: params.refreshing,
      availableProviders,
      scopeTotals: {
        all: allCounter,
        sidera: sideraCounter,
        local: localCounter
      },
      totals: projectedTotals,
      series,
      byModel,
      byProvider,
      byRuntimeKind,
      byRole
    };
  }

  async getSummary(query?: RuntimeAnalyticsQuery): Promise<RuntimeAnalyticsSummary> {
    const days: RuntimeAnalyticsDays = query?.days ?? 30;
    const scope: RuntimeAnalyticsScope = query?.scope ?? 'all';
    const kind: 'all' | string = query?.kind ?? 'all';
    const rawProvider = query?.provider?.trim().toLowerCase() ?? '';
    const providerFilter = rawProvider === '' || rawProvider === 'all' ? null : rawProvider;
    const refresh = query?.refresh === true;
    const nowMs = this.#now().getTime();
    const ttlExpired = this.#scannerMode && nowMs - this.#lastScanMs > this.#ttlMs;

    if (refresh || this.#snapshot === null || ttlExpired) {
      await this.#runSingleflightRefresh(true);
      const snapshot = this.#snapshot;
      if (snapshot === null) {
        const nowIso = this.#now().toISOString();
        const empty: PersistedAnalyticsSnapshot = {
          version: CACHE_SCHEMA_VERSION,
          computedAt: nowIso,
          windowEndDate: nowIso.slice(0, 10),
          horizonDays: HORIZON_DAYS,
          fingerprint: { sideraDb: 'empty', nativeFs: 'empty' },
          cells: []
        };
        return this.#projectSnapshot(empty, {
          kind,
          days,
          scope,
          providerFilter,
          stale: false,
          refreshing: false
        });
      }
      return this.#projectSnapshot(snapshot, {
        kind,
        days,
        scope,
        providerFilter,
        stale: false,
        refreshing: false
      });
    }

    const snapshot = this.#snapshot;
    const todayDate = formatUtcDateKey(this.#now().getTime());
    const dateDirty = snapshot.windowEndDate !== todayDate;
    const stale = dateDirty || !this.#verifiedSinceStartup;
    if (!this.#scannerMode) this.#scheduleBackgroundRevalidate();
    const refreshing = this.#inFlightRefresh !== undefined || stale;
    return this.#projectSnapshot(snapshot, {
      kind,
      days,
      scope,
      providerFilter,
      stale,
      refreshing
    });
  }

  async warmup(): Promise<void> {
    if (this.#closing) return;
    if (this.#snapshot === null) {
      await this.#runSingleflightRefresh(true);
      return;
    }
    if (this.#scannerMode) {
      const nowMs = this.#now().getTime();
      if (nowMs - this.#lastScanMs > this.#ttlMs) {
        await this.#runSingleflightRefresh(true);
      }
      return;
    }
    const todayDate = formatUtcDateKey(this.#now().getTime());
    const horizon = resolveUtcDayWindow(HORIZON_DAYS, this.#now());
    let sideraHash = 'unavailable';
    if (this.#options.sideraUsageReader !== undefined) {
      try {
        const records = await this.#options.sideraUsageReader.readUsage();
        sideraHash = hashRecords(Array.isArray(records) ? records : []);
      } catch {
        sideraHash = 'unavailable';
      }
    } else {
      sideraHash = hashRecords([]);
    }
    const nativeFs = await computeNativeSourcesFingerprint(this.#options, horizon.windowStartMs);
    if (this.#closing) return;
    if (
      this.#snapshot.windowEndDate !== todayDate ||
      this.#snapshot.fingerprint.sideraDb !== sideraHash ||
      this.#snapshot.fingerprint.nativeFs !== nativeFs
    ) {
      await this.#runSingleflightRefresh(true);
    } else {
      this.#verifiedSinceStartup = true;
    }
  }

  invalidate(): void {
    this.#verifiedSinceStartup = false;
    this.#scheduleBackgroundRevalidate();
  }

  async close(): Promise<void> {
    this.#closing = true;
    if (this.#bgCheckTimer !== undefined) {
      clearImmediate(this.#bgCheckTimer);
      this.#bgCheckTimer = undefined;
    }
    this.#nativeCache.close();
    const pending: Promise<unknown>[] = [];
    if (this.#inFlightRefresh !== undefined) pending.push(this.#inFlightRefresh);
    if (this.#inFlightBgCheck !== undefined) pending.push(this.#inFlightBgCheck);
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
  }
}

export function createRuntimeUsageAnalyticsService(
  options: RuntimeUsageAnalyticsServiceOptions
): RuntimeUsageAnalytics {
  return new RuntimeUsageAnalyticsService(options);
}
