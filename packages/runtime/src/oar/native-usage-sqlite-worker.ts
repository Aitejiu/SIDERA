import fsSync, { type Stats } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';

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

export type OpenCodeSqliteLayer =
  | 'message'
  | 'part'
  | 'session_message'
  | 'session'
  | 'session_v2';

export interface OpenCodeSqliteCandidateRecord {
  readonly layer: OpenCodeSqliteLayer;
  readonly messageId?: string;
  readonly record: NativeHistoricalUsageRecord;
}

export interface OpenCodeSqliteScanResult {
  readonly ok: boolean;
  readonly candidates: readonly OpenCodeSqliteCandidateRecord[];
}

export interface OpenCodeSqliteFingerprint {
  readonly dbPath: string;
  readonly mode: 'snapshot' | 'immutable';
  readonly dbMtimeMs: number;
  readonly dbSize: number;
  readonly dbIno: number;
  readonly walPresent: boolean;
  readonly walMtimeMs: number;
  readonly walSize: number;
  readonly walIno: number;
}

export type SqliteSnapshotReadPhase = 'wal1' | 'main1' | 'main2' | 'wal2';
export type SqliteSnapshotReadBytes = (
  filePath: string,
  phase: SqliteSnapshotReadPhase,
  attempt: number
) => Buffer;

export interface PathChainVerification {
  readonly ok: boolean;
  readonly dev: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ino: number;
}

export const MAX_TOTAL_SCAN_BYTES = 256 * 1024 * 1024;
export const MAX_JSONL_LINE_CHARS = 2 * 1024 * 1024;
export const MAX_SQLITE_MESSAGE_ROWS = 50_000;
export const MAX_SQLITE_PART_ROWS = 100_000;
export const MAX_SQLITE_SESSION_ROWS = 50_000;
export const MAX_SQLITE_WAL_SNAPSHOT_BYTES = 64 * 1024 * 1024;
export const MAX_SQLITE_IMMUTABLE_DB_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_SQLITE_SNAPSHOT_ATTEMPTS = 3;
export const OPENCODE_SQLITE_WORKER_MARKER = '__agent_workbench_opencode_sqlite_worker_v1__';

export interface OpenCodeSqliteWorkerInput {
  readonly marker: typeof OPENCODE_SQLITE_WORKER_MARKER;
  readonly dbPath: string;
  readonly scanStartMs: number;
  readonly maxSnapshotBytes: number;
}

export type OpenCodeSqliteWorkerMessage =
  | {
      readonly marker: typeof OPENCODE_SQLITE_WORKER_MARKER;
      readonly phase: 'started';
      readonly scanStartedNs: bigint;
    }
  | {
      readonly marker: typeof OPENCODE_SQLITE_WORKER_MARKER;
      readonly phase: 'result';
      readonly result: OpenCodeSqliteScanResult;
      readonly scanStartedNs: bigint;
      readonly scanFinishedNs: bigint;
    };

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

interface WalHeaderInfo {
  readonly magic: number;
  readonly bigEndian: boolean;
  readonly pageSize: number;
  readonly checkpointSeq: number;
  readonly salt1: number;
  readonly salt2: number;
  readonly headerChecksum: readonly [number, number];
}

type WalMergeResult =
  | { readonly kind: 'merged'; readonly buffer: Buffer }
  | { readonly kind: 'no_committed_frames' }
  | { readonly kind: 'invalid' };

type WalReadProbe =
  | { readonly kind: 'absent' }
  | { readonly kind: 'rejected' }
  | { readonly kind: 'oversized' }
  | { readonly kind: 'present'; readonly buffer: Buffer };

type WalStatProbe =
  | { readonly kind: 'absent' }
  | { readonly kind: 'rejected' }
  | {
      readonly kind: 'present';
      readonly mtimeMs: number;
      readonly size: number;
      readonly ino: number;
    };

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

export function normalizeOpenCodeTokens(raw: Record<string, unknown>): NormalizedTokenCounts | null {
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

export function extractOpenCodeModelFromData(data: Record<string, unknown>): ModelIdentity {
  const nestedModel = isPlainRecord(data.model) ? data.model : undefined;
  return parseModelIdentity(
    data.providerID ?? data.providerId ?? nestedModel?.providerID ?? nestedModel?.providerId,
    data.modelID ?? data.modelId ?? nestedModel?.modelID ?? nestedModel?.modelId ?? nestedModel?.id,
    data.variant ?? nestedModel?.variant,
    'opencode'
  );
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
 *
 * When `verifiedDirs` is supplied (scoped strictly to a synchronous segment with no
 * intervening `await`, never shared across queries or async yields), already-verified
 * ancestor directories are not re-`lstat`ed repeatedly, while the leaf target itself
 * is always freshly `lstat`ed.
 */
export function verifyNoSymlinkPathChain(
  targetPath: string,
  expectedKind: 'file' | 'directory',
  verifiedDirs?: Set<string>
): PathChainVerification {
  const fail = { ok: false, dev: 0, size: 0, mtimeMs: 0, ino: 0 } as const;
  if (!path.isAbsolute(targetPath)) return fail;

  const normalized = normalizeDarwinSystemAlias(path.resolve(targetPath));
  const parsed = path.parse(normalized);
  const rel = normalized.slice(parsed.root.length);
  const relativeSegments = rel === '' ? [] : rel.split(path.sep).filter((seg) => seg !== '');

  if (relativeSegments.length === 0) {
    if (expectedKind !== 'directory') return fail;
    try {
      const rootStat = fsSync.lstatSync(parsed.root);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return fail;
      verifiedDirs?.add(parsed.root);
      return {
        ok: true,
        dev: rootStat.dev,
        size: rootStat.size,
        mtimeMs: rootStat.mtimeMs,
        ino: rootStat.ino
      };
    } catch {
      return fail;
    }
  }

  let current = parsed.root;
  let lastStat: Stats | undefined;
  for (let i = 0; i < relativeSegments.length; i += 1) {
    current = path.join(current, relativeSegments[i]!);
    const isLast = i === relativeSegments.length - 1;
    if (!isLast && verifiedDirs?.has(current)) {
      continue;
    }
    try {
      const stat = fsSync.lstatSync(current);
      if (stat.isSymbolicLink()) return fail;
      if (!isLast) {
        if (!stat.isDirectory()) return fail;
        verifiedDirs?.add(current);
      }
      lastStat = stat;
    } catch {
      return fail;
    }
  }

  if (lastStat === undefined) return fail;
  if (expectedKind === 'file' && !lastStat.isFile()) return fail;
  if (expectedKind === 'directory') {
    if (!lastStat.isDirectory()) return fail;
    verifiedDirs?.add(current);
  }
  return {
    ok: true,
    dev: lastStat.dev,
    size: lastStat.size,
    mtimeMs: lastStat.mtimeMs,
    ino: lastStat.ino
  };
}

/**
 * Zero-read metadata and symlink-chain verification for `${dbPath}-wal`.
 * Used by both `'snapshot'` and `'immutable'` modes so large DBs never skip
 * WAL symlink rejection or WAL metadata fingerprinting.
 */
function probeOpenCodeWalMetadata(walPath: string): WalStatProbe {
  let rawStat: Stats;
  try {
    rawStat = fsSync.lstatSync(walPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? { kind: 'absent' } : { kind: 'rejected' };
  }
  if (rawStat.isSymbolicLink() || !rawStat.isFile()) {
    return { kind: 'rejected' };
  }
  const walCheck = verifyNoSymlinkPathChain(walPath, 'file');
  if (!walCheck.ok) {
    return { kind: 'rejected' };
  }
  return {
    kind: 'present',
    mtimeMs: walCheck.mtimeMs,
    size: walCheck.size,
    ino: walCheck.ino
  };
}

export function probeOpenCodeSqliteFingerprint(
  dbPath: string,
  dbCheck: { readonly size: number; readonly mtimeMs: number; readonly ino: number },
  maxSnapshotBytes: number
):
  | { readonly ok: true; readonly fingerprint: OpenCodeSqliteFingerprint }
  | { readonly ok: false } {
  if (dbCheck.size > MAX_SQLITE_IMMUTABLE_DB_BYTES) {
    return { ok: false };
  }
  const walProbe = probeOpenCodeWalMetadata(`${dbPath}-wal`);
  if (walProbe.kind === 'rejected') {
    return { ok: false };
  }
  const mode = dbCheck.size > maxSnapshotBytes ? 'immutable' : 'snapshot';
  return {
    ok: true,
    fingerprint: {
      dbPath: path.resolve(dbPath),
      mode,
      dbMtimeMs: dbCheck.mtimeMs,
      dbSize: dbCheck.size,
      dbIno: dbCheck.ino,
      walPresent: walProbe.kind === 'present',
      walMtimeMs: walProbe.kind === 'present' ? walProbe.mtimeMs : 0,
      walSize: walProbe.kind === 'present' ? walProbe.size : 0,
      walIno: walProbe.kind === 'present' ? walProbe.ino : 0
    }
  };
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

function probeAndReadWal(
  walPath: string,
  phase: 'wal1' | 'wal2',
  attempt: number,
  readBytes: SqliteSnapshotReadBytes,
  maxSnapshotBytes: number
): WalReadProbe {
  const meta = probeOpenCodeWalMetadata(walPath);
  if (meta.kind === 'absent') return { kind: 'absent' };
  if (meta.kind === 'rejected') return { kind: 'rejected' };
  if (meta.size > maxSnapshotBytes) return { kind: 'oversized' };
  if (meta.size === 0) return { kind: 'present', buffer: Buffer.alloc(0) };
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
 * For large real-world databases (> 64 MiB, up to 4 GiB), verifies `-wal` is not a symlink
 * (zero WAL bytes read) and safely opens the verified main DB with `?mode=ro&immutable=1`
 * (zero disk writes, zero `-shm` creation, O(1) page cache memory).
 */
export function openOpenCodeSqliteReadOnly(
  dbPath: string,
  readBytes: SqliteSnapshotReadBytes = (filePath) => fsSync.readFileSync(filePath),
  maxSnapshotBytes = MAX_SQLITE_WAL_SNAPSHOT_BYTES
): DatabaseSync | undefined {
  const walPath = `${dbPath}-wal`;

  for (let attempt = 0; attempt < MAX_SQLITE_SNAPSHOT_ATTEMPTS; attempt += 1) {
    const dbCheck1 = verifyNoSymlinkPathChain(dbPath, 'file');
    if (!dbCheck1.ok || dbCheck1.size > MAX_SQLITE_IMMUTABLE_DB_BYTES) return undefined;

    if (dbCheck1.size > maxSnapshotBytes) {
      if (probeOpenCodeWalMetadata(walPath).kind === 'rejected') return undefined;
      return openImmutableReadOnlyMainDb(dbPath, dbCheck1.size);
    }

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

    let main1: Buffer;
    try {
      main1 = readBytes(dbPath, 'main1', attempt);
    } catch {
      continue;
    }
    if (main1.length > maxSnapshotBytes) {
      if (probeOpenCodeWalMetadata(walPath).kind === 'rejected') return undefined;
      return openImmutableReadOnlyMainDb(dbPath, main1.length);
    }

    const dbCheck2 = verifyNoSymlinkPathChain(dbPath, 'file');
    if (!dbCheck2.ok || dbCheck2.size > MAX_SQLITE_IMMUTABLE_DB_BYTES) return undefined;
    if (dbCheck2.size > maxSnapshotBytes) {
      if (probeOpenCodeWalMetadata(walPath).kind === 'rejected') return undefined;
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

    if (wal2.kind === 'present' && wal2.buffer.length > 0) {
      const merged = mergeWalIntoMemory(main1, wal2.buffer, maxSnapshotBytes);
      if (merged.kind === 'invalid') return undefined;
      if (merged.kind === 'merged') {
        return deserializeInMemory(merged.buffer);
      }
    }

    if (main1.length < 100 || main1.subarray(0, 16).toString('utf8') !== 'SQLite format 3\0') {
      return undefined;
    }
    const normMain = Buffer.from(main1);
    if (normMain[18] === 2) normMain[18] = 1;
    if (normMain[19] === 2) normMain[19] = 1;
    return deserializeInMemory(normMain);
  }

  return undefined;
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

/**
 * Scans OpenCode SQLite tables for all candidate usage records with `timestampMs >= scanStartMs`
 * without prematurely discarding lower-priority layers by wider-horizon session/message sets.
 * Window filtering, workbench session dedup, and strict layer fallback ordering happen later
 * in `selectOpenCodeSqliteRecordsForWindow` so cached superset slices match uncached scans.
 */
export function scanOpenCodeSqliteCandidates(
  dbPath: string,
  scanStartMs: number,
  readBytes?: SqliteSnapshotReadBytes,
  maxSnapshotBytes = MAX_SQLITE_WAL_SNAPSHOT_BYTES
): OpenCodeSqliteScanResult {
  const candidates: OpenCodeSqliteCandidateRecord[] = [];
  const messageMetaById = new Map<string, { readonly model: ModelIdentity; readonly timestampMs?: number }>();
  const windowStartMsFloor = Math.floor(scanStartMs);

  let db: DatabaseSync | undefined;
  let scannedPayloadBytes = 0;
  try {
    db = openOpenCodeSqliteReadOnly(dbPath, readBytes, maxSnapshotBytes);
    if (db === undefined) {
      return { ok: false, candidates: [] };
    }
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
          if (sessionId === undefined) continue;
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
          if (timestampMs === undefined || timestampMs < scanStartMs) {
            continue;
          }
          if (!isPlainRecord(data.tokens)) continue;
          const tokens = normalizeOpenCodeTokens(data.tokens);
          if (tokens === null) continue;

          candidates.push({
            layer: 'message',
            ...(msgId === undefined ? {} : { messageId: msgId }),
            record: {
              sessionId,
              timestampMs,
              providerId: model.providerId,
              modelId: model.modelId,
              ...(model.variant === undefined ? {} : { variant: model.variant }),
              ...tokens
            }
          });
        }
      }
    }

    // Layer 2: `part` table `step-finish` records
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
          if (sessionId === undefined) continue;
          const msgId = nonEmptyString(row.message_id);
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
          if (timestampMs === undefined || timestampMs < scanStartMs) {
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

          candidates.push({
            layer: 'part',
            ...(msgId === undefined ? {} : { messageId: msgId }),
            record: {
              sessionId,
              timestampMs,
              providerId: model.providerId,
              modelId: model.modelId,
              ...(model.variant === undefined ? {} : { variant: model.variant }),
              ...tokens
            }
          });
        }
      }
    }

    // Layer 3: `session_message` table (OpenCode v2)
    if (tables.has('session_message') && scannedPayloadBytes < MAX_TOTAL_SCAN_BYTES) {
      const cols = sqliteTableColumns(db, 'session_message');
      if (cols.has('session_id')) {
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
          if (sessionId === undefined) continue;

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
          if (timestampMs === undefined || timestampMs < scanStartMs) {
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

          candidates.push({
            layer: 'session_message',
            record: {
              sessionId,
              timestampMs,
              providerId: model.providerId,
              modelId: model.modelId,
              ...(model.variant === undefined ? {} : { variant: model.variant }),
              ...tokens
            }
          });
        }
      }
    }

    // Layer 4: `session` and `session_v2` summary columns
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
          if (sessionId === undefined) continue;
          const timestampMs = normalizeTimestampMs(
            row.time_updated ?? row.updated_at ?? row.time_created ?? row.created_at
          );
          if (timestampMs === undefined || timestampMs < scanStartMs) {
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
          candidates.push({
            layer: sessionTable,
            record: {
              sessionId,
              timestampMs,
              providerId: model.providerId,
              modelId: model.modelId,
              ...(model.variant === undefined ? {} : { variant: model.variant }),
              ...tokens
            }
          });
        }
      }
    }

    return { ok: true, candidates };
  } catch {
    return { ok: false, candidates: [] };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error on broken handle.
    }
  }
}

/**
 * Unified window projection for OpenCode SQLite candidate records.
 * Shared across cache-hit, cache-miss, and uncached paths so filtering to
 * `[windowStartMs, windowEndMs]` and `knownWorkbenchSessionIds` always happens
 * BEFORE applying `message -> part -> session_message -> session -> session_v2`
 * fallback exclusions.
 */
export function selectOpenCodeSqliteRecordsForWindow(
  candidates: readonly OpenCodeSqliteCandidateRecord[],
  windowStartMs: number,
  windowEndMs: number,
  knownWorkbenchSessionIds: ReadonlySet<string>
): {
  readonly records: readonly NativeHistoricalUsageRecord[];
  readonly windowSqliteSessionIds: ReadonlySet<string>;
} {
  const records: NativeHistoricalUsageRecord[] = [];
  const countedMessageIds = new Set<string>();
  const sessionsAfterLayer12 = new Set<string>();
  const sessionsAfterSession = new Set<string>();
  const windowSqliteSessionIds = new Set<string>();

  const matchesWindow = (rec: NativeHistoricalUsageRecord): boolean =>
    !knownWorkbenchSessionIds.has(rec.sessionId) &&
    rec.timestampMs >= windowStartMs &&
    rec.timestampMs <= windowEndMs;

  // Layer 1: message
  for (const item of candidates) {
    if (item.layer !== 'message' || !matchesWindow(item.record)) continue;
    records.push(item.record);
    if (item.messageId !== undefined) countedMessageIds.add(item.messageId);
    sessionsAfterLayer12.add(item.record.sessionId);
    sessionsAfterSession.add(item.record.sessionId);
    windowSqliteSessionIds.add(item.record.sessionId);
  }

  // Layer 2: part (step-finish only for messages not already counted in Layer 1 within window)
  for (const item of candidates) {
    if (item.layer !== 'part' || !matchesWindow(item.record)) continue;
    if (item.messageId !== undefined && countedMessageIds.has(item.messageId)) continue;
    records.push(item.record);
    sessionsAfterLayer12.add(item.record.sessionId);
    sessionsAfterSession.add(item.record.sessionId);
    windowSqliteSessionIds.add(item.record.sessionId);
  }

  // Layer 3: session_message (only for sessions not already counted in Layers 1..2 within window)
  for (const item of candidates) {
    if (item.layer !== 'session_message' || !matchesWindow(item.record)) continue;
    if (sessionsAfterLayer12.has(item.record.sessionId)) continue;
    records.push(item.record);
    sessionsAfterSession.add(item.record.sessionId);
    windowSqliteSessionIds.add(item.record.sessionId);
  }

  // Layer 4a: session summary fallback (only for sessions not counted in Layers 1..3 within window)
  for (const item of candidates) {
    if (item.layer !== 'session' || !matchesWindow(item.record)) continue;
    if (sessionsAfterSession.has(item.record.sessionId)) continue;
    records.push(item.record);
    sessionsAfterSession.add(item.record.sessionId);
    windowSqliteSessionIds.add(item.record.sessionId);
  }

  // Layer 4b: session_v2 summary fallback (only for sessions not counted in Layers 1..4a within window)
  for (const item of candidates) {
    if (item.layer !== 'session_v2' || !matchesWindow(item.record)) continue;
    if (windowSqliteSessionIds.has(item.record.sessionId)) continue;
    records.push(item.record);
    windowSqliteSessionIds.add(item.record.sessionId);
  }

  return { records, windowSqliteSessionIds };
}

function isOpenCodeSqliteWorkerInput(value: unknown): value is OpenCodeSqliteWorkerInput {
  return (
    isPlainRecord(value) &&
    value.marker === OPENCODE_SQLITE_WORKER_MARKER &&
    typeof value.dbPath === 'string' &&
    typeof value.scanStartMs === 'number' &&
    Number.isFinite(value.scanStartMs) &&
    typeof value.maxSnapshotBytes === 'number' &&
    Number.isFinite(value.maxSnapshotBytes)
  );
}

if (!isMainThread && parentPort !== null && isOpenCodeSqliteWorkerInput(workerData)) {
  const scanStartedNs = process.hrtime.bigint();
  parentPort.postMessage({
    marker: OPENCODE_SQLITE_WORKER_MARKER,
    phase: 'started',
    scanStartedNs
  } satisfies OpenCodeSqliteWorkerMessage);
  try {
    const result = scanOpenCodeSqliteCandidates(
      workerData.dbPath,
      workerData.scanStartMs,
      undefined,
      workerData.maxSnapshotBytes
    );
    const scanFinishedNs = process.hrtime.bigint();
    parentPort.postMessage({
      marker: OPENCODE_SQLITE_WORKER_MARKER,
      phase: 'result',
      result,
      scanStartedNs,
      scanFinishedNs
    } satisfies OpenCodeSqliteWorkerMessage);
  } catch {
    const scanFinishedNs = process.hrtime.bigint();
    parentPort.postMessage({
      marker: OPENCODE_SQLITE_WORKER_MARKER,
      phase: 'result',
      result: { ok: false, candidates: [] },
      scanStartedNs,
      scanFinishedNs
    } satisfies OpenCodeSqliteWorkerMessage);
  }
}
