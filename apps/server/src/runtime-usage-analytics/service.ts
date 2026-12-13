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

import type Database from 'better-sqlite3';

import type { CatalogModule } from '@sidera/catalog';
import {
  DEFAULT_NATIVE_USAGE_CACHE_WINDOW_DAYS,
  NATIVE_HISTORICAL_USAGE_KINDS,
  NativeHistoricalUsageCache,
  defaultClaudeConfigDir,
  defaultCodexHome,
  defaultNativeDataDirectory,
  readNativeHistoricalUsage,
  type ModelSelection,
  type NativeHistoricalUsageRecord,
  type RuntimeAuthSource,
  type RuntimeModule,
  type RuntimeNativeHistoricalUsageOptions
} from '@sidera/runtime';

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
  RuntimeAnalyticsSeriesModelSlice,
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

export interface RuntimeUsageAnalyticsServiceOptions {
  readonly dataDir: string;
  readonly db: Database.Database;
  readonly runtime: RuntimeModule;
  readonly catalog?: CatalogModule;
  readonly nativeHistoricalUsage?: RuntimeNativeHistoricalUsageOptions;
  readonly nativeDataDirectory?: string;
  readonly codexHomeDirectory?: string;
  readonly codexEnvironment?: Readonly<Record<string, string>>;
  readonly claudeConfigDirectory?: string;
  readonly claudeEnvironment?: Readonly<Record<string, string>>;
  readonly piAgentDirectory?: string;
  readonly piEnvironment?: Readonly<Record<string, string>>;
  readonly runtimeEnvironmentOverrides?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly now?: () => Date;
  readonly onUpdated?: (computedAt: string) => void;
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

interface ActiveScopeSnapshot {
  readonly count: number;
  readonly kind: string;
  readonly runtimeId: string;
  readonly lastUpdatedAt: string;
}

interface PersistedAnalyticsSnapshot {
  readonly version: typeof CACHE_SCHEMA_VERSION;
  readonly computedAt: string;
  readonly windowEndDate: string;
  readonly horizonDays: number;
  readonly fingerprint: AnalyticsSourceFingerprint;
  readonly cells: readonly PreAggregatedUsageCell[];
  readonly activeByScope: Readonly<Record<string, ActiveScopeSnapshot>>;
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

function resolveUtcDayWindow(days: number, nowDate: Date): {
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
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function optionalNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function parseUsageEventJson(dataJson: string | null): {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly nativeCostUsd?: number;
} {
  if (dataJson === null) {
    return {
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0
    };
  }
  try {
    const parsed: unknown = JSON.parse(dataJson);
    if (!isPlainRecord(parsed)) {
      return {
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0
      };
    }
    const usageObj = isPlainRecord(parsed.usage) ? parsed.usage : undefined;
    const nested = usageObj !== undefined && isPlainRecord(usageObj.tokens) ? usageObj.tokens : undefined;
    const nestedCache = nested !== undefined && isPlainRecord(nested.cache) ? nested.cache : undefined;
    const legacyCache = isPlainRecord(parsed.cache) ? parsed.cache : undefined;
    const costObj = isPlainRecord(parsed.cost) ? parsed.cost : undefined;

    const rawInput = nonNegativeNumber(nested?.input ?? parsed.input ?? parsed.inputTokens);
    const rawOutput = nonNegativeNumber(nested?.output ?? parsed.output ?? parsed.outputTokens);
    const rawReasoning = nonNegativeNumber(
      nested?.reasoning ?? parsed.reasoning ?? parsed.reasoningTokens
    );
    const rawCacheRead = nonNegativeNumber(
      nested?.cacheRead ??
        nestedCache?.read ??
        parsed.cacheRead ??
        parsed.cacheReadTokens ??
        legacyCache?.read
    );
    const rawCacheWrite = nonNegativeNumber(
      nested?.cacheWrite ??
        nestedCache?.write ??
        parsed.cacheWrite ??
        parsed.cacheWriteTokens ??
        legacyCache?.write
    );
    const nativeCostUsd = optionalNonNegativeNumber(
      usageObj?.costUsd ?? parsed.costUsd ?? costObj?.total
    );

    const inputTokens = Math.max(rawInput, rawCacheRead + rawCacheWrite);
    return {
      inputTokens,
      outputTokens: rawOutput,
      reasoningTokens: rawReasoning,
      cacheReadTokens: Math.min(inputTokens, rawCacheRead),
      cacheWriteTokens: Math.min(Math.max(0, inputTokens - Math.min(inputTokens, rawCacheRead)), rawCacheWrite),
      ...(nativeCostUsd === undefined ? {} : { nativeCostUsd })
    };
  } catch {
    return {
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0
    };
  }
}

function parseModelSelection(raw: string | null): { readonly providerId: string; readonly modelId: string } | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) return null;
    const rawProvider = typeof parsed.providerId === 'string' ? parsed.providerId.trim() : '';
    const rawModel = typeof parsed.modelId === 'string' ? parsed.modelId.trim() : '';
    if (rawModel === '' && rawProvider === '') return null;
    let providerId = rawProvider;
    let modelId = rawModel;
    if (providerId === '' && modelId.includes('/')) {
      const idx = modelId.indexOf('/');
      providerId = modelId.slice(0, idx).trim();
      modelId = modelId.slice(idx + 1).trim();
    }
    return {
      providerId: (providerId || 'unknown').toLowerCase(),
      modelId: modelId || 'unknown'
    };
  } catch {
    return null;
  }
}

function resolveHomeDir(opts: RuntimeUsageAnalyticsServiceOptions): string {
  const configured = opts.nativeHistoricalUsage?.homeDir?.trim();
  if (configured !== undefined && configured !== '') return configured;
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

  const queue: Array<{ readonly dir: string; readonly depth: number }> = [{ dir: rootDir, depth: 0 }];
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

async function computeNativeSourcesFingerprint(
  opts: RuntimeUsageAnalyticsServiceOptions,
  horizonStartMs: number
): Promise<string> {
  if (opts.nativeHistoricalUsage?.enabled !== true) {
    return 'disabled';
  }
  const home = resolveHomeDir(opts);
  const env = opts.nativeHistoricalUsage.env ?? {};
  const tokens: string[] = [];

  // OpenCode paths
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

  // Claude path
  const claudeOverride =
    opts.claudeConfigDirectory ??
    opts.claudeEnvironment?.CLAUDE_CONFIG_DIR ??
    opts.runtimeEnvironmentOverrides?.claude?.CLAUDE_CONFIG_DIR;
  const claudeConfigDir =
    claudeOverride !== undefined && claudeOverride.trim() !== '' && path.isAbsolute(claudeOverride)
      ? claudeOverride
      : defaultClaudeConfigDir(env, home);

  // Codex path
  const codexOverride =
    opts.codexHomeDirectory ??
    opts.codexEnvironment?.CODEX_HOME ??
    opts.runtimeEnvironmentOverrides?.codex?.CODEX_HOME;
  const codexHome =
    codexOverride !== undefined && codexOverride.trim() !== '' && path.isAbsolute(codexOverride)
      ? codexOverride
      : defaultCodexHome(env, home);

  // Pi path
  const piDir = resolvePiDir(opts, home);

  // Antigravity path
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
  if (!isPlainRecord(raw.activeByScope)) return false;
  return true;
}

function normalizeProviderId(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  return trimmed === '' ? 'unknown' : trimmed;
}

export class RuntimeUsageAnalyticsService implements RuntimeUsageAnalytics {
  readonly #options: RuntimeUsageAnalyticsServiceOptions;
  readonly #cachePath: string;
  readonly #now: () => Date;
  readonly #nativeCache = new NativeHistoricalUsageCache();
  #snapshot: PersistedAnalyticsSnapshot | null = null;
  #verifiedSinceStartup = false;
  #inFlightRefresh: Promise<void> | undefined;
  #inFlightBgCheck: Promise<void> | undefined;
  #bgCheckTimer: NodeJS.Immediate | undefined;
  #closing = false;

  constructor(options: RuntimeUsageAnalyticsServiceOptions) {
    this.#options = options;
    this.#cachePath = path.join(path.resolve(options.dataDir), CACHE_FILE_NAME);
    this.#now = options.now ?? (() => new Date());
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

  #computeSideraDbFingerprint(): string {
    if (this.#closing) return 'closing';
    try {
      const execRow = this.#options.db
        .prepare(
          `SELECT
             COUNT(*) AS c,
             COALESCE(MAX(updated_at), '') AS max_u,
             COALESCE(MAX(last_event_sequence), 0) AS max_seq
           FROM runtime_executions`
        )
        .get() as { c?: number; max_u?: string; max_seq?: number } | undefined;
      const eventRow = this.#options.db
        .prepare(
          `SELECT
             COUNT(*) AS c,
             COALESCE(MAX(rowid), 0) AS max_id
           FROM runtime_execution_events
           WHERE kind = 'usage'`
        )
        .get() as { c?: number; max_id?: number } | undefined;
      const instRow = this.#options.db
        .prepare(`SELECT COUNT(*) AS c FROM runtime_installations`)
        .get() as { c?: number } | undefined;
      return `${execRow?.c ?? 0}|${execRow?.max_u ?? ''}|${execRow?.max_seq ?? 0}|${eventRow?.c ?? 0}|${eventRow?.max_id ?? 0}|${instRow?.c ?? 0}`;
    } catch {
      return 'unavailable';
    }
  }

  #listKnownWorkbenchSessionsByKind(): Map<string, Set<string>> {
    const byKind = new Map<string, Set<string>>();
    if (this.#closing) return byKind;
    try {
      const rows = this.#options.db
        .prepare(
          `SELECT DISTINCT i.kind AS kind, s.native_session_id AS session_id
           FROM runtime_sessions s
           INNER JOIN runtime_installations i ON i.runtime_id = s.runtime_id
           WHERE s.native_session_id IS NOT NULL AND s.native_session_id != ''
           UNION
           SELECT DISTINCT i.kind AS kind, e.native_session_id AS session_id
           FROM runtime_executions e
           INNER JOIN runtime_installations i ON i.runtime_id = e.runtime_id
           WHERE e.native_session_id IS NOT NULL AND e.native_session_id != ''`
        )
        .all() as Array<{ kind?: unknown; session_id?: unknown }>;
      for (const row of rows) {
        const kind = typeof row.kind === 'string' ? row.kind.trim() : '';
        const sessionId = typeof row.session_id === 'string' ? row.session_id.trim() : '';
        if (kind === '' || sessionId === '') continue;
        let set = byKind.get(kind);
        if (set === undefined) {
          set = new Set<string>();
          byKind.set(kind, set);
        }
        set.add(sessionId);
      }
    } catch {
      // Ignore if DB lacks tables in minimal mock hosts.
    }
    return byKind;
  }

  async #scanAndBuildSnapshot(notifyOnChange: boolean): Promise<void> {
    if (this.#closing) return;
    const nowDate = this.#now();
    const horizon = resolveUtcDayWindow(HORIZON_DAYS, nowDate);
    const knownBeforeScan = this.#listKnownWorkbenchSessionsByKind();

    // 1. Read external native CLI logs in parallel (read-only, zero writes) when enabled.
    const nativeRecordsByKind = new Map<string, readonly NativeHistoricalUsageRecord[]>();
    if (this.#options.nativeHistoricalUsage?.enabled === true) {
      const entries = await Promise.all(
        NATIVE_HISTORICAL_USAGE_KINDS.map(async (kind) => {
          if (this.#closing) return [kind, [] as readonly NativeHistoricalUsageRecord[]] as const;
          const res = await readNativeHistoricalUsage({
            kind,
            windowStartMs: horizon.windowStartMs,
            windowEndMs: horizon.windowEndMs,
            knownWorkbenchSessionIds: knownBeforeScan.get(kind) ?? new Set<string>(),
            cache: this.#nativeCache,
            cacheHorizonStartMs: horizon.windowStartMs,
            ...(this.#options.nativeHistoricalUsage?.homeDir === undefined
              ? {}
              : { homeDir: this.#options.nativeHistoricalUsage.homeDir }),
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
    }

    if (this.#closing) return;

    const nativeFsFingerprint = await computeNativeSourcesFingerprint(
      this.#options,
      horizon.windowStartMs
    );
    if (this.#closing) return;

    // 2. Read SIDERA executions, known sessions, active claims, and DB fingerprint in one consistent snapshot.
    const sideraDbFingerprint = this.#computeSideraDbFingerprint();
    const knownSessionsAfterScan = this.#listKnownWorkbenchSessionsByKind();

    interface MutableCell {
      readonly date: string;
      readonly source: 'sidera' | 'local';
      readonly kind: string;
      readonly providerId: string;
      readonly modelId: string;
      readonly scopeId: string | null;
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

    const sessionIndexByKey = new Map<string, number>();
    const sessionIndex = (key: string): number => {
      const existing = sessionIndexByKey.get(key);
      if (existing !== undefined) return existing;
      const next = sessionIndexByKey.size;
      sessionIndexByKey.set(key, next);
      return next;
    };

    const cellsMap = new Map<string, MutableCell>();
    const accumulateRecord = (params: {
      readonly date: string;
      readonly source: 'sidera' | 'local';
      readonly kind: string;
      readonly providerId: string;
      readonly modelId: string;
      readonly scopeId: string | null;
      readonly sessionKey: string;
      readonly state: 'succeeded' | 'failed' | 'running' | 'other';
      readonly inputTokens: number;
      readonly cacheReadTokens: number;
      readonly cacheWriteTokens: number;
      readonly outputTokens: number;
      readonly reasoningTokens: number;
      readonly nativeCostUsd?: number;
      readonly usedAtIso: string;
    }): void => {
      const providerId = normalizeProviderId(params.providerId);
      const modelId = params.modelId.trim() || 'unknown';
      const cellKey = `${params.date}\0${params.source}\0${params.kind}\0${providerId}\0${modelId}\0${params.scopeId ?? ''}`;
      let cell = cellsMap.get(cellKey);
      if (cell === undefined) {
        cell = {
          date: params.date,
          source: params.source,
          kind: params.kind,
          providerId,
          modelId,
          scopeId: params.scopeId,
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
          lastUsedAt: params.usedAtIso,
          sessionSet: new Set<number>()
        };
        cellsMap.set(cellKey, cell);
      }

      const cost = computeCostSplit({
        providerId,
        modelId,
        inputTokens: params.inputTokens,
        cacheReadTokens: params.cacheReadTokens,
        cacheWriteTokens: params.cacheWriteTokens,
        outputTokens: params.outputTokens,
        ...(params.nativeCostUsd === undefined ? {} : { nativeCostUsd: params.nativeCostUsd })
      });

      const safeInput = Math.max(0, params.inputTokens);
      const safeCacheRead = Math.min(safeInput, Math.max(0, params.cacheReadTokens));
      const safeCacheWrite = Math.min(
        Math.max(0, safeInput - safeCacheRead),
        Math.max(0, params.cacheWriteTokens)
      );
      const safeOutput = Math.max(0, params.outputTokens);
      const safeTotal = safeInput + safeOutput;

      cell.requests += 1;
      if (params.state === 'succeeded') cell.succeeded += 1;
      else if (params.state === 'failed') cell.failed += 1;
      else if (params.state === 'running') cell.running += 1;

      cell.inputTokens += safeInput;
      cell.uncachedInputTokens += cost.uncachedInputTokens;
      cell.cacheReadTokens += safeCacheRead;
      cell.cacheWriteTokens += safeCacheWrite;
      cell.outputTokens += safeOutput;
      cell.reasoningTokens += Math.max(0, params.reasoningTokens);
      cell.totalTokens += safeTotal;
      cell.costUsd += cost.costUsd;
      cell.baseCostUsd += cost.baseCostUsd;
      cell.cacheSavingsUsd += cost.cacheSavingsUsd;
      if (cost.priced) cell.pricedRequests += 1;
      else cell.unpricedRequests += 1;
      if (params.usedAtIso > cell.lastUsedAt) {
        cell.lastUsedAt = params.usedAtIso;
      }
      cell.sessionSet.add(sessionIndex(params.sessionKey));
    };

    const activeByScope: Record<string, ActiveScopeSnapshot> = {};

    try {
      const activeRows = this.#options.db
        .prepare(
          `SELECT
             e.scope_id,
             i.kind,
             e.runtime_id,
             COUNT(*) AS active_count,
             MAX(strftime('%Y-%m-%dT%H:%M:%fZ', e.updated_at)) AS max_updated_at
           FROM runtime_executions e
           INNER JOIN runtime_installations i ON i.runtime_id = e.runtime_id
           WHERE e.claim_active = 1
           GROUP BY e.scope_id, i.kind, e.runtime_id`
        )
        .all() as Array<{
          scope_id?: unknown;
          kind?: unknown;
          runtime_id?: unknown;
          active_count?: unknown;
          max_updated_at?: unknown;
        }>;
      for (const row of activeRows) {
        const scopeId = typeof row.scope_id === 'string' ? row.scope_id : '';
        const kind = typeof row.kind === 'string' ? row.kind : '';
        const runtimeId = typeof row.runtime_id === 'string' ? row.runtime_id : '';
        const count = typeof row.active_count === 'number' ? row.active_count : 0;
        const lastUpdatedAt = typeof row.max_updated_at === 'string' ? row.max_updated_at : '';
        if (scopeId === '' || count <= 0) continue;
        const key = `${scopeId}\0${kind}`;
        const prev = activeByScope[key];
        activeByScope[key] = {
          count: (prev?.count ?? 0) + count,
          kind,
          runtimeId,
          lastUpdatedAt:
            prev !== undefined && prev.lastUpdatedAt > lastUpdatedAt
              ? prev.lastUpdatedAt
              : lastUpdatedAt
        };
      }

      const execRows = this.#options.db
        .prepare(
          `SELECT
             e.execution_id,
             e.scope_id,
             e.native_session_id,
             e.state,
             e.requested_model_json,
             e.reported_model_json,
             strftime('%Y-%m-%dT%H:%M:%fZ', e.created_at) AS created_at_utc,
             strftime('%Y-%m-%dT%H:%M:%fZ', e.updated_at) AS updated_at_utc,
             i.kind AS runtime_kind,
             u.data_json AS latest_usage_json
           FROM runtime_executions e
           INNER JOIN runtime_installations i ON i.runtime_id = e.runtime_id
           LEFT JOIN runtime_execution_events u
             ON u.execution_id = e.execution_id
            AND u.kind = 'usage'
            AND u.sequence = (
              SELECT MAX(ev.sequence)
              FROM runtime_execution_events ev
              WHERE ev.execution_id = e.execution_id
                AND ev.kind = 'usage'
            )
           WHERE strftime('%Y-%m-%dT%H:%M:%fZ', e.created_at) >= ?
             AND strftime('%Y-%m-%dT%H:%M:%fZ', e.created_at) <= ?`
        )
        .all(horizon.windowStart, horizon.windowEnd) as Array<{
          execution_id?: unknown;
          scope_id?: unknown;
          native_session_id?: unknown;
          state?: unknown;
          requested_model_json?: unknown;
          reported_model_json?: unknown;
          created_at_utc?: unknown;
          updated_at_utc?: unknown;
          runtime_kind?: unknown;
          latest_usage_json?: unknown;
        }>;

      for (const row of execRows) {
        const executionId = typeof row.execution_id === 'string' ? row.execution_id : '';
        const scopeId = typeof row.scope_id === 'string' && row.scope_id !== '' ? row.scope_id : null;
        const nativeSessionId =
          typeof row.native_session_id === 'string' ? row.native_session_id.trim() : '';
        const kind = typeof row.runtime_kind === 'string' ? row.runtime_kind.trim() : '';
        const createdAtUtc = typeof row.created_at_utc === 'string' ? row.created_at_utc : '';
        const updatedAtUtc =
          typeof row.updated_at_utc === 'string' && row.updated_at_utc !== ''
            ? row.updated_at_utc
            : createdAtUtc;
        if (executionId === '' || kind === '' || createdAtUtc.length < 10) continue;

        const tokens = parseUsageEventJson(
          typeof row.latest_usage_json === 'string' ? row.latest_usage_json : null
        );
        const model =
          parseModelSelection(
            typeof row.reported_model_json === 'string' ? row.reported_model_json : null
          ) ??
          parseModelSelection(
            typeof row.requested_model_json === 'string' ? row.requested_model_json : null
          ) ?? { providerId: kind, modelId: 'unknown' };

        const rawState = typeof row.state === 'string' ? row.state : '';
        const mappedState: 'succeeded' | 'failed' | 'running' | 'other' =
          rawState === 'succeeded'
            ? 'succeeded'
            : rawState === 'failed'
              ? 'failed'
              : rawState === 'preparing' || rawState === 'running' || rawState === 'waiting'
                ? 'running'
                : 'other';

        const sessionKey =
          nativeSessionId !== ''
            ? `sidera\0${kind}\0${nativeSessionId}`
            : `sidera\0${kind}\0exec:${executionId}`;

        accumulateRecord({
          date: createdAtUtc.slice(0, 10),
          source: 'sidera',
          kind,
          providerId: model.providerId,
          modelId: model.modelId,
          scopeId,
          sessionKey,
          state: mappedState,
          inputTokens: tokens.inputTokens,
          cacheReadTokens: tokens.cacheReadTokens,
          cacheWriteTokens: tokens.cacheWriteTokens,
          outputTokens: tokens.outputTokens,
          reasoningTokens: tokens.reasoningTokens,
          ...(tokens.nativeCostUsd === undefined ? {} : { nativeCostUsd: tokens.nativeCostUsd }),
          usedAtIso: updatedAtUtc
        });
      }
    } catch {
      // Tolerate minimal test stubs without SQLite execution tables.
    }

    // 3. Accumulate strictly disjoint external local CLI records.
    for (const [kind, recs] of nativeRecordsByKind.entries()) {
      const knownIds = knownSessionsAfterScan.get(kind);
      for (const rec of recs) {
        if (knownIds?.has(rec.sessionId) === true) continue;
        if (rec.timestampMs < horizon.windowStartMs || rec.timestampMs > horizon.windowEndMs) {
          continue;
        }
        const usedAtIso = new Date(rec.timestampMs).toISOString();
        accumulateRecord({
          date: usedAtIso.slice(0, 10),
          source: 'local',
          kind,
          providerId: rec.providerId,
          modelId: rec.modelId,
          scopeId: null,
          sessionKey: `local\0${kind}\0${rec.sessionId}`,
          state: 'succeeded',
          inputTokens: rec.inputTokens,
          cacheReadTokens: rec.cacheReadTokens,
          cacheWriteTokens: rec.cacheWriteTokens,
          outputTokens: rec.outputTokens,
          reasoningTokens: rec.reasoningTokens,
          usedAtIso
        });
      }
    }

    const cells: PreAggregatedUsageCell[] = [...cellsMap.values()].map((cell) => ({
      date: cell.date,
      source: cell.source,
      kind: cell.kind,
      providerId: cell.providerId,
      modelId: cell.modelId,
      scopeId: cell.scopeId,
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

    const prevFingerprint = this.#snapshot?.fingerprint;
    const computedAt = this.#now().toISOString();
    const nextSnapshot: PersistedAnalyticsSnapshot = {
      version: CACHE_SCHEMA_VERSION,
      computedAt,
      windowEndDate: horizon.windowEndDate,
      horizonDays: HORIZON_DAYS,
      fingerprint: {
        sideraDb: sideraDbFingerprint,
        nativeFs: nativeFsFingerprint
      },
      cells,
      activeByScope
    };

    const changed =
      prevFingerprint === undefined ||
      prevFingerprint.sideraDb !== nextSnapshot.fingerprint.sideraDb ||
      prevFingerprint.nativeFs !== nextSnapshot.fingerprint.nativeFs ||
      this.#snapshot?.windowEndDate !== nextSnapshot.windowEndDate;

    this.#snapshot = nextSnapshot;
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
    if (this.#inFlightRefresh !== undefined) {
      return this.#inFlightRefresh;
    }
    const task = this.#scanAndBuildSnapshot(notifyOnChange).finally(() => {
      if (this.#inFlightRefresh === task) {
        this.#inFlightRefresh = undefined;
      }
    });
    this.#inFlightRefresh = task;
    return task;
  }

  #scheduleBackgroundRevalidate(): void {
    if (
      this.#closing ||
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
        const sideraDb = this.#computeSideraDbFingerprint();
        const nativeFs = await computeNativeSourcesFingerprint(this.#options, horizon.windowStartMs);
        if (this.#closing) return;
        const dirty =
          current.windowEndDate !== horizon.windowEndDate ||
          current.fingerprint.sideraDb !== sideraDb ||
          current.fingerprint.nativeFs !== nativeFs;
        if (dirty) {
          await this.#runSingleflightRefresh(true);
        } else {
          this.#verifiedSinceStartup = true;
        }
      })().finally(() => {
        if (this.#inFlightBgCheck === checkTask) {
          this.#inFlightBgCheck = undefined;
        }
      });
      this.#inFlightBgCheck = checkTask;
    });
    this.#bgCheckTimer.unref?.();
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

    // Filter cells by date window and kind first.
    const kindWindowCells = snapshot.cells.filter(
      (cell) =>
        cell.date >= win.windowStartDate &&
        cell.date <= win.windowEndDate &&
        (params.kind === 'all' || cell.kind === params.kind)
    );

    // 1. availableProviders: computed over (days, kind, scope) BEFORE providerFilter.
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
          right.totalTokens - left.totalTokens ||
          right.costUsd - left.costUsd ||
          left.providerId.localeCompare(right.providerId)
      );

    // 2. scopeTotals: computed over (days, kind, providerFilter) across all / sidera / local.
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

    // 3. Exact filtered cells for (days, kind, scope, providerFilter).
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
        byModel: new Map()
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
    }

    interface MutableKindAgg {
      readonly kind: string;
      readonly sessions: Set<number>;
      requests: number;
      totalTokens: number;
      costUsd: number;
    }

    interface MutableRoleAgg {
      readonly scopeId: string;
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

      // Series bucket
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
      }

      // By Model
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
          pricedRequests: 0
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

      // By Provider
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
          costUsd: 0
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

      // By RuntimeKind
      let kindAgg = kindAggMap.get(cell.kind);
      if (kindAgg === undefined) {
        kindAgg = {
          kind: cell.kind,
          sessions: new Set<number>(),
          requests: 0,
          totalTokens: 0,
          costUsd: 0
        };
        kindAggMap.set(cell.kind, kindAgg);
      }
      for (const sid of cell.sessionIds) kindAgg.sessions.add(sid);
      kindAgg.requests += cell.requests;
      kindAgg.totalTokens += cell.totalTokens;
      kindAgg.costUsd += cell.costUsd;

      // By Role (SIDERA scopeId only)
      if (cell.source === 'sidera' && cell.scopeId !== null) {
        let roleAgg = roleAggMap.get(cell.scopeId);
        if (roleAgg === undefined) {
          roleAgg = {
            scopeId: cell.scopeId,
            sessions: new Set<number>(),
            requests: 0,
            totalTokens: 0,
            costUsd: 0,
            lastUsedAt: cell.lastUsedAt
          };
          roleAggMap.set(cell.scopeId, roleAgg);
        }
        for (const sid of cell.sessionIds) roleAgg.sessions.add(sid);
        roleAgg.requests += cell.requests;
        roleAgg.totalTokens += cell.totalTokens;
        roleAgg.costUsd += cell.costUsd;
        if (cell.lastUsedAt > roleAgg.lastUsedAt) {
          roleAgg.lastUsedAt = cell.lastUsedAt;
        }
      }
    }

    const series: RuntimeAnalyticsSeriesBucket[] = win.dates.map((date) => {
      const bucket = dayBucketsMap.get(date)!;
      const slices: RuntimeAnalyticsSeriesModelSlice[] = [...bucket.byModel.values()]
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
        byModel: slices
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
        priced: m.pricedRequests > 0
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
        costUsd: roundUsd(p.costUsd)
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
        costUsd: roundUsd(k.costUsd)
      }))
      .sort(
        (left, right) =>
          right.totalTokens - left.totalTokens ||
          right.costUsd - left.costUsd ||
          left.kind.localeCompare(right.kind)
      );

    // 4. byRole projection via Catalog public API (skipped when scope === 'local')
    const byRole: RuntimeAnalyticsRoleRow[] = [];
    if (params.scope !== 'local' && this.#options.catalog?.availability === 'available') {
      try {
        const [installations, roles, runtimeConfigs] = await Promise.all([
          this.#options.runtime.installations.list(),
          this.#options.catalog.service.listRoles({ includeArchived: true }),
          this.#options.catalog.service.listRuntimeConfigs({ includeArchived: true })
        ]);
        const installById = new Map(installations.map((inst) => [inst.runtimeId, inst] as const));
        const configById = new Map(
          runtimeConfigs.map((cfg) => [cfg.runtimeConfigId, cfg] as const)
        );

        const activeCountByRole = new Map<string, number>();
        for (const [key, active] of Object.entries(snapshot.activeByScope)) {
          const [roleId, activeKind] = key.split('\0');
          if (!roleId) continue;
          if (params.kind !== 'all' && activeKind !== params.kind) continue;
          activeCountByRole.set(roleId, (activeCountByRole.get(roleId) ?? 0) + active.count);
        }

        for (const role of roles) {
          const config =
            role.runtimeConfigId === undefined ? undefined : configById.get(role.runtimeConfigId);
          const boundInst =
            config?.runtimeId === undefined ? undefined : installById.get(config.runtimeId);
          const kindMatches =
            boundInst !== undefined && (params.kind === 'all' || boundInst.kind === params.kind);
          const boundToRuntime =
            !role.archived && config !== undefined && !config.archived && kindMatches;
          const agg = roleAggMap.get(role.roleId);
          if (agg === undefined && !(boundToRuntime && params.providerFilter === null)) {
            continue;
          }
          const authSource: RuntimeAuthSource | undefined =
            config?.authSource ??
            (config !== undefined && config.credentialIds.length > 0
              ? 'workbench_credential'
              : undefined);
          const model: ModelSelection | undefined = role.model ?? config?.model;
          const roleTokens = agg?.totalTokens ?? 0;
          const tokenShare = totalTokens > 0 ? roleTokens / totalTokens : null;

          byRole.push({
            roleId: role.roleId,
            name: role.name,
            boundToRuntime,
            ...(boundInst === undefined
              ? {}
              : {
                  runtimeKind: boundInst.kind,
                  runtimeId: boundInst.runtimeId,
                  runtimeVersion: boundInst.version
                }),
            ...(authSource === undefined ? {} : { authSource }),
            ...(model === undefined ? {} : { model }),
            sessions: agg?.sessions.size ?? 0,
            requests: agg?.requests ?? 0,
            activeExecutions: activeCountByRole.get(role.roleId) ?? 0,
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
      } catch {
        // Degrade cleanly if catalog unavailable during teardown.
      }
    }

    const cacheHitRate = inputTokens > 0 ? Math.min(1, cacheReadTokens / inputTokens) : null;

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
      totals: {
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
      },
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

    if (refresh || this.#snapshot === null) {
      await this.#runSingleflightRefresh(false);
      const snapshot = this.#snapshot;
      if (snapshot === null) {
        const nowIso = this.#now().toISOString();
        const empty: PersistedAnalyticsSnapshot = {
          version: CACHE_SCHEMA_VERSION,
          computedAt: nowIso,
          windowEndDate: nowIso.slice(0, 10),
          horizonDays: HORIZON_DAYS,
          fingerprint: { sideraDb: 'empty', nativeFs: 'empty' },
          cells: [],
          activeByScope: {}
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

    // SWR fast path (<15ms): project in-memory/disk snapshot immediately, trigger async background revalidation.
    const snapshot = this.#snapshot;
    const todayDate = formatUtcDateKey(this.#now().getTime());
    const dbDirty = this.#computeSideraDbFingerprint() !== snapshot.fingerprint.sideraDb;
    const dateDirty = snapshot.windowEndDate !== todayDate;
    const stale = dbDirty || dateDirty || !this.#verifiedSinceStartup;

    this.#scheduleBackgroundRevalidate();
    const refreshing =
      this.#inFlightRefresh !== undefined ||
      stale;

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
    const todayDate = formatUtcDateKey(this.#now().getTime());
    const horizon = resolveUtcDayWindow(HORIZON_DAYS, this.#now());
    const sideraDb = this.#computeSideraDbFingerprint();
    const nativeFs = await computeNativeSourcesFingerprint(this.#options, horizon.windowStartMs);
    if (this.#closing) return;
    if (
      this.#snapshot.windowEndDate !== todayDate ||
      this.#snapshot.fingerprint.sideraDb !== sideraDb ||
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
