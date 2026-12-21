import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';

const BLOCK_SIZE = 512;
const ZERO_BLOCK = Buffer.alloc(BLOCK_SIZE, 0);

export class TarSecurityError extends Error {
  readonly code: string;
  constructor(message: string, code = 'unsafe_tar_entry') {
    super(message);
    this.name = 'TarSecurityError';
    this.code = code;
  }
}

function writeString(buffer: Buffer, offset: number, length: number, value: string): void {
  const bytes = Buffer.from(value, 'utf8');
  const slice = bytes.length > length ? bytes.subarray(0, length) : bytes;
  slice.copy(buffer, offset, 0, Math.min(slice.length, length));
}

function splitTarName(fullPath: string): { readonly name: string; readonly prefix: string } {
  const clean = fullPath.replace(/^\/+/, '');
  const bytes = Buffer.from(clean, 'utf8');
  if (bytes.length <= 100) return { name: clean, prefix: '' };
  const parts = clean.split('/');
  for (let index = parts.length - 1; index > 0; index -= 1) {
    const prefix = parts.slice(0, index).join('/');
    const name = parts.slice(index).join('/');
    if (
      Buffer.byteLength(prefix, 'utf8') <= 155 &&
      Buffer.byteLength(name, 'utf8') <= 100 &&
      Buffer.byteLength(name, 'utf8') > 0
    ) {
      return { name, prefix };
    }
  }
  throw new TarSecurityError(`Tar path too long: ${clean.length}`, 'tar_path_too_long');
}

function buildUstarHeader(input: {
  readonly archivePath: string;
  readonly size: number;
  readonly mode: number;
  readonly mtimeMs: number;
  readonly typeflag: '0' | '5';
}): Buffer {
  const header = Buffer.alloc(BLOCK_SIZE, 0);
  const parts = splitTarName(input.archivePath);
  writeString(header, 0, 100, parts.name);
  writeString(header, 100, 8, `${input.mode.toString(8).padStart(7, '0')}\0`);
  writeString(header, 108, 8, '0000000\0');
  writeString(header, 116, 8, '0000000\0');
  writeString(header, 124, 12, `${input.size.toString(8).padStart(11, '0')}\0`);
  const mtime = Math.max(0, Math.floor(input.mtimeMs / 1000));
  writeString(header, 136, 12, `${mtime.toString(8).padStart(11, '0')}\0`);
  header.fill(0x20, 148, 156);
  writeString(header, 156, 1, input.typeflag);
  writeString(header, 257, 6, 'ustar\0');
  writeString(header, 263, 2, '00');
  writeString(header, 265, 32, 'sidera');
  writeString(header, 297, 32, 'sidera');
  writeString(header, 345, 155, parts.prefix);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  writeString(header, 148, 6, checksum.toString(8).padStart(6, '0'));
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

async function* walkArchiveEntries(
  rootDir: string,
  archiveRootName: string
): AsyncGenerator<{ readonly fullPath: string; readonly archivePath: string; readonly stat: fs.Stats }> {
  const rootStat = await fs.promises.lstat(rootDir);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new TarSecurityError('Archive root must be a real directory', 'invalid_archive_root');
  }
  const walk = async function* (
    currentDir: string,
    relativeDir: string
  ): AsyncGenerator<{
    readonly fullPath: string;
    readonly archivePath: string;
    readonly stat: fs.Stats;
  }> {
    const entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relative = relativeDir.length > 0 ? `${relativeDir}/${entry.name}` : entry.name;
      const archivePath = `${archiveRootName}/${relative}`;
      let stat: fs.Stats;
      try {
        stat = await fs.promises.lstat(fullPath);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        yield { fullPath, archivePath: `${archivePath}/`, stat };
        yield* walk(fullPath, relative);
      } else if (stat.isFile()) {
        yield { fullPath, archivePath, stat };
      }
    }
  };
  yield {
    fullPath: rootDir,
    archivePath: `${archiveRootName}/`,
    stat: rootStat
  };
  yield* walk(rootDir, '');
}

export function createTarArchiveStream(rootDir: string, archiveRootName: string): Readable {
  const rootName = archiveRootName.replace(/^\/+|\/+$/g, '') || 'archive';
  async function* generate(): AsyncGenerator<Buffer> {
    for await (const entry of walkArchiveEntries(rootDir, rootName)) {
      if (entry.stat.isDirectory()) {
        yield buildUstarHeader({
          archivePath: entry.archivePath.endsWith('/') ? entry.archivePath : `${entry.archivePath}/`,
          size: 0,
          mode: 0o755,
          mtimeMs: entry.stat.mtimeMs,
          typeflag: '5'
        });
        continue;
      }
      yield buildUstarHeader({
        archivePath: entry.archivePath,
        size: entry.stat.size,
        mode: 0o644,
        mtimeMs: entry.stat.mtimeMs,
        typeflag: '0'
      });
      let remaining = entry.stat.size;
      if (remaining > 0) {
        const handle = await fs.promises.open(entry.fullPath, 'r');
        try {
          const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, remaining));
          let position = 0;
          while (remaining > 0) {
            const length = Math.min(buffer.length, remaining);
            const result = await handle.read(buffer, 0, length, position);
            if (result.bytesRead <= 0) break;
            yield Buffer.from(buffer.subarray(0, result.bytesRead));
            position += result.bytesRead;
            remaining -= result.bytesRead;
          }
        } finally {
          await handle.close();
        }
      }
      if (remaining > 0) {
        // Source file shrank during streaming; pad to the declared size with zeros.
        while (remaining > 0) {
          const padLength = Math.min(remaining, 64 * 1024);
          yield Buffer.alloc(padLength, 0);
          remaining -= padLength;
        }
      }
      const mod = entry.stat.size % BLOCK_SIZE;
      if (mod !== 0) yield Buffer.alloc(BLOCK_SIZE - mod, 0);
    }
    yield ZERO_BLOCK;
    yield ZERO_BLOCK;
  }
  return Readable.from(generate());
}

export function createTarGzipStream(rootDir: string, archiveRootName: string): Readable {
  const source = createTarArchiveStream(rootDir, archiveRootName);
  const gzip = zlib.createGzip();
  source.on('error', (err) => gzip.destroy(err));
  source.pipe(gzip);
  return gzip;
}

class StreamByteReader {
  private readonly iterator: AsyncIterator<Buffer>;
  private buffer: Buffer = Buffer.alloc(0);
  private ended = false;

  constructor(source: AsyncIterable<Buffer | Uint8Array | string>) {
    this.iterator = source[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  }

  async readExact(length: number): Promise<Buffer | null> {
    if (length === 0) return Buffer.alloc(0);
    while (this.buffer.length < length) {
      if (this.ended) return null;
      const next = await this.iterator.next();
      if (next.done) {
        this.ended = true;
        break;
      }
      const value = next.value;
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value as Uint8Array);
      this.buffer = this.buffer.length > 0 ? Buffer.concat([this.buffer, chunk]) : chunk;
    }
    if (this.buffer.length < length) return null;
    const result = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(length);
    return result;
  }

  async readAtMost(maxLength: number): Promise<Buffer | null> {
    if (maxLength <= 0) return Buffer.alloc(0);
    if (this.buffer.length === 0) {
      if (this.ended) return null;
      const next = await this.iterator.next();
      if (next.done) {
        this.ended = true;
        return null;
      }
      const value = next.value;
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value as Uint8Array);
      this.buffer = chunk;
    }
    const length = Math.min(maxLength, this.buffer.length);
    const result = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(length);
    return result;
  }

  async close(): Promise<void> {
    try {
      await this.iterator.return?.();
    } catch {
      // Best-effort source cleanup.
    }
  }
}

function readTarString(buffer: Buffer, offset: number, length: number): string {
  const slice = buffer.subarray(offset, offset + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8').trim();
}

function parseOctal(buffer: Buffer, offset: number, length: number): number {
  const raw = readTarString(buffer, offset, length).replace(/\0/g, '').trim();
  if (raw.length === 0) return 0;
  const parsed = Number.parseInt(raw, 8);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function verifyHeaderChecksum(header: Buffer): boolean {
  const stored = parseOctal(header, 148, 8);
  if (!Number.isFinite(stored) || stored <= 0) return false;
  let sum = 0;
  for (let index = 0; index < BLOCK_SIZE; index += 1) {
    sum += index >= 148 && index < 156 ? 0x20 : header[index]!;
  }
  return sum === stored;
}

function normalizeArchiveEntryPath(rawPath: string): string {
  if (rawPath.includes('\0')) throw new TarSecurityError('Tar entry contains NUL byte');
  const posix = rawPath.replace(/\\/g, '/');
  if (posix.startsWith('/') || /^[A-Za-z]:/.test(posix)) {
    throw new TarSecurityError(`Tar entry uses absolute path: ${rawPath}`);
  }
  const segments: string[] = [];
  for (const part of posix.split('/')) {
    if (part.length === 0 || part === '.') continue;
    if (part === '..') throw new TarSecurityError(`Tar entry escapes destination: ${rawPath}`);
    segments.push(part);
  }
  return segments.join('/');
}

function ensureSafeParent(destRootReal: string, relativePath: string): string {
  const resolved = path.resolve(destRootReal, ...relativePath.split('/'));
  if (resolved !== destRootReal && !resolved.startsWith(`${destRootReal}${path.sep}`)) {
    throw new TarSecurityError('Tar entry escapes destination directory');
  }
  return resolved;
}

export interface ExtractTarResult {
  readonly entries: number;
  readonly bytes: number;
  readonly files: readonly string[];
}

export async function extractTarStream(
  source: AsyncIterable<Buffer | Uint8Array | string>,
  destinationDir: string
): Promise<ExtractTarResult> {
  fs.mkdirSync(destinationDir, { recursive: true, mode: 0o700 });
  const destRootReal = fs.realpathSync(destinationDir);
  const reader = new StreamByteReader(source);
  const files: string[] = [];
  let entries = 0;
  let totalBytes = 0;
  let zeroBlocks = 0;
  try {
    while (true) {
      const header = await reader.readExact(BLOCK_SIZE);
      if (header === null) break;
      if (header.every((byte) => byte === 0)) {
        zeroBlocks += 1;
        if (zeroBlocks >= 2) break;
        continue;
      }
      zeroBlocks = 0;
      if (!verifyHeaderChecksum(header)) {
        throw new TarSecurityError('Tar header checksum mismatch', 'invalid_tar_header');
      }
      const name = readTarString(header, 0, 100);
      const prefix = readTarString(header, 345, 155);
      const rawPath = prefix.length > 0 ? `${prefix}/${name}` : name;
      const relative = normalizeArchiveEntryPath(rawPath);
      const typeflag = String.fromCharCode(header[156] ?? 0x30);
      const size = parseOctal(header, 124, 12);
      if (size < 0 || !Number.isFinite(size)) {
        throw new TarSecurityError('Tar entry has invalid size', 'invalid_tar_header');
      }
      const paddedSize = Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE;
      if (typeflag === '2' || typeflag === '1') {
        throw new TarSecurityError(
          `Tar entry type ${typeflag === '2' ? 'symlink' : 'hardlink'} is forbidden: ${relative}`,
          'tar_link_forbidden'
        );
      }
      if (typeflag === '5') {
        if (relative.length > 0) {
          const target = ensureSafeParent(destRootReal, relative);
          fs.mkdirSync(target, { recursive: true });
        }
        entries += 1;
        continue;
      }
      if (typeflag !== '0' && typeflag !== '\0') {
        // Skip non-file metadata entries safely while draining their payload.
        let remaining = paddedSize;
        while (remaining > 0) {
          const chunk = await reader.readAtMost(Math.min(64 * 1024, remaining));
          if (chunk === null) throw new TarSecurityError('Truncated tar entry', 'invalid_tar');
          remaining -= chunk.length;
        }
        continue;
      }
      if (relative.length === 0) {
        throw new TarSecurityError('Tar file entry has empty path');
      }
      const target = ensureSafeParent(destRootReal, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      try {
        const existing = fs.lstatSync(target);
        if (existing.isSymbolicLink() || existing.isDirectory()) {
          throw new TarSecurityError(`Refusing to overwrite unsafe path: ${relative}`);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      let fd: number;
      try {
        fd = fs.openSync(
          target,
          fs.constants.O_WRONLY |
            fs.constants.O_CREAT |
            fs.constants.O_TRUNC |
            (fs.constants.O_NOFOLLOW ?? 0),
          0o644
        );
      } catch (err) {
        throw new TarSecurityError(
          `Cannot open extracted file safely: ${relative}`,
          'tar_extract_failed'
        );
      }
      try {
        let remaining = size;
        while (remaining > 0) {
          const chunk = await reader.readAtMost(Math.min(64 * 1024, remaining));
          if (chunk === null) {
            throw new TarSecurityError('Truncated tar file payload', 'invalid_tar');
          }
          fs.writeSync(fd, chunk, 0, chunk.length);
          remaining -= chunk.length;
          totalBytes += chunk.length;
        }
      } finally {
        fs.closeSync(fd);
      }
      let padding = paddedSize - size;
      while (padding > 0) {
        const chunk = await reader.readAtMost(Math.min(64 * 1024, padding));
        if (chunk === null) {
          throw new TarSecurityError('Truncated tar padding', 'invalid_tar');
        }
        padding -= chunk.length;
      }
      entries += 1;
      files.push(relative);
    }
  } finally {
    await reader.close();
  }
  return { entries, bytes: totalBytes, files };
}

export const TAR_BLOCK_SIZE = BLOCK_SIZE;
