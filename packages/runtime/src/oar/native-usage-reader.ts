import { createReadStream, lstatSync, promises as fs, readFileSync, type Stats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

import {
  defaultClaudeConfigDir,
  defaultCodexHome,
  defaultNativeDataDirectory
} from './environment.js';

export interface NativeHistoricalUsageRecord {
  readonly sessionId: string;
  readonly timestampMs: number;
  readonly providerId: string;
  readonly modelId: string;
  readonly variant?: string;
  /** Always includes cacheRead + cacheWrite; invariant totalTokens = inputTokens + outputTokens. */
  readonly inputTokens: number;
  /** Always includes reasoningTokens; invariant totalTokens = inputTokens + outputTokens. */
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  /** Always <= inputTokens. */
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
}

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
}

const MAX_SCAN_DEPTH = 8;
const MAX_VISITED_DIR_ENTRIES = 5_000;
const MAX_FILES_PER_KIND = 500;
const MAX_SINGLE_FILE_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_SCAN_BYTES = 256 * 1024 * 1024;
const MAX_JSONL_LINE_CHARS = 2 * 1024 * 1024;
const MAX_SQLITE_MESSAGE_ROWS = 50_000;
const MAX_SQLITE_PART_ROWS = 100_000;
const MAX_SQLITE_SESSION_ROWS = 50_000;
const MAX_SQLITE_WAL_SNAPSHOT_BYTES = 64 * 1024 * 1024;
const MAX_SQLITE_IMMUTABLE_DB_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_SQLITE_SNAPSHOT_ATTEMPTS = 3;

const OPENCODE_META_JSON_SELECT =
  "CASE WHEN typeof(data) = 'text' AND json_valid(data) THEN json_object(" +
  "'role', json_extract(data, '$.role'), " +
  "'type', json_extract(data, '$.type'), " +
  "'providerID', json_extract(data, '$.providerID'), " +
  "'providerId', json_extract(data, '$.providerId'), " +
  "'modelID', json_extract(data, '$.modelID'), " +
  "'modelId', json_extract(data, '$.modelId'), " +
  "'variant', json_extract(data, '$.variant'), " +
  "'model', json_extract(data, '$.model'), " +
  "'time', json_extract(data, '$.time'), " +
  "'tokens', json_extract(data, '$.tokens')" +
  ') END AS meta_json';

export type SqliteSnapshotReadPhase = 'wal1' | 'main1' | 'main2' | 'wal2';
export type SqliteSnapshotReadBytes = (
  filePath: string,
  phase: SqliteSnapshotReadPhase,
  attempt: number
) => Buffer;

interface NormalizedTokenCounts {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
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

function optionalNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function normalizeTimestampMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Distinguish Unix seconds (~1.7e9) from Unix milliseconds (~1.7e12).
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

/**
 * Normalizes OpenCode message/part/session token objects into Workbench's strict
 * TokenTotals invariants:
 * - `totalTokens = inputTokens + outputTokens`
 * - `cacheReadTokens <= inputTokens`
 */
function normalizeOpenCodeTokens(raw: Record<string, unknown>): NormalizedTokenCounts | null {
  const cache = isPlainRecord(raw.cache) ? raw.cache : undefined;
  const rawInput = nonNegativeNumber(raw.input ?? raw.inputTokens ?? raw.tokens_input);
  const rawOutput = nonNegativeNumber(raw.output ?? raw.outputTokens ?? raw.tokens_output);
  const rawReasoning = nonNegativeNumber(
    raw.reasoning ?? raw.thoughtTokens ?? raw.tokens_reasoning
  );
  const rawCacheRead = nonNegativeNumber(
    cache?.read ?? raw.cacheRead ?? raw.cachedReadTokens ?? raw.tokens_cache_read
  );
  const rawCacheWrite = nonNegativeNumber(
    cache?.write ?? raw.cacheWrite ?? raw.cachedWriteTokens ?? raw.tokens_cache_write
  );
  const rawTotal = optionalNonNegativeNumber(raw.total ?? raw.totalTokens);

  if (
    rawInput === 0 &&
    rawOutput === 0 &&
    rawReasoning === 0 &&
    rawCacheRead === 0 &&
    rawCacheWrite === 0
  ) {
    return null;
  }

  let inputTokens = rawInput;
  let outputTokens = rawOutput;

  if (rawTotal !== undefined && rawTotal > 0) {
    if (rawInput + rawOutput === rawTotal && rawInput >= rawCacheRead) {
      inputTokens = rawInput;
      outputTokens = rawOutput;
    } else if (rawInput + rawCacheRead + rawCacheWrite + rawOutput === rawTotal) {
      inputTokens = rawInput + rawCacheRead + rawCacheWrite;
      outputTokens = rawOutput;
    } else if (rawInput + rawCacheRead + rawCacheWrite + rawOutput + rawReasoning === rawTotal) {
      inputTokens = rawInput + rawCacheRead + rawCacheWrite;
      outputTokens = rawOutput + rawReasoning;
    } else if (rawInput + rawOutput + rawReasoning === rawTotal && rawInput >= rawCacheRead) {
      inputTokens = rawInput;
      outputTokens = rawOutput + rawReasoning;
    } else if (rawCacheRead > rawInput || rawCacheRead + rawCacheWrite > rawInput) {
      inputTokens = rawInput + rawCacheRead + rawCacheWrite;
      outputTokens = rawOutput;
    }
  } else if (rawCacheRead > rawInput || (rawInput === 0 && (rawCacheRead > 0 || rawCacheWrite > 0))) {
    inputTokens = rawInput + rawCacheRead + rawCacheWrite;
  }

  if (inputTokens + outputTokens <= 0) return null;

  return {
    inputTokens,
    outputTokens,
    reasoningTokens: rawReasoning,
    cacheReadTokens: Math.min(inputTokens, rawCacheRead),
    cacheWriteTokens: rawCacheWrite
  };
}

function normalizeDarwinSystemAlias(targetPath: string): string {
  if (process.platform !== 'darwin') return targetPath;
  for (const prefix of ['/var', '/tmp', '/etc'] as const) {
    if (targetPath === prefix || targetPath.startsWith(`${prefix}/`)) {
      return `/private${targetPath}`;
    }
  }
  return targetPath;
}

/**
 * Verifies via `lstat` that every ancestor component from the filesystem root
 * down to `targetPath` is a real, non-symlink directory, and that `targetPath`
 * itself is a non-symlink entry of `expectedKind`.
 */
function verifyNoSymlinkPathChain(
  targetPath: string,
  expectedKind: 'file' | 'directory'
): { readonly ok: boolean; readonly size: number; readonly mtimeMs: number } {
  const fail = { ok: false, size: 0, mtimeMs: 0 } as const;
  if (!path.isAbsolute(targetPath)) return fail;

  const normalized = normalizeDarwinSystemAlias(path.resolve(targetPath));
  const parsed = path.parse(normalized);
  const rel = normalized.slice(parsed.root.length);
  const relativeSegments = rel === '' ? [] : rel.split(path.sep).filter((seg) => seg !== '');

  if (relativeSegments.length === 0) {
    if (expectedKind !== 'directory') return fail;
    try {
      const rootStat = lstatSync(parsed.root);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return fail;
      return { ok: true, size: rootStat.size, mtimeMs: rootStat.mtimeMs };
    } catch {
      return fail;
    }
  }

  let current = parsed.root;
  let lastStat: Stats | undefined;
  for (let i = 0; i < relativeSegments.length; i += 1) {
    current = path.join(current, relativeSegments[i]!);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) return fail;
      const isLast = i === relativeSegments.length - 1;
      if (!isLast && !stat.isDirectory()) return fail;
      lastStat = stat;
    } catch {
      return fail;
    }
  }

  if (lastStat === undefined) return fail;
  if (expectedKind === 'file' && !lastStat.isFile()) return fail;
  if (expectedKind === 'directory' && !lastStat.isDirectory()) return fail;
  return { ok: true, size: lastStat.size, mtimeMs: lastStat.mtimeMs };
}

function walChecksum(
  buf: Buffer,
  offset: number,
  length: number,
  bigEndian: boolean,
  seed: readonly [number, number]
): readonly [number, number] {
  let s0 = seed[0] >>> 0;
  let s1 = seed[1] >>> 0;
  for (let i = 0; i < length; i += 8) {
    const w0 = bigEndian ? buf.readUInt32BE(offset + i) : buf.readUInt32LE(offset + i);
    const w1 = bigEndian ? buf.readUInt32BE(offset + i + 4) : buf.readUInt32LE(offset + i + 4);
    s0 = (s0 + w0 + s1) >>> 0;
    s1 = (s1 + w1 + s0) >>> 0;
  }
  return [s0, s1];
}

interface WalHeaderInfo {
  readonly magic: number;
  readonly bigEndian: boolean;
  readonly pageSize: number;
  readonly checkpointSeq: number;
  readonly salt1: number;
  readonly salt2: number;
  readonly headerChecksum: readonly [number, number];
}

function parseWalHeader(walBuf: Buffer): WalHeaderInfo | null {
  if (walBuf.length < 32) return null;
  const magic = walBuf.readUInt32BE(0);
  if (magic !== 0x377f0682 && magic !== 0x377f0683) return null;
  const bigEndian = magic === 0x377f0683;
  const formatVersion = walBuf.readUInt32BE(4);
  if (formatVersion !== 3007000) return null;
  const pageSize = walBuf.readUInt32BE(8);
  if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) return null;
  const checkpointSeq = walBuf.readUInt32BE(12);
  const salt1 = walBuf.readUInt32BE(16);
  const salt2 = walBuf.readUInt32BE(20);
  const hdrCk0 = walBuf.readUInt32BE(24);
  const hdrCk1 = walBuf.readUInt32BE(28);
  const headerChecksum = walChecksum(walBuf, 0, 24, bigEndian, [0, 0]);
  if (headerChecksum[0] !== hdrCk0 || headerChecksum[1] !== hdrCk1) return null;
  return { magic, bigEndian, pageSize, checkpointSeq, salt1, salt2, headerChecksum };
}

type WalMergeResult =
  | { readonly kind: 'merged'; readonly buffer: Buffer }
  | { readonly kind: 'no_committed_frames' }
  | { readonly kind: 'invalid' };

/**
 * Pure-memory SQLite WAL frame validator and merger (per https://sqlite.org/walformat.html).
 * Applies only valid committed transactions (`dbPages > 0`) onto `mainBuf` and patches the
 * SQLite file header format versions from WAL (`2`) to rollback (`1`) so the merged buffer
 * can be queried via `DatabaseSync(':memory:').deserialize(...)` (Node >= 24.16.0) with zero
 * filesystem writes and zero `-shm` creation in the native CLI directory.
 */
function mergeWalIntoMemory(
  mainBuf: Buffer,
  walBuf: Buffer,
  maxOutputBytes: number
): WalMergeResult {
  const header = parseWalHeader(walBuf);
  if (header === null) return { kind: 'invalid' };

  const { bigEndian, pageSize, salt1, salt2 } = header;
  let cksum: readonly [number, number] = header.headerChecksum;
  const frameSize = 24 + pageSize;
  const committedPages = new Map<number, number>();
  let pending: Array<{ readonly pgno: number; readonly payloadOffset: number }> = [];
  let committedDbPages = 0;

  for (let offset = 32; offset + frameSize <= walBuf.length; offset += frameSize) {
    const pgno = walBuf.readUInt32BE(offset);
    if (pgno === 0) break;
    const dbPages = walBuf.readUInt32BE(offset + 4);
    const fSalt1 = walBuf.readUInt32BE(offset + 8);
    const fSalt2 = walBuf.readUInt32BE(offset + 12);
    if (fSalt1 !== salt1 || fSalt2 !== salt2) break;

    const fCk0 = walBuf.readUInt32BE(offset + 16);
    const fCk1 = walBuf.readUInt32BE(offset + 20);
    cksum = walChecksum(walBuf, offset, 8, bigEndian, cksum);
    cksum = walChecksum(walBuf, offset + 24, pageSize, bigEndian, cksum);
    if (cksum[0] !== fCk0 || cksum[1] !== fCk1) break;

    pending.push({ pgno, payloadOffset: offset + 24 });
    if (dbPages > 0) {
      committedDbPages = dbPages;
      for (const frame of pending) {
        committedPages.set(frame.pgno, frame.payloadOffset);
      }
      pending = [];
      for (const existingPgno of committedPages.keys()) {
        if (existingPgno > committedDbPages) {
          committedPages.delete(existingPgno);
        }
      }
    }
  }

  if (committedDbPages <= 0) return { kind: 'no_committed_frames' };
  const targetBytes = committedDbPages * pageSize;
  if (targetBytes > maxOutputBytes) {
    return { kind: 'invalid' };
  }

  const merged = Buffer.alloc(targetBytes);
  if (mainBuf.length > 0) {
    mainBuf.copy(merged, 0, 0, Math.min(mainBuf.length, targetBytes));
  }
  for (const [pgno, payloadOffset] of committedPages) {
    if (pgno >= 1 && pgno <= committedDbPages) {
      walBuf.copy(merged, (pgno - 1) * pageSize, payloadOffset, payloadOffset + pageSize);
    }
  }

  if (merged.subarray(0, 16).toString('utf8') !== 'SQLite format 3\0') {
    return { kind: 'invalid' };
  }
  if (merged[18] === 2) merged[18] = 1;
  if (merged[19] === 2) merged[19] = 1;
  merged.writeUInt32BE(committedDbPages, 28);
  merged.writeUInt32BE(merged.readUInt32BE(24), 92);
  return { kind: 'merged', buffer: merged };
}

type WalReadProbe =
  | { readonly kind: 'absent' }
  | { readonly kind: 'rejected' }
  | { readonly kind: 'oversized' }
  | { readonly kind: 'present'; readonly buffer: Buffer };

function probeAndReadWal(
  walPath: string,
  phase: 'wal1' | 'wal2',
  attempt: number,
  readBytes: SqliteSnapshotReadBytes,
  maxSnapshotBytes: number
): WalReadProbe {
  let rawStat: Stats;
  try {
    rawStat = lstatSync(walPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? { kind: 'absent' } : { kind: 'rejected' };
  }
  if (rawStat.isSymbolicLink() || !rawStat.isFile()) return { kind: 'rejected' };
  const check = verifyNoSymlinkPathChain(walPath, 'file');
  if (!check.ok) return { kind: 'rejected' };
  if (check.size > maxSnapshotBytes) return { kind: 'oversized' };
  if (check.size === 0) return { kind: 'present', buffer: Buffer.alloc(0) };
  try {
    const buf = readBytes(walPath, phase, attempt);
    if (buf.length > maxSnapshotBytes) return { kind: 'oversized' };
    return { kind: 'present', buffer: buf };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === 'ENOENT' ? { kind: 'absent' } : { kind: 'rejected' };
  }
}

function deserializeInMemory(buffer: Buffer): DatabaseSync | undefined {
  const memDb = new DatabaseSync(':memory:');
  try {
    memDb.deserialize(buffer);
    return memDb;
  } catch {
    memDb.close();
    return undefined;
  }
}

function openImmutableReadOnlyMainDb(dbPath: string, dbSize: number): DatabaseSync | undefined {
  if (dbSize <= 0 || dbSize > MAX_SQLITE_IMMUTABLE_DB_BYTES) return undefined;
  return new DatabaseSync(`${pathToFileURL(dbPath).href}?mode=ro&immutable=1`, {
    readOnly: true,
    timeout: 500
  });
}

/**
 * Bounded 3-attempt ABA Seqlock snapshot reader (`wal1 -> main1 -> main2 -> wal2`).
 * Prevents cross-generation tearing if a live writer runs a WAL checkpoint/reset between
 * reading `opencode.db` and `opencode.db-wal` for databases within `maxSnapshotBytes` (64 MiB).
 * For large real-world databases (> 64 MiB, up to 4 GiB), safely opens the verified main DB
 * with `?mode=ro&immutable=1` (zero disk writes, zero `-shm` creation, O(1) page cache memory).
 * Never writes to disk, never creates `-shm`, and never silently falls back to a stale main DB
 * when an in-budget non-empty WAL is corrupt or fails ABA convergence.
 */
function openOpenCodeSqliteReadOnly(
  dbPath: string,
  readBytes: SqliteSnapshotReadBytes = (filePath) => readFileSync(filePath),
  maxSnapshotBytes = MAX_SQLITE_WAL_SNAPSHOT_BYTES
): DatabaseSync | undefined {
  const walPath = `${dbPath}-wal`;

  for (let attempt = 0; attempt < MAX_SQLITE_SNAPSHOT_ATTEMPTS; attempt += 1) {
    const dbCheck1 = verifyNoSymlinkPathChain(dbPath, 'file');
    if (!dbCheck1.ok || dbCheck1.size > MAX_SQLITE_IMMUTABLE_DB_BYTES) return undefined;

    // Large main DB (> maxSnapshotBytes): open immutable read-only directly without copying
    // hundreds of megabytes into JS memory, even when a WAL sidecar is present.
    if (dbCheck1.size > maxSnapshotBytes) {
      return openImmutableReadOnlyMainDb(dbPath, dbCheck1.size);
    }

    // Step A: wal1
    const wal1 = probeAndReadWal(walPath, 'wal1', attempt, readBytes, maxSnapshotBytes);
    if (wal1.kind === 'rejected') return undefined;
    if (
      wal1.kind === 'oversized' ||
      (wal1.kind === 'present' && dbCheck1.size + wal1.buffer.length > maxSnapshotBytes)
    ) {
      return openImmutableReadOnlyMainDb(dbPath, dbCheck1.size);
    }
    const wal1Header =
      wal1.kind === 'present' && wal1.buffer.length > 0 ? parseWalHeader(wal1.buffer) : null;
    if (wal1.kind === 'present' && wal1.buffer.length > 0 && wal1Header === null) {
      continue;
    }

    // Step B: main1
    let main1: Buffer;
    try {
      main1 = readBytes(dbPath, 'main1', attempt);
    } catch {
      continue;
    }
    if (main1.length > maxSnapshotBytes) {
      return openImmutableReadOnlyMainDb(dbPath, main1.length);
    }

    // Step C: main2 + wal2
    const dbCheck2 = verifyNoSymlinkPathChain(dbPath, 'file');
    if (!dbCheck2.ok || dbCheck2.size > MAX_SQLITE_IMMUTABLE_DB_BYTES) return undefined;
    if (dbCheck2.size > maxSnapshotBytes) {
      return openImmutableReadOnlyMainDb(dbPath, dbCheck2.size);
    }
    let main2: Buffer;
    try {
      main2 = readBytes(dbPath, 'main2', attempt);
    } catch {
      continue;
    }
    const wal2 = probeAndReadWal(walPath, 'wal2', attempt, readBytes, maxSnapshotBytes);
    if (wal2.kind === 'rejected') return undefined;
    if (wal2.kind === 'oversized') {
      return openImmutableReadOnlyMainDb(dbPath, dbCheck2.size);
    }

    // ABA consistency checks
    if (!main1.equals(main2)) continue;
    if (wal1.kind !== wal2.kind) continue;

    if (wal1.kind === 'present' && wal2.kind === 'present') {
      if (wal1.buffer.length === 0) {
        if (wal2.buffer.length > 0) continue;
      } else {
        if (wal2.buffer.length < wal1.buffer.length) continue;
        const wal2Header = parseWalHeader(wal2.buffer);
        if (wal2Header === null || wal1Header === null) continue;
        if (!wal1.buffer.subarray(0, 32).equals(wal2.buffer.subarray(0, 32))) continue;
        if (!wal2.buffer.subarray(0, wal1.buffer.length).equals(wal1.buffer)) continue;
        if (main1.length + wal2.buffer.length > maxSnapshotBytes) {
          return openImmutableReadOnlyMainDb(dbPath, main1.length);
        }
      }
    }

    // Snapshot is point-in-time consistent.
    if (wal2.kind === 'present' && wal2.buffer.length > 0) {
      const merged = mergeWalIntoMemory(main1, wal2.buffer, maxSnapshotBytes);
      if (merged.kind === 'invalid') return undefined;
      if (merged.kind === 'merged') {
        return deserializeInMemory(merged.buffer);
      }
      // merged.kind === 'no_committed_frames': valid WAL header with 0 committed frames;
      // safe to read the checkpointed main1 snapshot directly below.
    }

    if (main1.length < 100 || main1.subarray(0, 16).toString('utf8') !== 'SQLite format 3\0') {
      return undefined;
    }
    const normMain = Buffer.from(main1);
    if (normMain[18] === 2) normMain[18] = 1;
    if (normMain[19] === 2) normMain[19] = 1;
    return deserializeInMemory(normMain);
  }

  // Concurrent checkpoint/WAL reset did not settle within bounded attempts: skip safely.
  return undefined;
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

  const walk = async (dir: string, depth: number): Promise<void> => {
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

    const subdirs: string[] = [];
    try {
      while (visitedEntries < MAX_VISITED_DIR_ENTRIES) {
        const entry = await dirHandle.read();
        if (entry === null) break;
        visitedEntries += 1;
        if (entry.isSymbolicLink()) continue;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (depth < MAX_SCAN_DEPTH && subdirs.length < MAX_VISITED_DIR_ENTRIES - visitedEntries) {
            subdirs.push(fullPath);
          }
        } else if (entry.isFile() && entry.name.endsWith(extension)) {
          try {
            const stat = await fs.lstat(fullPath);
            if (stat.isSymbolicLink() || !stat.isFile()) continue;
            if (stat.size <= 0 || stat.size > MAX_SINGLE_FILE_BYTES) continue;
            if (stat.mtimeMs < windowStartMs) continue;
            considerFile({ filePath: fullPath, mtimeMs: stat.mtimeMs, size: stat.size });
          } catch {
            // Ignore disappeared or unreadable files.
          }
        }
      }
    } catch {
      // Ignore unreadable or vanished directory mid-scan.
    } finally {
      await dirHandle.close().catch(() => undefined);
    }

    for (const subdir of subdirs) {
      if (visitedEntries >= MAX_VISITED_DIR_ENTRIES) break;
      await walk(subdir, depth + 1);
    }
  };

  await walk(rootDir, 0);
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

async function forEachJsonlLine(
  filePath: string,
  onLine: (line: string, lineIndex: number) => boolean | void
): Promise<void> {
  const stream = createReadStream(filePath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let lineIndex = 0;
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
    // Graceful degradation on partial/corrupted files.
  } finally {
    rl.close();
    stream.destroy();
  }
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

function sqliteOrderByClause(columns: ReadonlySet<string>): string {
  for (const col of ['time_updated', 'updated_at', 'time_created', 'created_at'] as const) {
    if (columns.has(col)) return `ORDER BY ${col} DESC`;
  }
  return '';
}

function sqliteTimestampFilterExpr(col: string): string {
  return `(CASE WHEN ${col} >= 100000000000 THEN ${col} ELSE ${col} * 1000 END) >= ?`;
}

function sqliteTableColumns(
  db: DatabaseSync,
  tableName: 'message' | 'part' | 'session_message' | 'session' | 'session_v2'
): ReadonlySet<string> {
  try {
    const rows = db.prepare(`PRAGMA table_info("${tableName}")`).all() as Array<Record<string, unknown>>;
    const columns = new Set<string>();
    for (const row of rows) {
      const name = nonEmptyString(row.name);
      if (name !== undefined) columns.add(name);
    }
    return columns;
  } catch {
    return new Set();
  }
}

function extractOpenCodeModelFromData(data: Record<string, unknown>): ModelIdentity {
  const nestedModel = isPlainRecord(data.model) ? data.model : undefined;
  return parseModelIdentity(
    data.providerID ?? data.providerId ?? nestedModel?.providerID ?? nestedModel?.providerId,
    data.modelID ?? data.modelId ?? nestedModel?.modelID ?? nestedModel?.modelId ?? nestedModel?.id,
    data.variant ?? nestedModel?.variant,
    'opencode'
  );
}

export async function readOpenCodeHistoricalUsage(
  options: ReadNativeHistoricalUsageOptions,
  readBytes?: SqliteSnapshotReadBytes,
  maxSnapshotBytes = MAX_SQLITE_WAL_SNAPSHOT_BYTES
): Promise<readonly NativeHistoricalUsageRecord[]> {
  const { dbPath, legacyMessageDir } = resolveOpenCodePaths(options);
  const records: NativeHistoricalUsageRecord[] = [];
  const countedMessageIds = new Set<string>();
  const countedSessionIds = new Set<string>();
  const messageMetaById = new Map<string, { readonly model: ModelIdentity; readonly timestampMs?: number }>();
  const windowStartMsFloor = Math.floor(options.windowStartMs);

  const dbCheck = verifyNoSymlinkPathChain(dbPath, 'file');
  if (dbCheck.ok) {
    let db: DatabaseSync | undefined;
    let scannedPayloadBytes = 0;
    try {
      db = openOpenCodeSqliteReadOnly(dbPath, readBytes, maxSnapshotBytes);
      if (db !== undefined) {
      const tableRows = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<Record<string, unknown>>;
      const tables = new Set<string>();
      for (const row of tableRows) {
        const name = nonEmptyString(row.name);
        if (name !== undefined) tables.add(name);
      }

      // Layer 1: `message` table (OpenCode v1 & v2)
      if (tables.has('message') && scannedPayloadBytes < MAX_TOTAL_SCAN_BYTES) {
        const cols = sqliteTableColumns(db, 'message');
        if (cols.has('id') && cols.has('session_id') && cols.has('data')) {
          const selectCols = ['id', 'session_id', OPENCODE_META_JSON_SELECT];
          const timeFilters: string[] = [];
          const params: number[] = [];
          for (const col of ['time_created', 'time_updated', 'created_at', 'updated_at'] as const) {
            if (cols.has(col)) {
              selectCols.push(col);
              timeFilters.push(sqliteTimestampFilterExpr(col));
              params.push(windowStartMsFloor);
            }
          }
          const filters: string[] = ["typeof(data) = 'text' AND length(data) <= ?"];
          params.unshift(MAX_JSONL_LINE_CHARS);
          if (timeFilters.length > 0) {
            filters.push(`(${timeFilters.join(' OR ')})`);
          }
          const orderClause = sqliteOrderByClause(cols);
          const stmt = db.prepare(
            `SELECT ${selectCols.join(', ')} FROM message WHERE ${filters.join(' AND ')} ${orderClause} LIMIT ${MAX_SQLITE_MESSAGE_ROWS}`
          );

          for (const rawRow of stmt.iterate(...params)) {
            const row = rawRow as Record<string, unknown>;
            if (typeof row.meta_json !== 'string' || row.meta_json.length > MAX_JSONL_LINE_CHARS) continue;
            scannedPayloadBytes += row.meta_json.length;
            if (scannedPayloadBytes > MAX_TOTAL_SCAN_BYTES) break;
            const msgId = nonEmptyString(row.id);
            const sessionId = nonEmptyString(row.session_id);
            if (sessionId === undefined || options.knownWorkbenchSessionIds.has(sessionId)) continue;
            let data: unknown;
            try {
              data = JSON.parse(row.meta_json);
            } catch {
              continue;
            }
            if (!isPlainRecord(data)) continue;
            if (data.role !== 'assistant') continue;

            const timeObj = isPlainRecord(data.time) ? data.time : undefined;
            const timestampMs = normalizeTimestampMs(
              timeObj?.completed ??
                timeObj?.created ??
                row.time_updated ??
                row.time_created ??
                row.updated_at ??
                row.created_at
            );
            const model = extractOpenCodeModelFromData(data);
            if (msgId !== undefined) {
              messageMetaById.set(msgId, { model, timestampMs });
            }
            if (
              timestampMs === undefined ||
              timestampMs < options.windowStartMs ||
              timestampMs > options.windowEndMs
            ) {
              continue;
            }
            if (!isPlainRecord(data.tokens)) continue;
            const tokens = normalizeOpenCodeTokens(data.tokens);
            if (tokens === null) continue;

            records.push({
              sessionId,
              timestampMs,
              providerId: model.providerId,
              modelId: model.modelId,
              ...(model.variant === undefined ? {} : { variant: model.variant }),
              ...tokens
            });
            if (msgId !== undefined) countedMessageIds.add(msgId);
            countedSessionIds.add(sessionId);
          }
        }
      }

      // Layer 2: `part` table `step-finish` records ONLY for messages not already counted in `message`
      if (tables.has('part') && scannedPayloadBytes < MAX_TOTAL_SCAN_BYTES) {
        const cols = sqliteTableColumns(db, 'part');
        if (cols.has('session_id') && cols.has('data')) {
          const selectCols = ['session_id', OPENCODE_META_JSON_SELECT];
          if (cols.has('message_id')) selectCols.push('message_id');
          const timeFilters: string[] = [];
          const params: number[] = [];
          for (const col of ['time_created', 'time_updated', 'created_at', 'updated_at'] as const) {
            if (cols.has(col)) {
              selectCols.push(col);
              timeFilters.push(sqliteTimestampFilterExpr(col));
              params.push(windowStartMsFloor);
            }
          }
          const filters: string[] = ["typeof(data) = 'text' AND length(data) <= ?"];
          params.unshift(MAX_JSONL_LINE_CHARS);
          if (timeFilters.length > 0) {
            filters.push(`(${timeFilters.join(' OR ')})`);
          }
          const orderClause = sqliteOrderByClause(cols);
          const stmt = db.prepare(
            `SELECT ${selectCols.join(', ')} FROM part WHERE ${filters.join(' AND ')} ${orderClause} LIMIT ${MAX_SQLITE_PART_ROWS}`
          );

          for (const rawRow of stmt.iterate(...params)) {
            const row = rawRow as Record<string, unknown>;
            if (typeof row.meta_json !== 'string' || row.meta_json.length > MAX_JSONL_LINE_CHARS) continue;
            scannedPayloadBytes += row.meta_json.length;
            if (scannedPayloadBytes > MAX_TOTAL_SCAN_BYTES) break;
            const sessionId = nonEmptyString(row.session_id);
            if (sessionId === undefined || options.knownWorkbenchSessionIds.has(sessionId)) continue;
            const msgId = nonEmptyString(row.message_id);
            if (msgId !== undefined && countedMessageIds.has(msgId)) continue;
            let data: unknown;
            try {
              data = JSON.parse(row.meta_json);
            } catch {
              continue;
            }
            if (!isPlainRecord(data)) continue;
            if (data.type !== 'step-finish' || !isPlainRecord(data.tokens)) continue;

            const timeObj = isPlainRecord(data.time) ? data.time : undefined;
            const msgMeta = msgId === undefined ? undefined : messageMetaById.get(msgId);
            const timestampMs = normalizeTimestampMs(
              timeObj?.end ??
                timeObj?.completed ??
                timeObj?.created ??
                row.time_updated ??
                row.time_created ??
                row.updated_at ??
                row.created_at ??
                msgMeta?.timestampMs
            );
            if (
              timestampMs === undefined ||
              timestampMs < options.windowStartMs ||
              timestampMs > options.windowEndMs
            ) {
              continue;
            }
            const tokens = normalizeOpenCodeTokens(data.tokens);
            if (tokens === null) continue;

            const partHasModel =
              nonEmptyString(data.modelID ?? data.modelId) !== undefined ||
              isPlainRecord(data.model);
            const model = partHasModel
              ? extractOpenCodeModelFromData(data)
              : (msgMeta?.model ?? extractOpenCodeModelFromData(data));

            records.push({
              sessionId,
              timestampMs,
              providerId: model.providerId,
              modelId: model.modelId,
              ...(model.variant === undefined ? {} : { variant: model.variant }),
              ...tokens
            });
            countedSessionIds.add(sessionId);
          }
        }
      }

      // Layer 3: `session_message` table (OpenCode v2), skipping sessions already counted via `message`/`part`
      if (tables.has('session_message') && scannedPayloadBytes < MAX_TOTAL_SCAN_BYTES) {
        const cols = sqliteTableColumns(db, 'session_message');
        if (cols.has('session_id')) {
          const sessionsBeforeV2 = new Set(countedSessionIds);
          const selectCols = [
            'id',
            'message_id',
            'session_id',
            'role',
            'type',
            'tokens_json',
            'tokens_input',
            'tokens_output',
            'tokens_cache_read',
            'tokens_cache_write',
            'tokens_reasoning',
            'provider_id',
            'model_id',
            'variant',
            'time_created',
            'time_updated',
            'created_at',
            'updated_at'
          ].filter((col) => cols.has(col));
          if (cols.has('data')) {
            selectCols.push(OPENCODE_META_JSON_SELECT);
          }
          const filters: string[] = [];
          const params: number[] = [];
          if (cols.has('type') && !cols.has('role')) {
            filters.push("(type IS NULL OR type IN ('assistant', 'step-finish'))");
          } else if (cols.has('type') && cols.has('role')) {
            filters.push(
              "(role = 'assistant' OR type IN ('assistant', 'step-finish') OR (role IS NULL AND type IS NULL))"
            );
          }
          if (cols.has('data')) {
            filters.push("(data IS NULL OR (typeof(data) = 'text' AND length(data) <= ?))");
            params.push(MAX_JSONL_LINE_CHARS);
          }
          if (cols.has('tokens_json')) {
            filters.push(
              "(tokens_json IS NULL OR (typeof(tokens_json) = 'text' AND length(tokens_json) <= ?))"
            );
            params.push(MAX_JSONL_LINE_CHARS);
          }
          const timeFilters: string[] = [];
          for (const col of ['time_created', 'time_updated', 'created_at', 'updated_at'] as const) {
            if (cols.has(col)) {
              timeFilters.push(sqliteTimestampFilterExpr(col));
              params.push(windowStartMsFloor);
            }
          }
          if (timeFilters.length > 0) {
            filters.push(`(${timeFilters.join(' OR ')})`);
          }
          const whereClause = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : '';
          const orderClause = sqliteOrderByClause(cols);
          const stmt = db.prepare(
            `SELECT ${selectCols.join(', ')} FROM session_message ${whereClause} ${orderClause} LIMIT ${MAX_SQLITE_MESSAGE_ROWS}`
          );

          for (const rawRow of stmt.iterate(...params)) {
            const row = rawRow as Record<string, unknown>;
            const payloadSize =
              (typeof row.meta_json === 'string' ? row.meta_json.length : 0) +
              (typeof row.tokens_json === 'string' ? row.tokens_json.length : 0);
            scannedPayloadBytes += Math.max(64, payloadSize);
            if (scannedPayloadBytes > MAX_TOTAL_SCAN_BYTES) break;
            const sessionId = nonEmptyString(row.session_id);
            if (
              sessionId === undefined ||
              options.knownWorkbenchSessionIds.has(sessionId) ||
              sessionsBeforeV2.has(sessionId)
            ) {
              continue;
            }
            let data: Record<string, unknown> | undefined;
            if (typeof row.meta_json === 'string' && row.meta_json.length <= MAX_JSONL_LINE_CHARS) {
              try {
                const parsed: unknown = JSON.parse(row.meta_json);
                if (isPlainRecord(parsed)) data = parsed;
              } catch {
                // Fall back to flat columns if present.
              }
            }
            const role = nonEmptyString(data?.role ?? row.role);
            const rowType = nonEmptyString(data?.type ?? row.type);
            if (role !== 'assistant' && rowType !== 'assistant' && rowType !== 'step-finish') continue;

            const timeObj = data && isPlainRecord(data.time) ? data.time : undefined;
            const timestampMs = normalizeTimestampMs(
              timeObj?.completed ??
                timeObj?.end ??
                timeObj?.created ??
                row.time_updated ??
                row.time_created ??
                row.updated_at ??
                row.created_at
            );
            if (
              timestampMs === undefined ||
              timestampMs < options.windowStartMs ||
              timestampMs > options.windowEndMs
            ) {
              continue;
            }

            let rawTokens: Record<string, unknown> | undefined;
            if (data && isPlainRecord(data.tokens)) {
              rawTokens = data.tokens;
            } else if (typeof row.tokens_json === 'string') {
              try {
                const parsed: unknown = JSON.parse(row.tokens_json);
                if (isPlainRecord(parsed)) rawTokens = parsed;
              } catch {
                // ignore malformed tokens_json
              }
            } else if (cols.has('tokens_input') || cols.has('tokens_output')) {
              rawTokens = {
                tokens_input: row.tokens_input,
                tokens_output: row.tokens_output,
                tokens_cache_read: row.tokens_cache_read,
                tokens_cache_write: row.tokens_cache_write,
                tokens_reasoning: row.tokens_reasoning
              };
            }
            if (rawTokens === undefined) continue;
            const tokens = normalizeOpenCodeTokens(rawTokens);
            if (tokens === null) continue;

            const dataModel = data !== undefined ? extractOpenCodeModelFromData(data) : undefined;
            const model =
              dataModel !== undefined && dataModel.modelId !== 'unknown'
                ? dataModel
                : parseModelIdentity(
                    row.provider_id ?? dataModel?.providerId,
                    row.model_id,
                    row.variant ?? dataModel?.variant,
                    'opencode'
                  );

            records.push({
              sessionId,
              timestampMs,
              providerId: model.providerId,
              modelId: model.modelId,
              ...(model.variant === undefined ? {} : { variant: model.variant }),
              ...tokens
            });
            countedSessionIds.add(sessionId);
          }
        }
      }

      // Layer 4: `session` / `session_v2` summary column fallback for sessions with no message/part rows in window
      for (const sessionTable of ['session', 'session_v2'] as const) {
        if (!tables.has(sessionTable) || scannedPayloadBytes >= MAX_TOTAL_SCAN_BYTES) continue;
        const cols = sqliteTableColumns(db, sessionTable);
        if (cols.has('id') && cols.has('tokens_input') && cols.has('tokens_output')) {
          const selectCols = [
            'id',
            'tokens_input',
            'tokens_output',
            ...(cols.has('tokens_cache_read') ? ['tokens_cache_read'] : []),
            ...(cols.has('tokens_cache_write') ? ['tokens_cache_write'] : []),
            ...(cols.has('tokens_reasoning') ? ['tokens_reasoning'] : []),
            ...(cols.has('model')
              ? [
                  `CASE WHEN typeof(model) = 'text' AND length(model) <= ${MAX_JSONL_LINE_CHARS} THEN model END AS model`
                ]
              : []),
            ...(cols.has('time_updated') ? ['time_updated'] : []),
            ...(cols.has('updated_at') ? ['updated_at'] : []),
            ...(cols.has('time_created') ? ['time_created'] : []),
            ...(cols.has('created_at') ? ['created_at'] : [])
          ];
          const timeFilters: string[] = [];
          const params: number[] = [];
          for (const col of ['time_updated', 'updated_at', 'time_created', 'created_at'] as const) {
            if (cols.has(col)) {
              timeFilters.push(sqliteTimestampFilterExpr(col));
              params.push(windowStartMsFloor);
            }
          }
          const whereClause = timeFilters.length > 0 ? `WHERE (${timeFilters.join(' OR ')})` : '';
          const orderClause = sqliteOrderByClause(cols);
          const stmt = db.prepare(
            `SELECT ${selectCols.join(', ')} FROM ${sessionTable} ${whereClause} ${orderClause} LIMIT ${MAX_SQLITE_SESSION_ROWS}`
          );

          for (const rawRow of stmt.iterate(...params)) {
            const row = rawRow as Record<string, unknown>;
            scannedPayloadBytes += 64;
            if (scannedPayloadBytes > MAX_TOTAL_SCAN_BYTES) break;
            const sessionId = nonEmptyString(row.id);
            if (
              sessionId === undefined ||
              options.knownWorkbenchSessionIds.has(sessionId) ||
              countedSessionIds.has(sessionId)
            ) {
              continue;
            }
            const timestampMs = normalizeTimestampMs(
              row.time_updated ?? row.updated_at ?? row.time_created ?? row.created_at
            );
            if (
              timestampMs === undefined ||
              timestampMs < options.windowStartMs ||
              timestampMs > options.windowEndMs
            ) {
              continue;
            }
            const tokens = normalizeOpenCodeTokens({
              tokens_input: row.tokens_input,
              tokens_output: row.tokens_output,
              tokens_cache_read: row.tokens_cache_read,
              tokens_cache_write: row.tokens_cache_write,
              tokens_reasoning: row.tokens_reasoning
            });
            if (tokens === null) continue;
            let model: ModelIdentity = { providerId: 'opencode', modelId: 'unknown' };
            if (typeof row.model === 'string' && row.model.trim() !== '') {
              try {
                const parsedModel: unknown = JSON.parse(row.model);
                if (isPlainRecord(parsedModel)) {
                  model = extractOpenCodeModelFromData({ model: parsedModel });
                } else if (typeof parsedModel === 'string') {
                  model = parseModelIdentity(undefined, parsedModel, undefined, 'opencode');
                }
              } catch {
                model = parseModelIdentity(undefined, row.model, undefined, 'opencode');
              }
            }
            records.push({
              sessionId,
              timestampMs,
              providerId: model.providerId,
              modelId: model.modelId,
              ...(model.variant === undefined ? {} : { variant: model.variant }),
              ...tokens
            });
            countedSessionIds.add(sessionId);
          }
        }
      }
      }
    } catch {
      // Corrupt/locked SQLite database degrades cleanly to legacy JSON fallback.
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close error on broken handle.
      }
    }
  }

  // Layer 5: Legacy JSON storage `<opencodeDir>/storage/message/` (skip sessions already in SQLite)
  const sqliteSessionIds = new Set(countedSessionIds);
  const legacyFiles = await collectRecentFiles(
    legacyMessageDir,
    '.json',
    options.windowStartMs
  );
  for (const file of legacyFiles) {
    try {
      const content = await fs.readFile(file.filePath, 'utf8');
      if (content.length > MAX_JSONL_LINE_CHARS) continue;
      const parsed: unknown = JSON.parse(content);
      if (!isPlainRecord(parsed) || parsed.role !== 'assistant' || !isPlainRecord(parsed.tokens)) {
        continue;
      }
      const sessionId =
        nonEmptyString(parsed.sessionID ?? parsed.sessionId) ??
        path.basename(path.dirname(file.filePath));
      if (
        sessionId === '' ||
        options.knownWorkbenchSessionIds.has(sessionId) ||
        sqliteSessionIds.has(sessionId)
      ) {
        continue;
      }
      const timeObj = isPlainRecord(parsed.time) ? parsed.time : undefined;
      const timestampMs = normalizeTimestampMs(timeObj?.completed ?? timeObj?.created ?? file.mtimeMs);
      if (
        timestampMs === undefined ||
        timestampMs < options.windowStartMs ||
        timestampMs > options.windowEndMs
      ) {
        continue;
      }
      const tokens = normalizeOpenCodeTokens(parsed.tokens);
      if (tokens === null) continue;
      const model = extractOpenCodeModelFromData(parsed);
      records.push({
        sessionId,
        timestampMs,
        providerId: model.providerId,
        modelId: model.modelId,
        ...(model.variant === undefined ? {} : { variant: model.variant }),
        ...tokens
      });
    } catch {
      // Ignore malformed JSON files.
    }
  }

  return records;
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
  const files = await collectRecentFiles(projectsDir, '.jsonl', options.windowStartMs);
  const records: NativeHistoricalUsageRecord[] = [];

  for (const file of files) {
    const fileSessionFallback = path.basename(file.filePath, '.jsonl');
    const deduped = new Map<string, NativeHistoricalUsageRecord>();

    await forEachJsonlLine(file.filePath, (line, lineIndex) => {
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
      if (sessionId === '' || options.knownWorkbenchSessionIds.has(sessionId)) return;

      const rawInput = nonNegativeNumber(usage.input_tokens);
      const cacheRead = nonNegativeNumber(usage.cache_read_input_tokens);
      const cacheWrite = nonNegativeNumber(usage.cache_creation_input_tokens);
      const outputTokens = nonNegativeNumber(usage.output_tokens);
      const inputTokens = rawInput + cacheRead + cacheWrite;
      if (inputTokens + outputTokens <= 0) return;

      const timestampMs = normalizeTimestampMs(
        parsed.timestamp ?? message?.timestamp ?? file.mtimeMs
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

    for (const item of deduped.values()) {
      if (item.timestampMs >= options.windowStartMs && item.timestampMs <= options.windowEndMs) {
        records.push(item);
      }
    }
  }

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
  const files = await collectRecentFiles(sessionsDir, '.jsonl', options.windowStartMs);
  const records: NativeHistoricalUsageRecord[] = [];

  for (const file of files) {
    let sessionId = path.basename(file.filePath, '.jsonl');
    let skipSession = options.knownWorkbenchSessionIds.has(sessionId);
    if (skipSession) continue;

    let currentModel: ModelIdentity = { providerId: 'openai', modelId: 'codex' };
    let previousTotal: CodexRawCounts | undefined;
    const fileRecords: NativeHistoricalUsageRecord[] = [];

    await forEachJsonlLine(file.filePath, (line) => {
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
          if (options.knownWorkbenchSessionIds.has(sessionId)) {
            skipSession = true;
            return false;
          }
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
          if (options.knownWorkbenchSessionIds.has(sessionId)) {
            skipSession = true;
            return false;
          }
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

      // Suppress duplicate re-emissions of identical cumulative totals.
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

      // Always advance cumulative baseline even for pre-window events so subsequent in-window turns
      // only count their own incremental delta.
      if (totalUsage !== null) {
        previousTotal = totalUsage;
      }

      const timestampMs = normalizeTimestampMs(parsed.timestamp ?? file.mtimeMs);
      if (
        timestampMs === undefined ||
        timestampMs < options.windowStartMs ||
        timestampMs > options.windowEndMs
      ) {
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

    if (!skipSession) {
      for (const rec of fileRecords) {
        records.push({ ...rec, sessionId });
      }
    }
  }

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

async function readPiHistoricalUsage(
  options: ReadNativeHistoricalUsageOptions
): Promise<readonly NativeHistoricalUsageRecord[]> {
  const agentDir = resolvePiAgentDirForUsage(options);
  if (agentDir === undefined) return [];
  const sessionsDir = path.join(agentDir, 'sessions');
  const files = await collectRecentFiles(sessionsDir, '.jsonl', options.windowStartMs);
  const records: NativeHistoricalUsageRecord[] = [];

  for (const file of files) {
    let sessionId = path.basename(file.filePath, '.jsonl');
    let skipSession = options.knownWorkbenchSessionIds.has(sessionId);
    if (skipSession) continue;

    let currentModel: ModelIdentity = { providerId: 'pi', modelId: 'unknown' };
    const fileRecords: NativeHistoricalUsageRecord[] = [];

    await forEachJsonlLine(file.filePath, (line) => {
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
          if (options.knownWorkbenchSessionIds.has(sessionId)) {
            skipSession = true;
            return false;
          }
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
        parsed.timestamp ?? message.timestamp ?? file.mtimeMs
      );
      if (
        timestampMs === undefined ||
        timestampMs < options.windowStartMs ||
        timestampMs > options.windowEndMs
      ) {
        return;
      }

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

    if (!skipSession) {
      for (const rec of fileRecords) {
        records.push({ ...rec, sessionId });
      }
    }
  }

  return records;
}

/**
 * Pure read-only historical token usage reader for native local CLI stores
 * (OpenCode SQLite + legacy JSON, Claude Code JSONL, Codex JSONL, Pi JSONL).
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
    default:
      return { supported: false, records: [] };
  }
  try {
    return { supported: true, records: await reader(options) };
  } catch {
    return { supported: true, records: [] };
  }
}
