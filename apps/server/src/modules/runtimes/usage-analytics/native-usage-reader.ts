import fsSync, { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import workerThreads, { type Worker } from 'node:worker_threads';

export function defaultNativeDataDirectory(
  env: NodeJS.ProcessEnv = process.env,
  _platform: NodeJS.Platform = process.platform,
  home: string = os.homedir()
): string {
  const xdg = env.XDG_DATA_HOME?.trim();
  if (xdg !== undefined && xdg !== '' && path.isAbsolute(xdg)) {
    return xdg;
  }
  return path.join(home, '.local', 'share');
}

export function defaultCodexHome(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir()
): string {
  const configured = env.CODEX_HOME?.trim();
  if (configured !== undefined && configured !== '' && path.isAbsolute(configured)) {
    return configured;
  }
  return path.join(home, '.codex');
}

export function defaultClaudeConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir()
): string {
  const configured = env.CLAUDE_CONFIG_DIR?.trim();
  if (configured !== undefined && configured !== '' && path.isAbsolute(configured)) {
    return configured;
  }
  return path.join(home, '.claude');
}
import {
  MAX_JSONL_LINE_CHARS,
  MAX_SQLITE_WAL_SNAPSHOT_BYTES,
  MAX_TOTAL_SCAN_BYTES,
  OPENCODE_SQLITE_WORKER_MARKER,
  extractOpenCodeModelFromData,
  normalizeOpenCodeTokens,
  openOpenCodeSqliteReadOnly,
  probeOpenCodeSqliteFingerprint,
  scanOpenCodeSqliteCandidates,
  selectOpenCodeSqliteRecordsForWindow,
  verifyNoSymlinkPathChain,
  type NativeHistoricalUsageRecord,
  type OpenCodeSqliteCandidateRecord,
  type OpenCodeSqliteFingerprint,
  type OpenCodeSqliteLayer,
  type OpenCodeSqliteScanResult,
  type SqliteSnapshotReadBytes,
  type SqliteSnapshotReadPhase
} from './native-usage-sqlite-worker.js';

export {
  openOpenCodeSqliteReadOnly,
  selectOpenCodeSqliteRecordsForWindow,
  type NativeHistoricalUsageRecord,
  type OpenCodeSqliteCandidateRecord,
  type OpenCodeSqliteFingerprint,
  type OpenCodeSqliteLayer,
  type OpenCodeSqliteScanResult,
  type SqliteSnapshotReadBytes,
  type SqliteSnapshotReadPhase
};

export const NATIVE_HISTORICAL_USAGE_KINDS = [
  'opencode',
  'codex',
  'claude',
  'pi',
  'antigravity'
] as const;

export type NativeHistoricalUsageKind = (typeof NATIVE_HISTORICAL_USAGE_KINDS)[number];

export const DEFAULT_NATIVE_USAGE_CACHE_WINDOW_DAYS = 90;

export interface NativeHistoricalUsageReadResult {
  readonly supported: boolean;
  readonly records: readonly NativeHistoricalUsageRecord[];
}

export interface ReadNativeHistoricalUsageOptions {
  readonly kind: string;
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly knownWorkbenchSessionIds: ReadonlySet<string>;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly nativeDataDirectory?: string;
  readonly codexHomeDirectory?: string;
  readonly codexEnvironment?: Readonly<Record<string, string>>;
  readonly claudeConfigDirectory?: string;
  readonly claudeEnvironment?: Readonly<Record<string, string>>;
  readonly piAgentDirectory?: string;
  readonly piEnvironment?: Readonly<Record<string, string>>;
  readonly runtimeEnvironmentOverrides?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Optional per-instance bounded file-fingerprint cache (never shared globally). */
  readonly cache?: NativeHistoricalUsageCache;
  /** Optional wider lower bound (<= windowStartMs) used when populating `cache` for superset windows. */
  readonly cacheHorizonStartMs?: number;
}

export interface NativeHistoricalUsageCacheStats {
  readonly fileHits: number;
  readonly fileMisses: number;
  readonly sqliteHits: number;
  readonly sqliteMisses: number;
  readonly sqliteWorkerSpawns: number;
  readonly sqliteCoalesced: number;
  readonly sqliteScansStarted: number;
  readonly sqliteScansCompleted: number;
  readonly lastSqliteScanStartedNs?: bigint;
  readonly lastSqliteScanFinishedNs?: bigint;
  readonly cachedFiles: number;
  readonly cachedRecords: number;
  readonly cachedOpenCodeDbs: number;
}

export interface FileUsageFingerprint {
  readonly mtimeMs: number;
  readonly size: number;
  readonly ino: number;
}

export interface CachedFileUsageEntry extends FileUsageFingerprint {
  readonly filePath: string;
  readonly records: readonly NativeHistoricalUsageRecord[];
  /** Optional per-record dedup keys aligned 1:1 with `records` (e.g. Antigravity cross-dir dedup). */
  readonly dedupKeys?: readonly string[];
  lastAccessSeq: number;
}

export interface CachedOpenCodeSqliteEntry {
  readonly fingerprint: OpenCodeSqliteFingerprint;
  readonly horizonStartMs: number;
  readonly maxSnapshotBytes: number;
  readonly candidates: readonly OpenCodeSqliteCandidateRecord[];
  scanSeq: number;
  lastAccessSeq: number;
}

const MAX_SCAN_DEPTH = 8;
const MAX_VISITED_DIR_ENTRIES = 5_000;
const MAX_FILES_PER_KIND = 500;
const MAX_CACHED_FILES_PER_KIND = MAX_FILES_PER_KIND;
const MAX_CACHED_RECORDS_PER_KIND = 100_000;
const MAX_CACHED_RECORDS_TOTAL = 250_000;
const MAX_CACHED_OPENCODE_DBS = 8;
const MAX_SINGLE_FILE_BYTES = 64 * 1024 * 1024;

function openCodeSqliteFingerprintsEqual(
  left: OpenCodeSqliteFingerprint,
  right: OpenCodeSqliteFingerprint
): boolean {
  return (
    left.dbPath === right.dbPath &&
    left.mode === right.mode &&
    left.dbMtimeMs === right.dbMtimeMs &&
    left.dbSize === right.dbSize &&
    left.dbIno === right.dbIno &&
    left.walPresent === right.walPresent &&
    left.walMtimeMs === right.walMtimeMs &&
    left.walSize === right.walSize &&
    left.walIno === right.walIno
  );
}

function openCodeScanSingleflightKey(
  fingerprint: OpenCodeSqliteFingerprint,
  horizonStartMs: number,
  maxSnapshotBytes: number
): string {
  return JSON.stringify([
    fingerprint.dbPath,
    fingerprint.mode,
    fingerprint.dbMtimeMs,
    fingerprint.dbSize,
    fingerprint.dbIno,
    fingerprint.walPresent,
    fingerprint.walMtimeMs,
    fingerprint.walSize,
    fingerprint.walIno,
    horizonStartMs,
    maxSnapshotBytes
  ]);
}

/**
 * Instance-scoped bounded file-fingerprint incremental cache for native CLI historical usage.
 *
 * Inspired by CC Switch (`session_log_sync`) and Magpie (`heat-digests`), unchanged `.jsonl`/`.json`
 * files and `opencode.db`/`-wal` snapshots are reused with zero file content reads when their
 * `(mtimeMs, size, ino)` fingerprints match and the requested window stays within the cached
 * horizon. Also tracks in-flight OpenCode SQLite worker threads with singleflight coalescing and
 * terminates them cleanly on `close()`. Never caches `knownWorkbenchSessionIds` filtering,
 * window-specific layer fallbacks, transient I/O read failures, or symlink checks.
 */
export class NativeHistoricalUsageCache {
  readonly #filesByKind = new Map<string, Map<string, CachedFileUsageEntry>>();
  readonly #recordCountByKind = new Map<string, number>();
  readonly #openCodeSqliteByPath = new Map<string, CachedOpenCodeSqliteEntry>();
  readonly #activeWorkers = new Set<Worker>();
  readonly #inFlightOpenCodeScans = new Map<string, Promise<OpenCodeSqliteScanResult>>();
  #totalCachedRecords = 0;
  #accessSeq = 0;
  #sqliteScanSeq = 0;
  #fileHits = 0;
  #fileMisses = 0;
  #sqliteHits = 0;
  #sqliteMisses = 0;
  #sqliteWorkerSpawns = 0;
  #sqliteCoalesced = 0;
  #sqliteScansStarted = 0;
  #sqliteScansCompleted = 0;
  #lastSqliteScanStartedNs: bigint | undefined;
  #lastSqliteScanFinishedNs: bigint | undefined;
  #closed = false;

  get isClosed(): boolean {
    return this.#closed;
  }

  getFile(
    kind: string,
    filePath: string,
    fingerprint: FileUsageFingerprint
  ): CachedFileUsageEntry | undefined {
    if (this.#closed) return undefined;
    const key = path.resolve(filePath);
    const entry = this.#filesByKind.get(kind)?.get(key);
    if (
      entry !== undefined &&
      entry.mtimeMs === fingerprint.mtimeMs &&
      entry.size === fingerprint.size &&
      entry.ino === fingerprint.ino
    ) {
      this.#accessSeq += 1;
      entry.lastAccessSeq = this.#accessSeq;
      this.#fileHits += 1;
      return entry;
    }
    this.#fileMisses += 1;
    return undefined;
  }

  setFile(kind: string, entry: Omit<CachedFileUsageEntry, 'lastAccessSeq'>): void {
    if (this.#closed) return;
    const key = path.resolve(entry.filePath);
    this.deleteFile(kind, key);

    if (entry.records.length > MAX_CACHED_RECORDS_PER_KIND) {
      return;
    }

    let kindMap = this.#filesByKind.get(kind);
    if (kindMap === undefined) {
      kindMap = new Map();
      this.#filesByKind.set(kind, kindMap);
    }

    this.#accessSeq += 1;
    const stored: CachedFileUsageEntry = {
      ...entry,
      filePath: key,
      lastAccessSeq: this.#accessSeq
    };
    kindMap.set(key, stored);
    const nextKindCount = (this.#recordCountByKind.get(kind) ?? 0) + stored.records.length;
    this.#recordCountByKind.set(kind, nextKindCount);
    this.#totalCachedRecords += stored.records.length;

    this.#evictKindIfNeeded(kind);
    this.#evictGlobalIfNeeded();
  }

  deleteFile(kind: string, filePath: string): void {
    const key = path.resolve(filePath);
    const kindMap = this.#filesByKind.get(kind);
    if (kindMap === undefined) return;
    const existing = kindMap.get(key);
    if (existing === undefined) return;
    kindMap.delete(key);
    const nextKindCount = Math.max(
      0,
      (this.#recordCountByKind.get(kind) ?? 0) - existing.records.length
    );
    if (kindMap.size === 0) {
      this.#filesByKind.delete(kind);
      this.#recordCountByKind.delete(kind);
    } else {
      this.#recordCountByKind.set(kind, nextKindCount);
    }
    this.#totalCachedRecords = Math.max(0, this.#totalCachedRecords - existing.records.length);
  }

  pruneKindFiles(kind: string, rootDirs: readonly string[], validPaths: ReadonlySet<string>): void {
    const kindMap = this.#filesByKind.get(kind);
    if (kindMap === undefined || kindMap.size === 0) return;
    const prefixes = rootDirs.map((dir) => {
      const resolved = path.resolve(dir);
      return resolved.endsWith(path.sep) ? resolved : `${resolved}${path.sep}`;
    });
    for (const filePath of [...kindMap.keys()]) {
      const underRoots =
        prefixes.length === 0 || prefixes.some((prefix) => filePath.startsWith(prefix));
      if (underRoots && !validPaths.has(filePath)) {
        this.deleteFile(kind, filePath);
      }
    }
  }

  getOpenCodeSqlite(
    dbPath: string,
    fingerprint: OpenCodeSqliteFingerprint,
    requiredWindowStartMs: number,
    maxSnapshotBytes: number
  ): CachedOpenCodeSqliteEntry | undefined {
    if (this.#closed) return undefined;
    const key = path.resolve(dbPath);
    const entry = this.#openCodeSqliteByPath.get(key);
    if (
      entry !== undefined &&
      entry.maxSnapshotBytes === maxSnapshotBytes &&
      requiredWindowStartMs >= entry.horizonStartMs &&
      openCodeSqliteFingerprintsEqual(entry.fingerprint, fingerprint)
    ) {
      this.#accessSeq += 1;
      entry.lastAccessSeq = this.#accessSeq;
      this.#sqliteHits += 1;
      return entry;
    }
    this.#sqliteMisses += 1;
    return undefined;
  }

  setOpenCodeSqlite(
    entry: Omit<CachedOpenCodeSqliteEntry, 'lastAccessSeq' | 'scanSeq'> & {
      readonly scanSeq?: number;
    }
  ): void {
    if (this.#closed) return;
    const key = path.resolve(entry.fingerprint.dbPath);
    this.deleteOpenCodeSqlite(key);

    if (entry.candidates.length > MAX_CACHED_RECORDS_PER_KIND) {
      return;
    }

    this.#accessSeq += 1;
    const scanSeq = entry.scanSeq ?? ++this.#sqliteScanSeq;
    this.#openCodeSqliteByPath.set(key, {
      ...entry,
      scanSeq,
      lastAccessSeq: this.#accessSeq
    });
    this.#totalCachedRecords += entry.candidates.length;

    while (this.#openCodeSqliteByPath.size > MAX_CACHED_OPENCODE_DBS) {
      this.#evictOldestOpenCodeSqlite();
    }
    this.#evictGlobalIfNeeded();
  }

  deleteOpenCodeSqlite(dbPath: string): void {
    const key = path.resolve(dbPath);
    const existing = this.#openCodeSqliteByPath.get(key);
    if (existing === undefined) return;
    this.#openCodeSqliteByPath.delete(key);
    this.#totalCachedRecords = Math.max(0, this.#totalCachedRecords - existing.candidates.length);
  }

  /**
   * Singleflight-deduplicates concurrent cold scans for the exact same
   * `(fingerprint, horizonStartMs, maxSnapshotBytes)` while tracking active workers
   * for immediate `terminate()` on `close()`.
   *
   * Assigns a monotonic `scanSeq` per scan so out-of-order async completions never:
   * - overwrite a wider same-fingerprint cached horizon with a narrower scan;
   * - overwrite a newer-fingerprint cached entry with a late older-fingerprint scan;
   * - delete a newer-fingerprint or still-valid same-fingerprint cached entry on a late failure.
   */
  runOpenCodeSqliteScan(
    fingerprint: OpenCodeSqliteFingerprint,
    horizonStartMs: number,
    maxSnapshotBytes: number,
    runner: (
      registerWorker: (worker: Worker) => boolean,
      unregisterWorker: (worker: Worker) => void,
      onScanStarted: (scanStartedNs?: bigint) => void,
      onScanCompleted: (scanStartedNs?: bigint, scanFinishedNs?: bigint) => void
    ) => Promise<OpenCodeSqliteScanResult>
  ): Promise<OpenCodeSqliteScanResult> {
    if (this.#closed) {
      return Promise.resolve({ ok: false, candidates: [] });
    }
    const key = openCodeScanSingleflightKey(fingerprint, horizonStartMs, maxSnapshotBytes);
    const existing = this.#inFlightOpenCodeScans.get(key);
    if (existing !== undefined) {
      this.#sqliteCoalesced += 1;
      return existing;
    }

    const scanSeq = ++this.#sqliteScanSeq;
    const dbKey = path.resolve(fingerprint.dbPath);

    const registerWorker = (worker: Worker): boolean => {
      if (this.#closed) {
        void worker.terminate().catch(() => undefined);
        return false;
      }
      this.#sqliteWorkerSpawns += 1;
      this.#activeWorkers.add(worker);
      return true;
    };
    const unregisterWorker = (worker: Worker): void => {
      this.#activeWorkers.delete(worker);
    };
    let startedCounted = false;
    let completedCounted = false;
    const onScanStarted = (scanStartedNs?: bigint): void => {
      if (this.#closed || startedCounted) return;
      startedCounted = true;
      this.#sqliteScansStarted += 1;
      if (typeof scanStartedNs === 'bigint') {
        this.#lastSqliteScanStartedNs = scanStartedNs;
      }
    };
    const onScanCompleted = (scanStartedNs?: bigint, scanFinishedNs?: bigint): void => {
      if (this.#closed || !startedCounted || completedCounted) return;
      completedCounted = true;
      this.#sqliteScansCompleted += 1;
      if (typeof scanStartedNs === 'bigint') {
        this.#lastSqliteScanStartedNs = scanStartedNs;
      }
      if (typeof scanFinishedNs === 'bigint') {
        this.#lastSqliteScanFinishedNs = scanFinishedNs;
      }
    };

    const run = runner(registerWorker, unregisterWorker, onScanStarted, onScanCompleted)
      .then((result) => {
        if (this.#closed) {
          return { ok: false, candidates: [] } satisfies OpenCodeSqliteScanResult;
        }
        const current = this.#openCodeSqliteByPath.get(dbKey);
        const sameCurrent =
          current !== undefined &&
          current.maxSnapshotBytes === maxSnapshotBytes &&
          openCodeSqliteFingerprintsEqual(current.fingerprint, fingerprint);

        if (result.ok) {
          if (current === undefined) {
            this.setOpenCodeSqlite({
              fingerprint,
              horizonStartMs,
              maxSnapshotBytes,
              candidates: result.candidates,
              scanSeq
            });
          } else if (sameCurrent) {
            if (current.horizonStartMs <= horizonStartMs) {
              this.#accessSeq += 1;
              current.lastAccessSeq = this.#accessSeq;
              current.scanSeq = Math.max(current.scanSeq, scanSeq);
            } else if (result.candidates.length <= MAX_CACHED_RECORDS_PER_KIND) {
              this.setOpenCodeSqlite({
                fingerprint,
                horizonStartMs,
                maxSnapshotBytes,
                candidates: result.candidates,
                scanSeq: Math.max(current.scanSeq, scanSeq)
              });
            }
          } else if (scanSeq >= current.scanSeq) {
            this.setOpenCodeSqlite({
              fingerprint,
              horizonStartMs,
              maxSnapshotBytes,
              candidates: result.candidates,
              scanSeq
            });
          }
        } else if (current !== undefined && current.scanSeq < scanSeq && !sameCurrent) {
          this.deleteOpenCodeSqlite(dbKey);
        }
        return result;
      })
      .finally(() => {
        if (this.#inFlightOpenCodeScans.get(key) === run) {
          this.#inFlightOpenCodeScans.delete(key);
        }
      });

    this.#inFlightOpenCodeScans.set(key, run);
    return run;
  }

  clear(): void {
    this.#filesByKind.clear();
    this.#recordCountByKind.clear();
    this.#openCodeSqliteByPath.clear();
    this.#totalCachedRecords = 0;
    this.#accessSeq = 0;
    this.#fileHits = 0;
    this.#fileMisses = 0;
    this.#sqliteHits = 0;
    this.#sqliteMisses = 0;
    this.#sqliteWorkerSpawns = 0;
    this.#sqliteCoalesced = 0;
    this.#sqliteScansStarted = 0;
    this.#sqliteScansCompleted = 0;
    this.#lastSqliteScanStartedNs = undefined;
    this.#lastSqliteScanFinishedNs = undefined;
  }

  close(): void {
    this.#closed = true;
    for (const worker of this.#activeWorkers) {
      void worker.terminate().catch(() => undefined);
    }
    this.#activeWorkers.clear();
    this.#inFlightOpenCodeScans.clear();
    this.clear();
  }

  getStats(): NativeHistoricalUsageCacheStats {
    let cachedFiles = 0;
    for (const kindMap of this.#filesByKind.values()) {
      cachedFiles += kindMap.size;
    }
    return {
      fileHits: this.#fileHits,
      fileMisses: this.#fileMisses,
      sqliteHits: this.#sqliteHits,
      sqliteMisses: this.#sqliteMisses,
      sqliteWorkerSpawns: this.#sqliteWorkerSpawns,
      sqliteCoalesced: this.#sqliteCoalesced,
      sqliteScansStarted: this.#sqliteScansStarted,
      sqliteScansCompleted: this.#sqliteScansCompleted,
      ...(this.#lastSqliteScanStartedNs === undefined
        ? {}
        : { lastSqliteScanStartedNs: this.#lastSqliteScanStartedNs }),
      ...(this.#lastSqliteScanFinishedNs === undefined
        ? {}
        : { lastSqliteScanFinishedNs: this.#lastSqliteScanFinishedNs }),
      cachedFiles,
      cachedRecords: this.#totalCachedRecords,
      cachedOpenCodeDbs: this.#openCodeSqliteByPath.size
    };
  }

  #evictKindIfNeeded(kind: string): void {
    const kindMap = this.#filesByKind.get(kind);
    if (kindMap === undefined) return;
    while (
      kindMap.size > MAX_CACHED_FILES_PER_KIND ||
      (this.#recordCountByKind.get(kind) ?? 0) > MAX_CACHED_RECORDS_PER_KIND
    ) {
      let oldestKey: string | undefined;
      let oldestSeq = Number.POSITIVE_INFINITY;
      for (const [key, item] of kindMap) {
        if (item.lastAccessSeq < oldestSeq) {
          oldestSeq = item.lastAccessSeq;
          oldestKey = key;
        }
      }
      if (oldestKey === undefined) break;
      this.deleteFile(kind, oldestKey);
      if (!this.#filesByKind.has(kind)) break;
    }
  }

  #evictOldestOpenCodeSqlite(): boolean {
    let oldestKey: string | undefined;
    let oldestSeq = Number.POSITIVE_INFINITY;
    for (const [key, item] of this.#openCodeSqliteByPath) {
      if (item.lastAccessSeq < oldestSeq) {
        oldestSeq = item.lastAccessSeq;
        oldestKey = key;
      }
    }
    if (oldestKey === undefined) return false;
    this.deleteOpenCodeSqlite(oldestKey);
    return true;
  }

  #evictGlobalIfNeeded(): void {
    while (this.#totalCachedRecords > MAX_CACHED_RECORDS_TOTAL) {
      let oldestKind: string | undefined;
      let oldestFileKey: string | undefined;
      let oldestSeq = Number.POSITIVE_INFINITY;
      for (const [kind, kindMap] of this.#filesByKind) {
        for (const [key, item] of kindMap) {
          if (item.lastAccessSeq < oldestSeq) {
            oldestSeq = item.lastAccessSeq;
            oldestKind = kind;
            oldestFileKey = key;
          }
        }
      }
      let oldestDbKey: string | undefined;
      for (const [key, item] of this.#openCodeSqliteByPath) {
        if (item.lastAccessSeq < oldestSeq) {
          oldestSeq = item.lastAccessSeq;
          oldestKind = undefined;
          oldestFileKey = undefined;
          oldestDbKey = key;
        }
      }
      if (oldestKind !== undefined && oldestFileKey !== undefined) {
        this.deleteFile(oldestKind, oldestFileKey);
      } else if (oldestDbKey !== undefined) {
        this.deleteOpenCodeSqlite(oldestDbKey);
      } else {
        break;
      }
    }
  }
}

interface ModelIdentity {
  readonly providerId: string;
  readonly modelId: string;
  readonly variant?: string;
}

interface CandidateFile {
  readonly filePath: string;
  readonly mtimeMs: number;
  readonly size: number;
  readonly ino: number;
  readonly sessionIdHint?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function nonNegativeNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function normalizeTimestampMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return undefined;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric) && numeric > 0) {
        return numeric < 1e11 ? Math.round(numeric * 1000) : Math.round(numeric);
      }
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function parseModelIdentity(
  rawProvider: unknown,
  rawModel: unknown,
  rawVariant: unknown,
  defaultProvider: string
): ModelIdentity {
  const variant = nonEmptyString(rawVariant);
  let providerId = nonEmptyString(rawProvider);
  let modelId = nonEmptyString(rawModel);

  if (modelId !== undefined && providerId === undefined) {
    const slash = modelId.indexOf('/');
    if (slash > 0 && slash < modelId.length - 1) {
      providerId = modelId.slice(0, slash);
      modelId = modelId.slice(slash + 1);
    }
  }

  return {
    providerId: providerId ?? defaultProvider,
    modelId: modelId ?? 'unknown',
    ...(variant === undefined ? {} : { variant })
  };
}

function compareCandidateFilesDesc(left: CandidateFile, right: CandidateFile): number {
  return right.mtimeMs - left.mtimeMs || left.filePath.localeCompare(right.filePath);
}

async function collectRecentFiles(
  rootDir: string,
  extension: string,
  windowStartMs: number
): Promise<readonly CandidateFile[]> {
  if (!verifyNoSymlinkPathChain(rootDir, 'directory').ok) {
    return [];
  }

  // Bounded top-N collection: never stores more than MAX_FILES_PER_KIND entries in memory.
  const topFiles: CandidateFile[] = [];
  let worstIndex = -1;
  let visitedEntries = 0;

  const findWorstIndex = (): number => {
    let idx = 0;
    for (let i = 1; i < topFiles.length; i += 1) {
      if (compareCandidateFilesDesc(topFiles[i]!, topFiles[idx]!) > 0) {
        idx = i;
      }
    }
    return idx;
  };

  const considerFile = (candidate: CandidateFile): void => {
    if (topFiles.length < MAX_FILES_PER_KIND) {
      topFiles.push(candidate);
      if (topFiles.length === MAX_FILES_PER_KIND) {
        worstIndex = findWorstIndex();
      }
      return;
    }
    if (compareCandidateFilesDesc(candidate, topFiles[worstIndex]!) < 0) {
      topFiles[worstIndex] = candidate;
      worstIndex = findWorstIndex();
    }
  };

  const queue: Array<{ readonly dir: string; readonly depth: number }> = [
    { dir: rootDir, depth: 0 }
  ];
  let queueIdx = 0;

  const processDir = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_SCAN_DEPTH || visitedEntries >= MAX_VISITED_DIR_ENTRIES) return;
    let dirStat;
    try {
      dirStat = await fs.lstat(dir);
    } catch {
      return;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;

    let dirHandle;
    try {
      dirHandle = await fs.opendir(dir, { bufferSize: 64 });
    } catch {
      return;
    }

    const filePaths: string[] = [];
    try {
      while (visitedEntries < MAX_VISITED_DIR_ENTRIES) {
        const entry = await dirHandle.read();
        if (entry === null) break;
        if (visitedEntries >= MAX_VISITED_DIR_ENTRIES) break;
        visitedEntries += 1;
        if (entry.isSymbolicLink()) continue;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (depth < MAX_SCAN_DEPTH && queue.length < MAX_VISITED_DIR_ENTRIES) {
            queue.push({ dir: fullPath, depth: depth + 1 });
          }
        } else if (entry.isFile() && entry.name.endsWith(extension)) {
          filePaths.push(fullPath);
        }
      }
    } catch {
      // Ignore unreadable or vanished directory mid-scan.
    } finally {
      await dirHandle.close().catch(() => undefined);
    }

    if (filePaths.length > 0) {
      await Promise.all(
        filePaths.map(async (fullPath) => {
          try {
            const stat = await fs.lstat(fullPath);
            if (stat.isSymbolicLink() || !stat.isFile()) return;
            if (stat.size <= 0 || stat.size > MAX_SINGLE_FILE_BYTES) return;
            if (stat.mtimeMs < windowStartMs) return;
            considerFile({
              filePath: fullPath,
              mtimeMs: stat.mtimeMs,
              size: stat.size,
              ino: stat.ino
            });
          } catch {
            // Ignore disappeared or unreadable files.
          }
        })
      );
    }
  };

  // Bounded directory traversal concurrency (<= 8 open directory handles, avoids EMFILE).
  const MAX_DIR_WALK_CONCURRENCY = 8;
  let active = 0;
  await new Promise<void>((resolve) => {
    const pump = (): void => {
      while (
        active < MAX_DIR_WALK_CONCURRENCY &&
        queueIdx < queue.length &&
        visitedEntries < MAX_VISITED_DIR_ENTRIES
      ) {
        const next = queue[queueIdx]!;
        queueIdx += 1;
        active += 1;
        void processDir(next.dir, next.depth).finally(() => {
          active -= 1;
          pump();
        });
      }
      if (active === 0) {
        resolve();
      }
    };
    pump();
  });
  topFiles.sort(compareCandidateFilesDesc);

  const bounded: CandidateFile[] = [];
  let totalBytes = 0;
  for (const item of topFiles) {
    if (totalBytes + item.size > MAX_TOTAL_SCAN_BYTES) continue;
    bounded.push(item);
    totalBytes += item.size;
  }
  return bounded;
}

/**
 * Streams a JSONL file line-by-line and returns `true` only if reading completed
 * without stream/I/O errors. Transient read errors (such as `EACCES` or `EIO`)
 * return `false` so callers degrade gracefully without polluting the cache.
 */
async function forEachJsonlLine(
  filePath: string,
  onLine: (line: string, lineIndex: number) => boolean | void
): Promise<boolean> {
  let stream: fsSync.ReadStream;
  try {
    stream = fsSync.createReadStream(filePath, { encoding: 'utf8' });
  } catch {
    return false;
  }
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let lineIndex = 0;
  let ioError = false;
  stream.on('error', () => {
    ioError = true;
    rl.close();
  });
  try {
    for await (const line of rl) {
      const idx = lineIndex;
      lineIndex += 1;
      if (line.length === 0 || line.length > MAX_JSONL_LINE_CHARS) continue;
      const shouldContinue = onLine(line, idx);
      if (shouldContinue === false) {
        rl.close();
        stream.destroy();
        break;
      }
    }
  } catch {
    ioError = true;
  } finally {
    rl.close();
    stream.destroy();
  }
  return !ioError;
}

function resolveHomeDir(options: ReadNativeHistoricalUsageOptions): string {
  if (options.homeDir !== undefined && options.homeDir.trim() !== '') {
    return options.homeDir;
  }
  const envHome = options.env?.HOME?.trim();
  if (envHome !== undefined && envHome !== '' && path.isAbsolute(envHome)) {
    return envHome;
  }
  return os.homedir();
}

function resolveEffectiveScanStartMs(options: ReadNativeHistoricalUsageOptions): number {
  if (options.cache !== undefined && options.cacheHorizonStartMs !== undefined) {
    return Math.min(options.windowStartMs, options.cacheHorizonStartMs);
  }
  return options.windowStartMs;
}

function resolveOpenCodePaths(options: ReadNativeHistoricalUsageOptions): {
  readonly opencodeDir: string;
  readonly dbPath: string;
  readonly legacyMessageDir: string;
} {
  const home = resolveHomeDir(options);
  const env = options.env ?? {};
  const overrideXdg = options.runtimeEnvironmentOverrides?.opencode?.XDG_DATA_HOME?.trim();
  const dataRoot =
    options.nativeDataDirectory ??
    (overrideXdg !== undefined && overrideXdg !== '' && path.isAbsolute(overrideXdg)
      ? overrideXdg
      : defaultNativeDataDirectory(env, process.platform, home));
  const opencodeDir = path.join(dataRoot, 'opencode');
  const rawDbOverride =
    options.runtimeEnvironmentOverrides?.opencode?.OPENCODE_DB?.trim() ??
    env.OPENCODE_DB?.trim();
  const dbPath =
    rawDbOverride !== undefined && rawDbOverride !== '' && path.isAbsolute(rawDbOverride)
      ? path.resolve(rawDbOverride)
      : path.join(opencodeDir, 'opencode.db');
  return {
    opencodeDir,
    dbPath,
    legacyMessageDir: path.join(opencodeDir, 'storage', 'message')
  };
}

function resolveSqliteWorkerUrl(): URL {
  const filename = import.meta.url.endsWith('.ts')
    ? './native-usage-sqlite-worker.ts'
    : './native-usage-sqlite-worker.js';
  return new URL(filename, import.meta.url);
}

/**
 * Runs OpenCode SQLite scanning off the main event loop in a Node `worker_threads`
 * Worker (zero child processes, zero disk writes, zero third-party deps).
 * Falls back to main-thread scanning only when a custom JS `readBytes` test hook is injected.
 */
function runOpenCodeSqliteCandidateScan(
  dbPath: string,
  scanStartMs: number,
  readBytes: SqliteSnapshotReadBytes | undefined,
  maxSnapshotBytes: number,
  registerWorker?: (worker: Worker) => boolean,
  unregisterWorker?: (worker: Worker) => void,
  onScanStarted?: (scanStartedNs?: bigint) => void,
  onScanCompleted?: (scanStartedNs?: bigint, scanFinishedNs?: bigint) => void
): Promise<OpenCodeSqliteScanResult> {
  if (readBytes !== undefined) {
    const scanStartedNs = process.hrtime.bigint();
    onScanStarted?.(scanStartedNs);
    try {
      return Promise.resolve(
        scanOpenCodeSqliteCandidates(dbPath, scanStartMs, readBytes, maxSnapshotBytes)
      );
    } finally {
      onScanCompleted?.(scanStartedNs, process.hrtime.bigint());
    }
  }

  return new Promise<OpenCodeSqliteScanResult>((resolve) => {
    const runMainThreadFallback = (): void => {
      const scanStartedNs = process.hrtime.bigint();
      onScanStarted?.(scanStartedNs);
      try {
        resolve(scanOpenCodeSqliteCandidates(dbPath, scanStartMs, undefined, maxSnapshotBytes));
      } catch {
        resolve({ ok: false, candidates: [] });
      } finally {
        onScanCompleted?.(scanStartedNs, process.hrtime.bigint());
      }
    };
    let worker: Worker;
    try {
      worker = new workerThreads.Worker(resolveSqliteWorkerUrl(), {
        workerData: {
          marker: OPENCODE_SQLITE_WORKER_MARKER,
          dbPath,
          scanStartMs,
          maxSnapshotBytes
        }
      });
    } catch {
      runMainThreadFallback();
      return;
    }

    if (registerWorker !== undefined && !registerWorker(worker)) {
      resolve({ ok: false, candidates: [] });
      return;
    }

    let settled = false;
    let scanStarted = false;
    let workerScanStartedNs: bigint | undefined;
    const onMessage = (payload: unknown): void => {
      if (!isPlainRecord(payload) || payload.marker !== OPENCODE_SQLITE_WORKER_MARKER) {
        return;
      }
      if (payload.phase === 'started') {
        if (!scanStarted) {
          scanStarted = true;
          workerScanStartedNs =
            typeof payload.scanStartedNs === 'bigint' ? payload.scanStartedNs : undefined;
          onScanStarted?.(workerScanStartedNs);
        }
        return;
      }
      if (
        payload.phase === 'result' &&
        isPlainRecord(payload.result) &&
        typeof payload.result.ok === 'boolean' &&
        Array.isArray(payload.result.candidates)
      ) {
        const startedNs =
          typeof payload.scanStartedNs === 'bigint' ? payload.scanStartedNs : workerScanStartedNs;
        const finishedNs =
          typeof payload.scanFinishedNs === 'bigint' ? payload.scanFinishedNs : undefined;
        finish(payload.result as unknown as OpenCodeSqliteScanResult, startedNs, finishedNs);
        return;
      }
      finish({ ok: false, candidates: [] });
    };

    const finish = (
      result: OpenCodeSqliteScanResult,
      scanStartedNs?: bigint,
      scanFinishedNs?: bigint
    ): void => {
      if (settled) return;
      settled = true;
      if (scanStarted) {
        onScanCompleted?.(scanStartedNs ?? workerScanStartedNs, scanFinishedNs);
      }
      worker.off('message', onMessage);
      unregisterWorker?.(worker);
      void worker.terminate().catch(() => undefined);
      resolve(result);
    };

    worker.on('message', onMessage);
    worker.once('error', () => {
      if (settled) return;
      settled = true;
      worker.off('message', onMessage);
      unregisterWorker?.(worker);
      void worker.terminate().catch(() => undefined);
      runMainThreadFallback();
    });
    worker.once('exit', (code) => {
      if (settled) return;
      if (code === 0 && !scanStarted) {
        finish({ ok: false, candidates: [] });
        return;
      }
      settled = true;
      worker.off('message', onMessage);
      unregisterWorker?.(worker);
      runMainThreadFallback();
    });
  });
}

async function parseOpenCodeLegacyJsonFile(
  filePath: string,
  mtimeMs: number
): Promise<{
  readonly complete: boolean;
  readonly records: readonly NativeHistoricalUsageRecord[];
}> {
  let content: string;
  try {
    content = await fs.readFile(filePath, 'utf8');
  } catch {
    return { complete: false, records: [] };
  }
  try {
    if (content.length > MAX_JSONL_LINE_CHARS) return { complete: true, records: [] };
    const parsed: unknown = JSON.parse(content);
    if (!isPlainRecord(parsed) || parsed.role !== 'assistant' || !isPlainRecord(parsed.tokens)) {
      return { complete: true, records: [] };
    }
    const sessionId =
      nonEmptyString(parsed.sessionID ?? parsed.sessionId) ??
      path.basename(path.dirname(filePath));
    if (sessionId === '') return { complete: true, records: [] };
    const timeObj = isPlainRecord(parsed.time) ? parsed.time : undefined;
    const timestampMs = normalizeTimestampMs(timeObj?.completed ?? timeObj?.created ?? mtimeMs);
    if (timestampMs === undefined) return { complete: true, records: [] };
    const tokens = normalizeOpenCodeTokens(parsed.tokens);
    if (tokens === null) return { complete: true, records: [] };
    const model = extractOpenCodeModelFromData(parsed);
    return {
      complete: true,
      records: [
        {
          sessionId,
          timestampMs,
          providerId: model.providerId,
          modelId: model.modelId,
          ...(model.variant === undefined ? {} : { variant: model.variant }),
          ...tokens
        }
      ]
    };
  } catch {
    // Readable file containing malformed JSON is safe to cache as empty for this fingerprint.
    return { complete: true, records: [] };
  }
}

export async function readOpenCodeHistoricalUsage(
  options: ReadNativeHistoricalUsageOptions,
  readBytes?: SqliteSnapshotReadBytes,
  maxSnapshotBytes = MAX_SQLITE_WAL_SNAPSHOT_BYTES
): Promise<readonly NativeHistoricalUsageRecord[]> {
  const { dbPath, legacyMessageDir } = resolveOpenCodePaths(options);
  const records: NativeHistoricalUsageRecord[] = [];
  let windowSqliteSessionIds: ReadonlySet<string> = new Set();
  const effectiveScanStartMs = resolveEffectiveScanStartMs(options);

  let sqliteCandidates: readonly OpenCodeSqliteCandidateRecord[] | undefined;
  const dbCheck = verifyNoSymlinkPathChain(dbPath, 'file');
  if (!dbCheck.ok) {
    options.cache?.deleteOpenCodeSqlite(dbPath);
  } else {
    const probe = probeOpenCodeSqliteFingerprint(dbPath, dbCheck, maxSnapshotBytes);
    if (!probe.ok) {
      options.cache?.deleteOpenCodeSqlite(dbPath);
    } else if (options.cache !== undefined) {
      const cached = options.cache.getOpenCodeSqlite(
        dbPath,
        probe.fingerprint,
        options.windowStartMs,
        maxSnapshotBytes
      );
      if (cached !== undefined) {
        sqliteCandidates = cached.candidates;
      } else {
        const scanned = await options.cache.runOpenCodeSqliteScan(
          probe.fingerprint,
          effectiveScanStartMs,
          maxSnapshotBytes,
          (registerWorker, unregisterWorker, onScanStarted, onScanCompleted) =>
            runOpenCodeSqliteCandidateScan(
              dbPath,
              effectiveScanStartMs,
              readBytes,
              maxSnapshotBytes,
              registerWorker,
              unregisterWorker,
              onScanStarted,
              onScanCompleted
            )
        );
        if (scanned.ok) {
          sqliteCandidates = scanned.candidates;
        }
      }
    } else {
      const scanned = await runOpenCodeSqliteCandidateScan(
        dbPath,
        options.windowStartMs,
        readBytes,
        maxSnapshotBytes
      );
      if (scanned.ok) {
        sqliteCandidates = scanned.candidates;
      }
    }
  }

  // Unified window slicing & layer fallback projection shared by cache-hit, cache-miss, and uncached paths.
  if (sqliteCandidates !== undefined) {
    const projected = selectOpenCodeSqliteRecordsForWindow(
      sqliteCandidates,
      options.windowStartMs,
      options.windowEndMs,
      options.knownWorkbenchSessionIds
    );
    for (const rec of projected.records) {
      records.push(rec);
    }
    windowSqliteSessionIds = projected.windowSqliteSessionIds;
  }

  // Layer 5: Legacy JSON storage `<opencodeDir>/storage/message/`
  // Skips ONLY sessions present in SQLite for the requested window (never wider-horizon sessions).
  const legacyFiles = await collectRecentFiles(legacyMessageDir, '.json', effectiveScanStartMs);
  const validLegacyPaths = new Set<string>();
  const verifiedLegacyDirs = new Set<string>();
  for (const file of legacyFiles) {
    const check = verifyNoSymlinkPathChain(file.filePath, 'file', verifiedLegacyDirs);
    if (!check.ok) {
      options.cache?.deleteFile('opencode:legacy', file.filePath);
      continue;
    }
    validLegacyPaths.add(path.resolve(file.filePath));
    const cached = options.cache?.getFile('opencode:legacy', file.filePath, check);
    let fileRecords: readonly NativeHistoricalUsageRecord[];
    if (cached !== undefined) {
      fileRecords = cached.records;
    } else {
      const parsed = await parseOpenCodeLegacyJsonFile(file.filePath, check.mtimeMs);
      verifiedLegacyDirs.clear();
      fileRecords = parsed.records;
      if (parsed.complete) {
        options.cache?.setFile('opencode:legacy', {
          filePath: file.filePath,
          mtimeMs: check.mtimeMs,
          size: check.size,
          ino: check.ino,
          records: fileRecords
        });
      }
    }
    for (const rec of fileRecords) {
      if (
        options.knownWorkbenchSessionIds.has(rec.sessionId) ||
        windowSqliteSessionIds.has(rec.sessionId) ||
        rec.timestampMs < options.windowStartMs ||
        rec.timestampMs > options.windowEndMs
      ) {
        continue;
      }
      records.push(rec);
    }
  }
  options.cache?.pruneKindFiles('opencode:legacy', [legacyMessageDir], validLegacyPaths);

  return records;
}

async function parseClaudeJsonlFile(
  filePath: string,
  mtimeMs: number
): Promise<{
  readonly complete: boolean;
  readonly records: readonly NativeHistoricalUsageRecord[];
}> {
  const fileSessionFallback = path.basename(filePath, '.jsonl');
  const deduped = new Map<string, NativeHistoricalUsageRecord>();

  const complete = await forEachJsonlLine(filePath, (line, lineIndex) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isPlainRecord(parsed)) return;
    const message = isPlainRecord(parsed.message) ? parsed.message : undefined;
    if (parsed.type !== 'assistant' && message?.role !== 'assistant') return;
    const usage = isPlainRecord(message?.usage)
      ? message.usage
      : isPlainRecord(parsed.usage)
        ? parsed.usage
        : undefined;
    if (usage === undefined) return;

    const sessionId =
      nonEmptyString(parsed.sessionId ?? parsed.session_id) ?? fileSessionFallback;
    if (sessionId === '') return;

    const rawInput = nonNegativeNumber(usage.input_tokens);
    const cacheRead = nonNegativeNumber(usage.cache_read_input_tokens);
    const cacheWrite = nonNegativeNumber(usage.cache_creation_input_tokens);
    const outputTokens = nonNegativeNumber(usage.output_tokens);
    const inputTokens = rawInput + cacheRead + cacheWrite;
    if (inputTokens + outputTokens <= 0) return;

    const timestampMs = normalizeTimestampMs(
      parsed.timestamp ?? message?.timestamp ?? mtimeMs
    );
    if (timestampMs === undefined) return;

    const model = parseModelIdentity(undefined, message?.model ?? parsed.model, undefined, 'anthropic');
    const msgKey =
      nonEmptyString(message?.id) ??
      nonEmptyString(parsed.requestId ?? parsed.request_id) ??
      String(lineIndex);

    // Retain only the last snapshot per `${sessionId}\0${msgKey}` to collapse streaming duplicates.
    deduped.set(`${sessionId}\0${msgKey}`, {
      sessionId,
      timestampMs,
      providerId: model.providerId,
      modelId: model.modelId,
      inputTokens,
      outputTokens,
      reasoningTokens: 0,
      cacheReadTokens: Math.min(inputTokens, cacheRead),
      cacheWriteTokens: cacheWrite
    });
  });

  return { complete, records: [...deduped.values()] };
}

async function readClaudeHistoricalUsage(
  options: ReadNativeHistoricalUsageOptions
): Promise<readonly NativeHistoricalUsageRecord[]> {
  const home = resolveHomeDir(options);
  const env = options.env ?? {};
  const overrideDir =
    options.claudeConfigDirectory ??
    options.claudeEnvironment?.CLAUDE_CONFIG_DIR ??
    options.runtimeEnvironmentOverrides?.claude?.CLAUDE_CONFIG_DIR;
  const configDir =
    overrideDir !== undefined && overrideDir.trim() !== '' && path.isAbsolute(overrideDir)
      ? overrideDir
      : defaultClaudeConfigDir(env, home);
  const projectsDir = path.join(configDir, 'projects');
  const effectiveScanStartMs = resolveEffectiveScanStartMs(options);
  const files = await collectRecentFiles(projectsDir, '.jsonl', effectiveScanStartMs);
  const records: NativeHistoricalUsageRecord[] = [];
  const validPaths = new Set<string>();
  const verifiedDirs = new Set<string>();

  for (const file of files) {
    const check = verifyNoSymlinkPathChain(file.filePath, 'file', verifiedDirs);
    if (!check.ok) {
      options.cache?.deleteFile('claude', file.filePath);
      continue;
    }
    validPaths.add(path.resolve(file.filePath));
    const cached = options.cache?.getFile('claude', file.filePath, check);
    let fileRecords: readonly NativeHistoricalUsageRecord[];
    if (cached !== undefined) {
      fileRecords = cached.records;
    } else {
      const parsed = await parseClaudeJsonlFile(file.filePath, check.mtimeMs);
      verifiedDirs.clear();
      fileRecords = parsed.records;
      if (parsed.complete) {
        options.cache?.setFile('claude', {
          filePath: file.filePath,
          mtimeMs: check.mtimeMs,
          size: check.size,
          ino: check.ino,
          records: fileRecords
        });
      }
    }

    for (const item of fileRecords) {
      if (
        !options.knownWorkbenchSessionIds.has(item.sessionId) &&
        item.timestampMs >= options.windowStartMs &&
        item.timestampMs <= options.windowEndMs
      ) {
        records.push(item);
      }
    }
  }
  options.cache?.pruneKindFiles('claude', [projectsDir], validPaths);

  return records;
}

interface CodexRawCounts {
  readonly input: number;
  readonly cachedInput: number;
  readonly cacheWrite: number;
  readonly output: number;
  readonly reasoning: number;
}

function parseCodexRawCounts(raw: Record<string, unknown>): CodexRawCounts | null {
  const input = nonNegativeNumber(raw.input_tokens);
  const cachedInput = nonNegativeNumber(raw.cached_input_tokens);
  const cacheWrite = nonNegativeNumber(raw.cache_write_input_tokens);
  const output = nonNegativeNumber(raw.output_tokens);
  const reasoning = nonNegativeNumber(raw.reasoning_output_tokens);
  if (input === 0 && cachedInput === 0 && output === 0 && reasoning === 0) return null;
  return { input, cachedInput, cacheWrite, output, reasoning };
}

function codexCountsEqual(left: CodexRawCounts, right: CodexRawCounts): boolean {
  return (
    left.input === right.input &&
    left.cachedInput === right.cachedInput &&
    left.cacheWrite === right.cacheWrite &&
    left.output === right.output &&
    left.reasoning === right.reasoning
  );
}

async function parseCodexJsonlFile(
  filePath: string,
  mtimeMs: number
): Promise<{
  readonly complete: boolean;
  readonly records: readonly NativeHistoricalUsageRecord[];
}> {
  let sessionId = path.basename(filePath, '.jsonl');
  let currentModel: ModelIdentity = { providerId: 'openai', modelId: 'codex' };
  let previousTotal: CodexRawCounts | undefined;
  const fileRecords: NativeHistoricalUsageRecord[] = [];

  const complete = await forEachJsonlLine(filePath, (line) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isPlainRecord(parsed)) return;

    const payload = isPlainRecord(parsed.payload) ? parsed.payload : undefined;
    if (parsed.type === 'session_meta' && payload !== undefined) {
      const metaId = nonEmptyString(payload.id);
      if (metaId !== undefined) {
        sessionId = metaId;
      }
      const metaModel = nonEmptyString(payload.model);
      const metaProvider = nonEmptyString(payload.model_provider);
      if (metaModel !== undefined) {
        currentModel = parseModelIdentity(metaProvider, metaModel, undefined, 'openai');
      }
      return;
    }

    if (parsed.type === 'turn_context' && payload !== undefined) {
      const threadId = nonEmptyString(payload.thread_id ?? payload.session_id);
      if (threadId !== undefined) {
        sessionId = threadId;
      }
      const turnModel = nonEmptyString(payload.model);
      if (turnModel !== undefined) {
        currentModel = parseModelIdentity(
          payload.model_provider,
          turnModel,
          payload.effort,
          'openai'
        );
      }
      return;
    }

    if (parsed.type !== 'event_msg' || payload === undefined || payload.type !== 'token_count') {
      return;
    }
    const info = isPlainRecord(payload.info) ? payload.info : undefined;
    if (info === undefined) return;

    const totalUsage = isPlainRecord(info.total_token_usage)
      ? parseCodexRawCounts(info.total_token_usage)
      : null;
    const lastUsage = isPlainRecord(info.last_token_usage)
      ? parseCodexRawCounts(info.last_token_usage)
      : null;
    if (totalUsage === null && lastUsage === null) return;

    if (totalUsage !== null && previousTotal !== undefined && codexCountsEqual(totalUsage, previousTotal)) {
      return;
    }

    let delta: CodexRawCounts;
    if (lastUsage !== null) {
      delta = lastUsage;
    } else {
      const currentTotal = totalUsage!;
      if (
        previousTotal !== undefined &&
        currentTotal.input >= previousTotal.input &&
        currentTotal.output >= previousTotal.output
      ) {
        delta = {
          input: currentTotal.input - previousTotal.input,
          cachedInput: Math.max(0, currentTotal.cachedInput - previousTotal.cachedInput),
          cacheWrite: Math.max(0, currentTotal.cacheWrite - previousTotal.cacheWrite),
          output: currentTotal.output - previousTotal.output,
          reasoning: Math.max(0, currentTotal.reasoning - previousTotal.reasoning)
        };
      } else {
        delta = currentTotal;
      }
    }

    if (totalUsage !== null) {
      previousTotal = totalUsage;
    }

    const timestampMs = normalizeTimestampMs(parsed.timestamp ?? mtimeMs);
    if (timestampMs === undefined) {
      return;
    }

    // Codex `input_tokens` already includes `cached_input_tokens`.
    const inputTokens = Math.max(delta.input, delta.cachedInput);
    const outputTokens = delta.output;
    if (inputTokens + outputTokens <= 0) return;

    fileRecords.push({
      sessionId,
      timestampMs,
      providerId: currentModel.providerId,
      modelId: currentModel.modelId,
      ...(currentModel.variant === undefined ? {} : { variant: currentModel.variant }),
      inputTokens,
      outputTokens,
      reasoningTokens: delta.reasoning,
      cacheReadTokens: Math.min(inputTokens, delta.cachedInput),
      cacheWriteTokens: delta.cacheWrite
    });
  });

  return {
    complete,
    records: fileRecords.map((rec) => (rec.sessionId === sessionId ? rec : { ...rec, sessionId }))
  };
}

async function readCodexHistoricalUsage(
  options: ReadNativeHistoricalUsageOptions
): Promise<readonly NativeHistoricalUsageRecord[]> {
  const home = resolveHomeDir(options);
  const env = options.env ?? {};
  const overrideDir =
    options.codexHomeDirectory ??
    options.codexEnvironment?.CODEX_HOME ??
    options.runtimeEnvironmentOverrides?.codex?.CODEX_HOME;
  const codexHome =
    overrideDir !== undefined && overrideDir.trim() !== '' && path.isAbsolute(overrideDir)
      ? overrideDir
      : defaultCodexHome(env, home);
  const sessionsDir = path.join(codexHome, 'sessions');
  const effectiveScanStartMs = resolveEffectiveScanStartMs(options);
  const files = await collectRecentFiles(sessionsDir, '.jsonl', effectiveScanStartMs);
  const records: NativeHistoricalUsageRecord[] = [];
  const validPaths = new Set<string>();
  const verifiedDirs = new Set<string>();

  for (const file of files) {
    const check = verifyNoSymlinkPathChain(file.filePath, 'file', verifiedDirs);
    if (!check.ok) {
      options.cache?.deleteFile('codex', file.filePath);
      continue;
    }
    validPaths.add(path.resolve(file.filePath));
    const cached = options.cache?.getFile('codex', file.filePath, check);
    let fileRecords: readonly NativeHistoricalUsageRecord[];
    if (cached !== undefined) {
      fileRecords = cached.records;
    } else {
      const parsed = await parseCodexJsonlFile(file.filePath, check.mtimeMs);
      verifiedDirs.clear();
      fileRecords = parsed.records;
      if (parsed.complete) {
        options.cache?.setFile('codex', {
          filePath: file.filePath,
          mtimeMs: check.mtimeMs,
          size: check.size,
          ino: check.ino,
          records: fileRecords
        });
      }
    }

    for (const rec of fileRecords) {
      if (
        !options.knownWorkbenchSessionIds.has(rec.sessionId) &&
        rec.timestampMs >= options.windowStartMs &&
        rec.timestampMs <= options.windowEndMs
      ) {
        records.push(rec);
      }
    }
  }
  options.cache?.pruneKindFiles('codex', [sessionsDir], validPaths);

  return records;
}

function resolvePiAgentDirForUsage(options: ReadNativeHistoricalUsageOptions): string | undefined {
  const home = resolveHomeDir(options);
  const env = options.env ?? {};
  const configured =
    options.piAgentDirectory ??
    options.piEnvironment?.PI_CODING_AGENT_DIR ??
    options.runtimeEnvironmentOverrides?.pi?.PI_CODING_AGENT_DIR ??
    env.PI_CODING_AGENT_DIR;
  if (configured === undefined || configured.trim() === '') {
    return path.join(home, '.pi', 'agent');
  }
  const value = configured.trim();
  if (path.isAbsolute(value)) return path.normalize(value);
  if (value.startsWith('~/')) return path.join(home, value.slice(2));
  return undefined;
}

async function parsePiJsonlFile(
  filePath: string,
  mtimeMs: number
): Promise<{
  readonly complete: boolean;
  readonly records: readonly NativeHistoricalUsageRecord[];
}> {
  let sessionId = path.basename(filePath, '.jsonl');
  let currentModel: ModelIdentity = { providerId: 'pi', modelId: 'unknown' };
  const fileRecords: NativeHistoricalUsageRecord[] = [];

  const complete = await forEachJsonlLine(filePath, (line) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isPlainRecord(parsed)) return;

    if (parsed.type === 'session') {
      const headerId = nonEmptyString(parsed.id);
      if (headerId !== undefined) {
        sessionId = headerId;
      }
      return;
    }

    if (parsed.type === 'model_change') {
      const provider = nonEmptyString(parsed.provider);
      const modelId = nonEmptyString(parsed.modelId ?? parsed.model);
      if (modelId !== undefined) {
        currentModel = parseModelIdentity(provider, modelId, undefined, 'pi');
      }
      return;
    }

    if (parsed.type !== 'message') return;
    const message = isPlainRecord(parsed.message) ? parsed.message : undefined;
    if (message === undefined || message.role !== 'assistant') return;
    const usage = isPlainRecord(message.usage) ? message.usage : undefined;
    if (usage === undefined) return;

    const timestampMs = normalizeTimestampMs(
      parsed.timestamp ?? message.timestamp ?? mtimeMs
    );
    if (timestampMs === undefined) return;

    // Per OAR pi/projection.js, Pi's `input` excludes cacheRead and cacheWrite.
    const rawInput = nonNegativeNumber(usage.input);
    const cacheRead = nonNegativeNumber(usage.cacheRead);
    const cacheWrite = nonNegativeNumber(usage.cacheWrite);
    const outputTokens = nonNegativeNumber(usage.output);
    const reasoningTokens = nonNegativeNumber(usage.reasoning);
    const inputTokens = rawInput + cacheRead + cacheWrite;
    if (inputTokens + outputTokens <= 0) return;

    const msgModel =
      nonEmptyString(message.model) !== undefined
        ? parseModelIdentity(message.provider, message.model, undefined, currentModel.providerId)
        : currentModel;

    fileRecords.push({
      sessionId,
      timestampMs,
      providerId: msgModel.providerId,
      modelId: msgModel.modelId,
      inputTokens,
      outputTokens,
      reasoningTokens,
      cacheReadTokens: Math.min(inputTokens, cacheRead),
      cacheWriteTokens: cacheWrite
    });
  });

  return {
    complete,
    records: fileRecords.map((rec) => (rec.sessionId === sessionId ? rec : { ...rec, sessionId }))
  };
}

async function readPiHistoricalUsage(
  options: ReadNativeHistoricalUsageOptions
): Promise<readonly NativeHistoricalUsageRecord[]> {
  const agentDir = resolvePiAgentDirForUsage(options);
  if (agentDir === undefined) return [];
  const sessionsDir = path.join(agentDir, 'sessions');
  const effectiveScanStartMs = resolveEffectiveScanStartMs(options);
  const files = await collectRecentFiles(sessionsDir, '.jsonl', effectiveScanStartMs);
  const records: NativeHistoricalUsageRecord[] = [];
  const validPaths = new Set<string>();
  const verifiedDirs = new Set<string>();

  for (const file of files) {
    const check = verifyNoSymlinkPathChain(file.filePath, 'file', verifiedDirs);
    if (!check.ok) {
      options.cache?.deleteFile('pi', file.filePath);
      continue;
    }
    validPaths.add(path.resolve(file.filePath));
    const cached = options.cache?.getFile('pi', file.filePath, check);
    let fileRecords: readonly NativeHistoricalUsageRecord[];
    if (cached !== undefined) {
      fileRecords = cached.records;
    } else {
      const parsed = await parsePiJsonlFile(file.filePath, check.mtimeMs);
      verifiedDirs.clear();
      fileRecords = parsed.records;
      if (parsed.complete) {
        options.cache?.setFile('pi', {
          filePath: file.filePath,
          mtimeMs: check.mtimeMs,
          size: check.size,
          ino: check.ino,
          records: fileRecords
        });
      }
    }

    for (const rec of fileRecords) {
      if (
        !options.knownWorkbenchSessionIds.has(rec.sessionId) &&
        rec.timestampMs >= options.windowStartMs &&
        rec.timestampMs <= options.windowEndMs
      ) {
        records.push(rec);
      }
    }
  }
  options.cache?.pruneKindFiles('pi', [sessionsDir], validPaths);

  return records;
}

function resolveAntigravityGeminiRoot(options: ReadNativeHistoricalUsageOptions): string {
  const home = resolveHomeDir(options);
  const env = options.env ?? {};
  const overrideDir =
    options.runtimeEnvironmentOverrides?.antigravity?.GEMINI_HOME?.trim() ??
    env.GEMINI_HOME?.trim();
  if (overrideDir !== undefined && overrideDir !== '' && path.isAbsolute(overrideDir)) {
    return path.resolve(overrideDir);
  }
  return path.join(home, '.gemini');
}

function parseAntigravityModelIdentity(rawModel: unknown): ModelIdentity {
  const modelStr = nonEmptyString(rawModel);
  if (modelStr === undefined) {
    return { providerId: 'antigravity', modelId: 'unknown' };
  }
  const slash = modelStr.indexOf('/');
  if (slash > 0 && slash < modelStr.length - 1) {
    return {
      providerId: modelStr.slice(0, slash),
      modelId: modelStr.slice(slash + 1)
    };
  }
  const lower = modelStr.toLowerCase();
  if (lower.startsWith('claude-') || lower.startsWith('claude_')) {
    return { providerId: 'anthropic', modelId: modelStr };
  }
  return { providerId: 'google', modelId: modelStr };
}

/**
 * Enumerates `<brainDir>/<conversationId>/.system_generated/logs/transcript.jsonl`
 * directly without traversing large conversation artifact subdirectories, verifying
 * every path component from `/` via `verifyNoSymlinkPathChain`.
 */
async function collectAntigravityTranscriptFiles(
  brainDirs: readonly string[],
  windowStartMs: number
): Promise<readonly CandidateFile[]> {
  const topFiles: CandidateFile[] = [];
  let worstIndex = -1;
  let visitedEntries = 0;

  const findWorstIndex = (): number => {
    let idx = 0;
    for (let i = 1; i < topFiles.length; i += 1) {
      if (compareCandidateFilesDesc(topFiles[i]!, topFiles[idx]!) > 0) {
        idx = i;
      }
    }
    return idx;
  };

  const considerFile = (candidate: CandidateFile): void => {
    if (topFiles.length < MAX_FILES_PER_KIND) {
      topFiles.push(candidate);
      if (topFiles.length === MAX_FILES_PER_KIND) {
        worstIndex = findWorstIndex();
      }
      return;
    }
    if (compareCandidateFilesDesc(candidate, topFiles[worstIndex]!) < 0) {
      topFiles[worstIndex] = candidate;
      worstIndex = findWorstIndex();
    }
  };

  for (const brainDir of brainDirs) {
    if (visitedEntries >= MAX_VISITED_DIR_ENTRIES) break;
    if (!verifyNoSymlinkPathChain(brainDir, 'directory').ok) continue;

    let dirHandle;
    try {
      dirHandle = await fs.opendir(brainDir, { bufferSize: 64 });
    } catch {
      continue;
    }

    try {
      while (visitedEntries < MAX_VISITED_DIR_ENTRIES) {
        const entry = await dirHandle.read();
        if (entry === null) break;
        visitedEntries += 1;
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        const sessionId = entry.name.trim();
        if (sessionId === '' || sessionId === '.' || sessionId === '..') continue;
        const transcriptPath = path.join(
          brainDir,
          entry.name,
          '.system_generated',
          'logs',
          'transcript.jsonl'
        );
        const check = verifyNoSymlinkPathChain(transcriptPath, 'file');
        if (!check.ok) continue;
        if (check.size <= 0 || check.size > MAX_SINGLE_FILE_BYTES) continue;
        if (check.mtimeMs < windowStartMs) continue;
        considerFile({
          filePath: transcriptPath,
          mtimeMs: check.mtimeMs,
          size: check.size,
          ino: check.ino,
          sessionIdHint: sessionId
        });
      }
    } catch {
      // Ignore unreadable or vanished directory mid-scan.
    } finally {
      await dirHandle.close().catch(() => undefined);
    }
  }

  topFiles.sort(compareCandidateFilesDesc);

  const bounded: CandidateFile[] = [];
  let totalBytes = 0;
  for (const item of topFiles) {
    if (totalBytes + item.size > MAX_TOTAL_SCAN_BYTES) continue;
    bounded.push(item);
    totalBytes += item.size;
  }
  return bounded;
}

async function parseAntigravityTranscriptFile(
  filePath: string,
  sessionId: string,
  mtimeMs: number
): Promise<{
  readonly complete: boolean;
  readonly records: readonly NativeHistoricalUsageRecord[];
  readonly dedupKeys: readonly string[];
}> {
  const deduped = new Map<string, NativeHistoricalUsageRecord>();

  const complete = await forEachJsonlLine(filePath, (line, lineIndex) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isPlainRecord(parsed)) return;
    if (parsed.source !== 'MODEL') return;
    if (parsed.status !== undefined && parsed.status !== 'DONE') return;

    // Real Antigravity transcripts put usage fields at top level where `input_tokens`
    // excludes cached tokens (normalize to SIDERA strict TokenTotals invariant:
    // inputTokens = rawInput + cacheRead + cacheWrite). Synthetic fixture transcripts
    // may place usage under `parsed.usage`, where `input_tokens` already includes cache.
    const nestedUsage =
      parsed.input_tokens === undefined && isPlainRecord(parsed.usage) ? parsed.usage : null;
    const nestedInputIncludesCache = nestedUsage !== null;
    const rawInput = nonNegativeNumber(
      nestedUsage ? nestedUsage.input_tokens : parsed.input_tokens
    );
    const rawCacheRead = nonNegativeNumber(
      nestedUsage
        ? (nestedUsage.cache_read_input_tokens ?? nestedUsage.cache_read_tokens)
        : parsed.cache_read_tokens
    );
    const rawCacheWrite = nonNegativeNumber(
      nestedUsage
        ? (nestedUsage.cache_creation_input_tokens ??
          nestedUsage.cache_write_tokens ??
          nestedUsage.cache_creation_tokens)
        : (parsed.cache_write_tokens ?? parsed.cache_creation_tokens)
    );
    const outputTokens = nonNegativeNumber(
      nestedUsage ? nestedUsage.output_tokens : parsed.output_tokens
    );
    const reasoningTokens = nonNegativeNumber(
      nestedUsage ? nestedUsage.thinking_tokens : parsed.thinking_tokens
    );
    const inputTokens = nestedInputIncludesCache
      ? rawInput
      : rawInput + rawCacheRead + rawCacheWrite;
    if (inputTokens + outputTokens <= 0) return;

    const timestampMs = normalizeTimestampMs(parsed.created_at ?? parsed.timestamp ?? mtimeMs);
    if (timestampMs === undefined) return;

    const model = parseAntigravityModelIdentity(parsed.model);
    const stepKey =
      typeof parsed.step_index === 'number' && Number.isFinite(parsed.step_index)
        ? String(parsed.step_index)
        : (nonEmptyString(parsed.step_index) ?? String(lineIndex));
    const dedupKey = `${sessionId}\0${stepKey}`;

    deduped.set(dedupKey, {
      sessionId,
      timestampMs,
      providerId: model.providerId,
      modelId: model.modelId,
      ...(model.variant === undefined ? {} : { variant: model.variant }),
      inputTokens,
      outputTokens,
      reasoningTokens,
      cacheReadTokens: Math.min(inputTokens, rawCacheRead),
      cacheWriteTokens: rawCacheWrite
    });
  });

  return {
    complete,
    records: [...deduped.values()],
    dedupKeys: [...deduped.keys()]
  };
}

async function readAntigravityHistoricalUsage(
  options: ReadNativeHistoricalUsageOptions
): Promise<readonly NativeHistoricalUsageRecord[]> {
  const geminiRoot = resolveAntigravityGeminiRoot(options);
  const brainDirs = [
    path.join(geminiRoot, 'antigravity-cli', 'brain'),
    path.join(geminiRoot, 'antigravity', 'brain'),
    path.join(geminiRoot, 'brain')
  ];
  const effectiveScanStartMs = resolveEffectiveScanStartMs(options);
  const files = await collectAntigravityTranscriptFiles(brainDirs, effectiveScanStartMs);
  const records: NativeHistoricalUsageRecord[] = [];
  const validPaths = new Set<string>();
  const seenStepKeys = new Set<string>();
  const verifiedDirs = new Set<string>();

  for (const file of files) {
    const check = verifyNoSymlinkPathChain(file.filePath, 'file', verifiedDirs);
    if (!check.ok) {
      options.cache?.deleteFile('antigravity', file.filePath);
      continue;
    }
    validPaths.add(path.resolve(file.filePath));
    const sessionId =
      file.sessionIdHint ??
      path.basename(path.dirname(path.dirname(path.dirname(file.filePath))));

    const cached = options.cache?.getFile('antigravity', file.filePath, check);
    let fileRecords: readonly NativeHistoricalUsageRecord[];
    let fileDedupKeys: readonly string[];
    if (cached !== undefined && cached.dedupKeys !== undefined) {
      fileRecords = cached.records;
      fileDedupKeys = cached.dedupKeys;
    } else {
      const parsed = await parseAntigravityTranscriptFile(
        file.filePath,
        sessionId,
        check.mtimeMs
      );
      verifiedDirs.clear();
      fileRecords = parsed.records;
      fileDedupKeys = parsed.dedupKeys;
      if (parsed.complete) {
        options.cache?.setFile('antigravity', {
          filePath: file.filePath,
          mtimeMs: check.mtimeMs,
          size: check.size,
          ino: check.ino,
          records: fileRecords,
          dedupKeys: fileDedupKeys
        });
      }
    }

    // Filter to requested window & non-SIDERA sessions FIRST, then deduplicate across
    // brain directories so an out-of-window copy never suppresses an in-window sibling copy.
    for (let i = 0; i < fileRecords.length; i += 1) {
      const rec = fileRecords[i]!;
      if (
        options.knownWorkbenchSessionIds.has(rec.sessionId) ||
        rec.timestampMs < options.windowStartMs ||
        rec.timestampMs > options.windowEndMs
      ) {
        continue;
      }
      const dedupKey = fileDedupKeys[i]!;
      if (seenStepKeys.has(dedupKey)) continue;
      seenStepKeys.add(dedupKey);
      records.push(rec);
    }
  }
  options.cache?.pruneKindFiles('antigravity', brainDirs, validPaths);

  return records;
}

/**
 * Pure read-only historical token usage reader for native local CLI stores
 * (OpenCode SQLite + legacy JSON, Claude Code JSONL, Codex JSONL, Pi JSONL,
 * Antigravity transcript JSONL).
 *
 * Guarantees:
 * - Zero child processes, zero network calls, zero secret/auth table reads.
 * - Zero message/content text persisted or returned.
 * - Strict symlink rejection and bounded file/row traversal.
 * - Graceful degradation on missing, locked, or corrupted files.
 */
export async function readNativeHistoricalUsage(
  options: ReadNativeHistoricalUsageOptions
): Promise<NativeHistoricalUsageReadResult> {
  let reader:
    | ((opts: ReadNativeHistoricalUsageOptions) => Promise<readonly NativeHistoricalUsageRecord[]>)
    | undefined;
  switch (options.kind) {
    case 'opencode':
      reader = readOpenCodeHistoricalUsage;
      break;
    case 'claude':
      reader = readClaudeHistoricalUsage;
      break;
    case 'codex':
      reader = readCodexHistoricalUsage;
      break;
    case 'pi':
      reader = readPiHistoricalUsage;
      break;
    case 'antigravity':
      reader = readAntigravityHistoricalUsage;
      break;
    default:
      return { supported: false, records: [] };
  }
  try {
    return { supported: true, records: await reader(options) };
  } catch {
    return { supported: true, records: [] };
  }
}
