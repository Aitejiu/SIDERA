import { createHash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  createReadStream,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  type Stats
} from 'node:fs';
import { open as openFile, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { Readable, type Writable } from 'node:stream';
import { createGunzip, createGzip } from 'node:zlib';

import { PeerTransferError } from './join-codec.js';

const TAR_BLOCK_SIZE = 512;
const MAX_LONG_NAME_BYTES = 64 * 1024;
const MAX_ENTRY_PATH_LENGTH = 1024;
const COPY_CHUNK_BYTES = 64 * 1024;

export interface TarPackOptions {
  /** Include the root directory itself as the first entry (default true for downloads). */
  readonly includeRoot?: boolean;
  /** Optional clock override for deterministic tests. */
  readonly mtime?: number;
}

function isForbiddenArchiveSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  return lower === '.git' || lower === '.ssh';
}

function toPosixRelative(root: string, target: string): string {
  const rel = path.relative(root, target);
  return rel.split(path.sep).join('/');
}

function writeAscii(buf: Buffer, offset: number, text: string): void {
  buf.write(text, offset, 'utf8');
}

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const max = Math.pow(8, length - 1) - 1;
  const safe = Number.isFinite(value) && value > 0 ? Math.min(Math.floor(value), max) : 0;
  const digits = safe.toString(8).padStart(length - 1, '0');
  writeAscii(buf, offset, `${digits}\0`);
}

function setChecksum(header: Buffer): void {
  for (let i = 148; i < 156; i += 1) header[i] = 0x20;
  let sum = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) sum += header[i]!;
  const octal = sum.toString(8).padStart(6, '0').slice(-6);
  writeAscii(header, 148, `${octal}\0 `);
}

function splitUstarPath(fullName: string): { readonly name: string; readonly prefix: string } | null {
  const bytes = Buffer.byteLength(fullName, 'utf8');
  if (bytes <= 100) return { name: fullName, prefix: '' };
  const parts = fullName.split('/');
  for (let split = parts.length - 1; split >= 1; split -= 1) {
    const prefix = parts.slice(0, split).join('/');
    const name = parts.slice(split).join('/');
    if (
      Buffer.byteLength(prefix, 'utf8') <= 155 &&
      Buffer.byteLength(name, 'utf8') <= 100 &&
      name.length > 0
    ) {
      return { name, prefix };
    }
  }
  return null;
}

function buildHeader(input: {
  readonly fullName: string;
  readonly typeflag: '0' | '5' | 'L';
  readonly size: number;
  readonly mode: number;
  readonly mtimeSeconds: number;
}): Buffer {
  const header = Buffer.alloc(TAR_BLOCK_SIZE, 0);
  const split = splitUstarPath(input.fullName);
  let name = split?.name ?? input.fullName.slice(0, 100);
  const prefix = split?.prefix ?? '';
  if (input.typeflag === 'L') {
    name = '././@LongLink';
  }
  writeAscii(header, 0, name.slice(0, 100));
  writeOctal(header, 100, 8, input.mode & 0o7777);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, input.size);
  writeOctal(header, 136, 12, Math.max(0, input.mtimeSeconds));
  header[156] = input.typeflag.charCodeAt(0);
  writeAscii(header, 257, 'ustar\0');
  writeAscii(header, 263, '00');
  writeAscii(header, 265, 'root');
  writeAscii(header, 297, 'root');
  writeOctal(header, 329, 8, 0);
  writeOctal(header, 337, 8, 0);
  if (prefix !== '') {
    writeAscii(header, 345, prefix.slice(0, 155));
  }
  setChecksum(header);
  return header;
}

function padLength(size: number): number {
  const rem = size % TAR_BLOCK_SIZE;
  return rem === 0 ? 0 : TAR_BLOCK_SIZE - rem;
}

function buildLongNameBlocks(fullName: string, mtimeSeconds: number): Buffer[] {
  const payload = Buffer.from(`${fullName}\0`, 'utf8');
  const header = buildHeader({
    fullName: '././@LongLink',
    typeflag: 'L',
    size: payload.byteLength,
    mode: 0o644,
    mtimeSeconds
  });
  const blocks = [header, payload];
  const pad = padLength(payload.byteLength);
  if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
  return blocks;
}

interface TarWalkEntry {
  readonly absPath: string;
  readonly relPath: string;
  readonly stats: Stats;
  readonly kind: 'directory' | 'file';
}

function listChildren(absDir: string): string[] {
  try {
    return readdirSync(absDir).sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

async function* walkEntries(
  rootReal: string,
  relativeDir: string,
  includeRootName: string | null
): AsyncGenerator<TarWalkEntry> {
  if (includeRootName !== null) {
    try {
      const rootStat = lstatSync(rootReal);
      if (rootStat.isDirectory() && !rootStat.isSymbolicLink()) {
        yield { absPath: rootReal, relPath: includeRootName, stats: rootStat, kind: 'directory' };
      }
    } catch {
      // Root vanished; nothing to pack.
    }
  }
  const stack: Array<{ readonly absDir: string; readonly relDir: string }> = [
    { absDir: rootReal, relDir: relativeDir }
  ];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const names = listChildren(current.absDir);
    const subdirs: Array<{ readonly absDir: string; readonly relDir: string }> = [];
    for (const name of names) {
      if (isForbiddenArchiveSegment(name)) continue;
      const absPath = path.join(current.absDir, name);
      let stats: Stats;
      try {
        stats = lstatSync(absPath);
      } catch {
        continue;
      }
      if (stats.isSymbolicLink()) continue;
      const relPath = current.relDir === '' ? name : `${current.relDir}/${name}`;
      if (stats.isDirectory()) {
        yield { absPath, relPath, stats, kind: 'directory' };
        subdirs.push({ absDir: absPath, relDir: relPath });
      } else if (stats.isFile()) {
        yield { absPath, relPath, stats, kind: 'file' };
      }
    }
    // Depth-first deterministic order: push reversed so first child pops first.
    for (let i = subdirs.length - 1; i >= 0; i -= 1) stack.push(subdirs[i]!);
  }
}

async function* tarGenerator(rootReal: string, options: TarPackOptions): AsyncGenerator<Buffer> {
  const includeRoot = options.includeRoot !== false;
  const rootName = path.basename(rootReal) || 'folder';
  let lastDirName: string | null = null;
  for await (const entry of walkEntries(rootReal, includeRoot ? rootName : '', includeRoot ? rootName : null)) {
    if (entry.kind === 'directory') {
      const dirName = entry.relPath.endsWith('/') ? entry.relPath : `${entry.relPath}/`;
      lastDirName = dirName;
      const mtimeSeconds = options.mtime ?? Math.floor(entry.stats.mtimeMs / 1000);
      if (Buffer.byteLength(dirName, 'utf8') > 100 && splitUstarPath(dirName) === null) {
        for (const block of buildLongNameBlocks(dirName, mtimeSeconds)) yield block;
      }
      yield buildHeader({
        fullName: dirName,
        typeflag: '5',
        size: 0,
        mode: 0o755,
        mtimeSeconds
      });
      continue;
    }

    let fd: number | undefined;
    let stream: Readable | undefined;
    try {
      fd = openSync(
        entry.absPath,
        fsConstants.O_RDONLY |
          (typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0) |
          fsConstants.O_NOFOLLOW
      );
      const stats = fstatSync(fd);
      if (!stats.isFile()) {
        closeSync(fd);
        fd = undefined;
        continue;
      }
      const mtimeSeconds = options.mtime ?? Math.floor(stats.mtimeMs / 1000);
      if (Buffer.byteLength(entry.relPath, 'utf8') > 100 && splitUstarPath(entry.relPath) === null) {
        for (const block of buildLongNameBlocks(entry.relPath, mtimeSeconds)) yield block;
      }
      yield buildHeader({
        fullName: entry.relPath,
        typeflag: '0',
        size: stats.size,
        mode: 0o644,
        mtimeSeconds
      });
      if (stats.size > 0) {
        const ownedFd = fd;
        fd = undefined;
        stream = createReadStream('', {
          fd: ownedFd,
          autoClose: true,
          highWaterMark: COPY_CHUNK_BYTES
        });
        let sent = 0;
        for await (const raw of stream) {
          if (sent >= stats.size) break;
          const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
          const take = chunk.subarray(0, Math.min(chunk.length, stats.size - sent));
          if (take.length > 0) {
            sent += take.length;
            yield take;
          }
        }
        let missing = Math.max(0, stats.size - sent);
        while (missing > 0) {
          const step = Math.min(missing, COPY_CHUNK_BYTES);
          yield Buffer.alloc(step, 0);
          missing -= step;
        }
        const pad = padLength(stats.size);
        if (pad > 0) yield Buffer.alloc(pad, 0);
      }
    } catch {
      // Skip unreadable file entries rather than corrupting the archive mid-stream.
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close failure.
        }
      }
      if (stream !== undefined && !stream.destroyed) {
        stream.destroy();
      }
    }
  }
  void lastDirName;
  yield Buffer.alloc(TAR_BLOCK_SIZE * 2, 0);
}

function waitForWritable(stream: Writable): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      stream.off('drain', done);
      stream.off('close', done);
      stream.off('error', done);
      resolve();
    };
    stream.once('drain', done);
    stream.once('close', done);
    stream.once('error', done);
  });
}

/**
 * Single-pass POSIX ustar `.tar.gz` stream of a directory. Skips symlinks,
 * special files, `.git`, and `.ssh` entries. Never writes a temporary archive.
 */
export function createTarGzStream(rootDir: string, options: TarPackOptions = {}): Readable {
  const rootReal = realpathSync(rootDir);
  const gzip = createGzip();
  let aborted = false;
  gzip.once('close', () => {
    aborted = true;
  });
  void (async () => {
    try {
      for await (const chunk of tarGenerator(rootReal, options)) {
        if (aborted || gzip.destroyed) return;
        if (!gzip.write(chunk)) {
          await waitForWritable(gzip);
        }
      }
      if (!aborted && !gzip.destroyed) gzip.end();
    } catch (error) {
      if (!gzip.destroyed) {
        gzip.destroy(error instanceof Error ? error : new Error(String(error)));
      }
    }
  })();
  return gzip;
}

function parseOctalField(field: Buffer): number | null {
  let text = field.toString('ascii');
  const nul = text.indexOf('\0');
  if (nul >= 0) text = text.slice(0, nul);
  text = text.trim();
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) return null;
  const value = Number.parseInt(text, 8);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function isZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < block.length; i += 1) {
    if (block[i] !== 0) return false;
  }
  return true;
}

function readCString(buf: Buffer, maxLength: number): string {
  const slice = buf.subarray(0, maxLength);
  const nul = slice.indexOf(0);
  const end = nul >= 0 ? nul : slice.length;
  return slice.subarray(0, end).toString('utf8');
}

function validateArchiveEntryPath(rawName: string): {
  readonly segments: string[];
  readonly normalizedPath: string;
} {
  if (rawName === '' || rawName.includes('\0')) {
    throw new PeerTransferError(400, 'invalid_tar_entry', 'Tar entry has an empty or invalid name.');
  }
  if (rawName.startsWith('/') || rawName.includes('\\')) {
    throw new PeerTransferError(400, 'invalid_tar_entry', 'Tar entry uses an absolute or unsafe path.');
  }
  if (/^[A-Za-z]:/.test(rawName)) {
    throw new PeerTransferError(400, 'invalid_tar_entry', 'Tar entry uses an absolute drive path.');
  }
  if (rawName.length > MAX_ENTRY_PATH_LENGTH) {
    throw new PeerTransferError(400, 'invalid_tar_entry', 'Tar entry path is too long.');
  }
  const trimmed = rawName.replace(/\/+$/, '');
  if (trimmed === '') {
    throw new PeerTransferError(400, 'invalid_tar_entry', 'Tar entry has an empty name.');
  }
  const segments = trimmed.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new PeerTransferError(
        400,
        'invalid_tar_entry',
        'Tar entry contains a traversal or dot segment.'
      );
    }
    if (isForbiddenArchiveSegment(segment)) {
      throw new PeerTransferError(
        400,
        'invalid_tar_entry',
        'Tar entry targets a protected directory (.git/.ssh).'
      );
    }
  }
  return { segments, normalizedPath: segments.join('/') };
}

function isWithinRoot(rootReal: string, candidate: string): boolean {
  const prefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
  return candidate === rootReal || candidate.startsWith(prefix);
}

function ensureDirectoryInside(rootReal: string, segments: readonly string[]): string {
  let cursor = rootReal;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    let stat;
    try {
      stat = lstatSync(cursor);
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') throw error;
      mkdirSync(cursor, { mode: 0o700 });
      stat = lstatSync(cursor);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new PeerTransferError(
        400,
        'invalid_tar_entry',
        'Tar extraction destination contains a symlink or non-directory.'
      );
    }
    const real = realpathSync(cursor);
    if (!isWithinRoot(rootReal, real)) {
      throw new PeerTransferError(400, 'invalid_tar_entry', 'Tar entry escaped destination root.');
    }
    cursor = real;
  }
  return cursor;
}

export interface ExtractTarGzInput {
  readonly stream: AsyncIterable<Uint8Array>;
  /** Must be a fresh, dedicated staging directory owned by the caller. */
  readonly destinationDir: string;
}

export interface ExtractTarGzResult {
  readonly archiveBytes: number;
  readonly sha256: string;
  readonly extractedBytes: number;
  readonly entryCount: number;
}

/**
 * Single-pass, fail-closed streaming extractor for POSIX ustar `.tar.gz`.
 * Rejects absolute paths, `..`, `.git`/`.ssh`, symlinks, hardlinks, devices,
 * PAX headers, duplicate entries and traversal via symlinked ancestors.
 */
export async function extractTarGzToDirectory(
  input: ExtractTarGzInput
): Promise<ExtractTarGzResult> {
  mkdirSync(input.destinationDir, { recursive: true, mode: 0o700 });
  const destStat = lstatSync(input.destinationDir);
  if (destStat.isSymbolicLink() || !destStat.isDirectory()) {
    throw new PeerTransferError(400, 'invalid_tar_entry', 'Extraction staging directory is invalid.');
  }
  const destRoot = realpathSync(input.destinationDir);

  const hash = createHash('sha256');
  let archiveBytes = 0;
  async function* tapCompressed(): AsyncGenerator<Buffer> {
    for await (const raw of input.stream) {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      if (buf.byteLength === 0) continue;
      archiveBytes += buf.byteLength;
      hash.update(buf);
      yield buf;
    }
  }

  const source = Readable.from(tapCompressed());
  const gunzip = createGunzip();
  source.once('error', (error) => {
    if (!gunzip.destroyed) gunzip.destroy(error);
  });
  gunzip.once('error', () => {
    if (!source.destroyed) source.destroy();
  });
  source.pipe(gunzip);
  const iterator = gunzip[Symbol.asyncIterator]();
  let buffer: Buffer = Buffer.alloc(0);

  const pull = async (): Promise<Buffer | null> => {
    const next = await iterator.next();
    if (next.done) return null;
    const value = next.value as Buffer | Uint8Array | string;
    return Buffer.isBuffer(value) ? value : Buffer.from(value);
  };

  const readExact = async (length: number): Promise<Buffer | null> => {
    while (buffer.byteLength < length) {
      const chunk = await pull();
      if (chunk === null) return null;
      if (chunk.byteLength === 0) continue;
      buffer = buffer.byteLength === 0 ? chunk : Buffer.concat([buffer, chunk]);
    }
    const out = buffer.subarray(0, length);
    buffer = buffer.subarray(length);
    return out;
  };

  const readSome = async (max: number): Promise<Buffer | null> => {
    if (buffer.byteLength > 0) {
      const take = Math.min(max, buffer.byteLength);
      const out = buffer.subarray(0, take);
      buffer = buffer.subarray(take);
      return out;
    }
    const chunk = await pull();
    if (chunk === null) return null;
    if (chunk.byteLength === 0) return Buffer.alloc(0);
    if (chunk.byteLength > max) {
      buffer = chunk.subarray(max);
      return chunk.subarray(0, max);
    }
    return chunk;
  };

  let pendingLongName: string | null = null;
  let entryCount = 0;
  let extractedBytes = 0;
  let sawEnd = false;

  try {
    for (;;) {
      const header = await readExact(TAR_BLOCK_SIZE);
      if (header === null) {
        if (buffer.byteLength > 0) {
          throw new PeerTransferError(400, 'invalid_tar_entry', 'Truncated tar header.');
        }
        break;
      }
      if (isZeroBlock(header)) {
        sawEnd = true;
        // Drain the remaining compressed stream so archive hash covers all bytes.
        try {
          for (;;) {
            const tail = await iterator.next();
            if (tail.done) break;
          }
        } catch {
          // Ignore trailing drain errors after a valid end marker.
        }
        break;
      }

      const storedChecksum = parseOctalField(header.subarray(148, 156));
      if (storedChecksum === null) {
        throw new PeerTransferError(400, 'invalid_tar_entry', 'Tar header checksum is invalid.');
      }
      let computed = 0;
      for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
        computed += i >= 148 && i < 156 ? 0x20 : header[i]!;
      }
      if (computed !== storedChecksum) {
        throw new PeerTransferError(400, 'invalid_tar_entry', 'Tar header checksum mismatch.');
      }

      const typeFlagByte = header[156]!;
      const typeFlag = typeFlagByte === 0 ? '0' : String.fromCharCode(typeFlagByte);
      const size = parseOctalField(header.subarray(124, 136));
      if (size === null) {
        throw new PeerTransferError(400, 'invalid_tar_entry', 'Tar entry size is invalid.');
      }
      const pad = padLength(size);

      if (typeFlag === 'L') {
        if (pendingLongName !== null) {
          throw new PeerTransferError(400, 'invalid_tar_entry', 'Nested GNU longname entries are invalid.');
        }
        if (size <= 0 || size > MAX_LONG_NAME_BYTES) {
          throw new PeerTransferError(400, 'invalid_tar_entry', 'GNU longname entry size is invalid.');
        }
        const nameBytes = await readExact(size);
        if (nameBytes === null) {
          throw new PeerTransferError(400, 'invalid_tar_entry', 'Truncated GNU longname entry.');
        }
        if (pad > 0) {
          const padBytes = await readExact(pad);
          if (padBytes === null) {
            throw new PeerTransferError(400, 'invalid_tar_entry', 'Truncated tar padding.');
          }
        }
        let nameText = nameBytes.toString('utf8');
        const nul = nameText.indexOf('\0');
        if (nul >= 0) nameText = nameText.slice(0, nul);
        pendingLongName = nameText;
        continue;
      }

      if (typeFlag !== '0' && typeFlag !== '5') {
        const label =
          typeFlag === '2'
            ? 'symlink'
            : typeFlag === '1'
              ? 'hardlink'
              : typeFlag === 'x' || typeFlag === 'g'
                ? 'pax'
                : `type '${typeFlag}'`;
        throw new PeerTransferError(
          400,
          'invalid_tar_entry',
          `Tar ${label} entries are not permitted.`
        );
      }

      const rawName =
        pendingLongName ??
        (() => {
          const name = readCString(header, 100);
          const prefix = readCString(header.subarray(345, 500), 155);
          return prefix !== '' ? `${prefix}/${name}` : name;
        })();
      pendingLongName = null;

      const { segments, normalizedPath } = validateArchiveEntryPath(rawName);

      if (typeFlag === '5') {
        if (size !== 0) {
          throw new PeerTransferError(400, 'invalid_tar_entry', 'Tar directory entry must be empty.');
        }
        ensureDirectoryInside(destRoot, segments);
        entryCount += 1;
        continue;
      }

      // Regular file: reject duplicate entries (e.g. second entry overwriting the first).
      const parent = ensureDirectoryInside(destRoot, segments.slice(0, -1));
      const fileName = segments[segments.length - 1]!;
      const destPath = path.join(parent, fileName);
      if (!isWithinRoot(destRoot, destPath)) {
        throw new PeerTransferError(400, 'invalid_tar_entry', 'Tar entry escaped destination root.');
      }
      let existing;
      try {
        existing = lstatSync(destPath);
      } catch (error) {
        if ((error as { code?: string }).code !== 'ENOENT') throw error;
        existing = undefined;
      }
      if (existing !== undefined) {
        throw new PeerTransferError(
          400,
          'invalid_tar_entry',
          `Duplicate or conflicting tar entry '${normalizedPath}'.`
        );
      }

      let handle: FileHandle | undefined;
      try {
        handle = await openFile(
          destPath,
          fsConstants.O_WRONLY |
            fsConstants.O_CREAT |
            fsConstants.O_EXCL |
            fsConstants.O_NOFOLLOW,
          0o600
        );
        let remaining = size;
        while (remaining > 0) {
          const chunk = await readSome(Math.min(remaining, COPY_CHUNK_BYTES));
          if (chunk === null) {
            throw new PeerTransferError(400, 'invalid_tar_entry', 'Truncated tar entry payload.');
          }
          if (chunk.byteLength === 0) continue;
          let written = 0;
          while (written < chunk.byteLength) {
            const res = await handle.write(chunk, written, chunk.byteLength - written);
            if (res.bytesWritten <= 0) {
              throw new PeerTransferError(400, 'invalid_tar_entry', 'Failed to write extracted file.');
            }
            written += res.bytesWritten;
          }
          remaining -= chunk.byteLength;
          extractedBytes += chunk.byteLength;
        }
        if (pad > 0) {
          const padBytes = await readExact(pad);
          if (padBytes === null) {
            throw new PeerTransferError(400, 'invalid_tar_entry', 'Truncated tar padding.');
          }
        }
        await handle.sync();
        await handle.close();
        handle = undefined;
        entryCount += 1;
      } finally {
        if (handle !== undefined) {
          try {
            await handle.close();
          } catch {
            // Ignore close failure.
          }
        }
      }
    }
  } finally {
    try {
      await iterator.return?.();
    } catch {
      // Ignore iterator return errors.
    }
    if (!source.destroyed) source.destroy();
    if (!gunzip.destroyed) gunzip.destroy();
  }

  void sawEnd;
  return {
    archiveBytes,
    sha256: hash.digest('hex'),
    extractedBytes,
    entryCount
  };
}
