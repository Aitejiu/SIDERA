import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  createReadStream,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  unlinkSync
} from 'node:fs';
import { open as openFile, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';

import type { ChatModule } from '@sidera/chat';

import {
  WorkspaceInspectorError,
  resolveChatAuthorizedTarget,
  verifyResolvedChatTargetIdentity,
  type PinnedAuthorizedRoot,
  type WorkspaceAuthorizedRoots
} from '../workspace-inspector.js';
import type { WorkspaceRootRegistry } from '../workspace-root-registry.js';
import { PeerTransferError } from './join-codec.js';

export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const UPLOAD_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
export const MAX_FILENAME_LENGTH = 255;
export const DEFAULT_UPLOAD_FOLDER = '.sidera-uploads';
export const DEFAULT_UPLOAD_IDLE_TIMEOUT_MS = 15_000;

export type UploadKind = 'image' | 'document' | 'text' | 'archive' | 'binary';

export interface StreamingUploadDeps {
  readonly dataDir: string;
  readonly chat: ChatModule;
  readonly workspaceRoots: WorkspaceRootRegistry;
}

export interface WorkspaceUploadDto {
  readonly uploadId: string;
  readonly chatId: string;
  readonly filename: string;
  readonly savedPath: string;
  readonly relativePath: string | null;
  readonly inWorkspace: boolean;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly mimeType: string;
  readonly kind: UploadKind;
  readonly downloadPath: string;
}

export interface ReceiveWorkspaceUploadInput {
  readonly chatId: string;
  readonly rawFilenameHeader: string | undefined;
  readonly clientMime?: string | undefined;
  readonly rawTargetSubdir?: unknown;
  readonly overwrite: boolean;
  readonly stream: AsyncIterable<Uint8Array>;
  readonly contentLength?: number | undefined;
  readonly expectedBytes?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly chunkIdleTimeoutMs?: number | undefined;
}

export interface ResolvedDownloadFile {
  readonly kind: 'file';
  readonly filePath: string;
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly inlineAllowed: boolean;
}

export interface ResolvedDownloadDirectory {
  readonly kind: 'directory';
  readonly dirPath: string;
  readonly dirName: string;
}

export type ResolvedDownloadTarget = ResolvedDownloadFile | ResolvedDownloadDirectory;

const IMAGE_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'webp',
  'gif',
  'heic',
  'heif',
  'avif',
  'bmp',
  'tif',
  'tiff',
  'ico'
]);
const DOCUMENT_EXTENSIONS = new Set([
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'pages',
  'numbers',
  'key',
  'odt',
  'ods',
  'odp',
  'rtf',
  'epub'
]);
const TEXT_EXTENSIONS = new Set([
  'txt',
  'md',
  'markdown',
  'csv',
  'tsv',
  'json',
  'yaml',
  'yml',
  'toml',
  'ini',
  'xml',
  'html',
  'htm',
  'css',
  'js',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'jsx',
  'py',
  'rb',
  'go',
  'rs',
  'java',
  'c',
  'h',
  'cc',
  'cpp',
  'hpp',
  'sh',
  'bash',
  'zsh',
  'log',
  'sql',
  'graphql',
  'vue',
  'svelte'
]);
const ARCHIVE_EXTENSIONS = new Set([
  'zip',
  'tar',
  'gz',
  'tgz',
  'bz2',
  'xz',
  '7z',
  'rar'
]);

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  heic: 'image/heic',
  heif: 'image/heif',
  avif: 'image/avif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  csv: 'text/csv',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  markdown: 'text/markdown; charset=utf-8',
  json: 'application/json',
  xml: 'application/xml',
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  yaml: 'text/yaml; charset=utf-8',
  yml: 'text/yaml; charset=utf-8',
  zip: 'application/zip',
  tar: 'application/x-tar',
  gz: 'application/gzip',
  tgz: 'application/gzip',
  bz2: 'application/x-bzip2',
  xz: 'application/x-xz',
  '7z': 'application/x-7z-compressed',
  rar: 'application/vnd.rar'
};

export function formatUtcDate(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

export function assertValidChatId(chatId: unknown): string {
  if (typeof chatId !== 'string' || !UUID_PATTERN.test(chatId)) {
    throw new PeerTransferError(400, 'invalid_request', "'chatId' must be a UUID.");
  }
  return chatId;
}

export function validatePlainFilename(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new PeerTransferError(400, 'invalid_filename', 'Filename must be a string.');
  }
  const trimmed = raw.trim();
  if (
    trimmed.length < 1 ||
    trimmed.length > MAX_FILENAME_LENGTH ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0') ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    throw new PeerTransferError(
      400,
      'invalid_filename',
      'Filename must be a plain name without path separators or traversal.'
    );
  }
  return trimmed;
}

export function decodeFilenameHeader(raw: string | undefined): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new PeerTransferError(400, 'invalid_filename', "'X-Filename' header is required.");
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw.trim());
  } catch {
    throw new PeerTransferError(
      400,
      'invalid_filename',
      "'X-Filename' must be valid percent-encoded UTF-8."
    );
  }
  return validatePlainFilename(decoded);
}

export function isForbiddenPathSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  return lower === '.git' || lower === '.ssh';
}

export function parseSafeRelativePath(
  raw: string,
  options: { readonly code?: string; readonly allowEmpty?: boolean } = {}
): string[] {
  const code = options.code ?? 'invalid_upload_path';
  if (typeof raw !== 'string') {
    throw new PeerTransferError(400, code, 'Path must be a string.');
  }
  if (raw === '') {
    if (options.allowEmpty === true) return [];
    throw new PeerTransferError(400, code, 'Path must not be empty.');
  }
  if (raw.includes('\0') || raw.includes('\\') || raw.startsWith('/')) {
    throw new PeerTransferError(
      400,
      code,
      'Path must be a relative POSIX path without backslashes or NUL bytes.'
    );
  }
  const segments = raw.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new PeerTransferError(400, code, 'Path contains an invalid or traversal segment.');
    }
    if (isForbiddenPathSegment(segment)) {
      throw new PeerTransferError(
        403,
        'project_not_authorized',
        'Paths inside .git or .ssh are not permitted.'
      );
    }
  }
  return segments;
}

export function isWithinDirectoryRoot(rootReal: string, candidate: string): boolean {
  const prefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
  return candidate === rootReal || candidate.startsWith(prefix);
}

export function resolveRealPathLoose(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const tail: string[] = [];
  let cursor = resolved;
  for (;;) {
    try {
      const real = realpathSync(cursor);
      return tail.length === 0 ? real : path.join(real, ...tail.reverse());
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

export function isInsideServerDataDir(dataDir: string, candidate: string): boolean {
  const dataRoot = resolveRealPathLoose(dataDir);
  const candidateReal = resolveRealPathLoose(candidate);
  return isWithinDirectoryRoot(dataRoot, candidateReal);
}

export function assertNotInsideServerDataDir(
  dataDir: string,
  candidate: string,
  allowedRoot?: string
): void {
  const dataRoot = resolveRealPathLoose(dataDir);
  const candidateReal = resolveRealPathLoose(candidate);
  if (!isWithinDirectoryRoot(dataRoot, candidateReal)) return;
  if (allowedRoot !== undefined) {
    const allowedReal = resolveRealPathLoose(allowedRoot);
    if (isWithinDirectoryRoot(allowedReal, candidateReal)) return;
  }
  throw new PeerTransferError(
    403,
    'project_not_authorized',
    'Access to the server data directory is not permitted.'
  );
}

export function assertSegmentsAllowed(
  segments: readonly string[],
  code = 'invalid_upload_path'
): void {
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new PeerTransferError(400, code, 'Path contains an invalid segment.');
    }
    if (isForbiddenPathSegment(segment)) {
      throw new PeerTransferError(
        403,
        'project_not_authorized',
        'Paths inside .git or .ssh are not permitted.'
      );
    }
  }
}

/**
 * Walks/creates a directory chain strictly inside `rootReal`, refusing any
 * symlink or non-directory ancestor and verifying every step via `realpath`.
 */
export function ensureSafeDirectoryChain(
  rootReal: string,
  segments: readonly string[],
  options: { readonly create?: boolean; readonly mode?: number } = {}
): string {
  assertSegmentsAllowed(segments);
  let cursor = rootReal;
  for (const segment of segments) {
    const next = path.join(cursor, segment);
    let stat;
    try {
      stat = lstatSync(next);
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT' || options.create !== true) {
        const code = (error as { code?: string }).code;
        if (code === 'ENOENT') {
          throw new PeerTransferError(
            404,
            'workspace_path_not_found',
            'Target directory does not exist inside the workspace.'
          );
        }
        throw error;
      }
      mkdirSync(next, { mode: options.mode ?? 0o700 });
      stat = lstatSync(next);
    }
    if (stat.isSymbolicLink()) {
      throw new PeerTransferError(
        403,
        'project_not_authorized',
        'Symbolic links are not permitted in upload or download paths.'
      );
    }
    if (!stat.isDirectory()) {
      throw new PeerTransferError(
        400,
        'invalid_upload_path',
        'A path segment is not a directory.'
      );
    }
    const real = realpathSync(next);
    if (!isWithinDirectoryRoot(rootReal, real)) {
      throw new PeerTransferError(
        403,
        'project_not_authorized',
        'Path escapes the authorized root directory.'
      );
    }
    cursor = real;
  }
  return cursor;
}

function mapWorkspaceError(error: unknown): never {
  if (error instanceof PeerTransferError) throw error;
  if (error instanceof WorkspaceInspectorError) {
    if (error.code === 'project_not_authorized') {
      throw new PeerTransferError(403, 'project_not_authorized', error.message);
    }
    if (error.code === 'workspace_symlink_refused') {
      throw new PeerTransferError(403, 'project_not_authorized', error.message);
    }
    if (error.code === 'workspace_path_not_found') {
      throw new PeerTransferError(404, 'workspace_path_not_found', error.message);
    }
    if (error.code === 'workspace_no_directory') {
      throw new PeerTransferError(409, 'workspace_no_directory', error.message);
    }
    if (error.status === 403) {
      throw new PeerTransferError(403, 'project_not_authorized', error.message);
    }
    throw new PeerTransferError(
      error.status >= 400 && error.status < 500 ? error.status : 400,
      error.code === 'workspace_path_invalid' ? 'invalid_upload_path' : error.code,
      error.message
    );
  }
  const code = (error as { code?: string }).code;
  if (code === 'chat_not_found') {
    throw new PeerTransferError(404, 'chat_not_found', 'Chat not found.');
  }
  if (code === 'ENOENT') {
    throw new PeerTransferError(
      404,
      'workspace_path_not_found',
      'Requested workspace path does not exist.'
    );
  }
  throw error;
}

export async function readChatSummary(deps: StreamingUploadDeps, chatId: string) {
  try {
    return await deps.chat.service.read(chatId);
  } catch (error) {
    mapWorkspaceError(error);
  }
}

export async function resolveChatWorkspaceRootForWrite(
  deps: StreamingUploadDeps,
  chatId: string
): Promise<string | null> {
  const summary = await readChatSummary(deps, chatId);
  if (summary.directory === undefined) return null;
  let target;
  try {
    target = await resolveChatAuthorizedTarget(
      deps.chat.service,
      chatId,
      undefined,
      deps.workspaceRoots.getAuthorizedRoots(),
      { requireFile: false }
    );
    verifyResolvedChatTargetIdentity(target);
  } catch (error) {
    mapWorkspaceError(error);
  }
  const rootReal = realpathSync(target.targetPath);
  const rootStat = lstatSync(rootReal);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new PeerTransferError(403, 'project_not_authorized', 'Workspace root is invalid.');
  }
  assertNotInsideServerDataDir(deps.dataDir, rootReal);
  return rootReal;
}

export function classifyUploadKind(filename: string): UploadKind {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.tar.gz')) return 'archive';
  const ext = path.posix.extname(lower).slice(1);
  if (IMAGE_EXTENSIONS.has(ext)) return 'image';
  if (DOCUMENT_EXTENSIONS.has(ext)) return 'document';
  if (TEXT_EXTENSIONS.has(ext)) return 'text';
  if (ARCHIVE_EXTENSIONS.has(ext)) return 'archive';
  return 'binary';
}

export function guessMimeType(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.tar.gz')) return 'application/gzip';
  const firstExt = lower.includes('.') ? lower.split('.').pop() ?? '' : '';
  const mapped = MIME_BY_EXTENSION[firstExt];
  if (mapped !== undefined) return mapped;
  if (classifyUploadKind(filename) === 'text') return 'text/plain; charset=utf-8';
  return 'application/octet-stream';
}

function normalizeClientMime(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const base = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (base === '' || base.length > 128) return undefined;
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(base)) return undefined;
  return base;
}

export function isSafeInlineImageMime(mime: string): boolean {
  const base = mime.split(';', 1)[0]!.trim().toLowerCase();
  return (
    base === 'image/png' ||
    base === 'image/jpeg' ||
    base === 'image/webp' ||
    base === 'image/gif'
  );
}

export function buildAttachmentDisposition(filename: string): string {
  const encoded = encodeURIComponent(filename);
  return `attachment; filename*=UTF-8''${encoded}`;
}

function buildDeduplicatedName(filename: string, attempt: number): string {
  if (attempt === 0) return filename;
  const parsed = path.posix.parse(filename);
  const suffix = `-${attempt}`;
  const maxStemLength = Math.max(1, MAX_FILENAME_LENGTH - parsed.ext.length - suffix.length);
  const stem = parsed.name.slice(0, maxStemLength);
  return `${stem}${suffix}${parsed.ext}`;
}

async function writeAll(handle: FileHandle, chunk: Buffer): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const res = await handle.write(chunk, offset, chunk.byteLength - offset);
    if (res.bytesWritten <= 0) {
      throw new PeerTransferError(500, 'upload_write_failed', 'Failed to write upload chunk.');
    }
    offset += res.bytesWritten;
  }
}

export async function receiveWorkspaceUpload(
  deps: StreamingUploadDeps,
  input: ReceiveWorkspaceUploadInput
): Promise<WorkspaceUploadDto> {
  const chatId = assertValidChatId(input.chatId);
  const filename = decodeFilenameHeader(input.rawFilenameHeader);
  const today = formatUtcDate();

  const summary = await readChatSummary(deps, chatId);
  const inWorkspace = summary.directory !== undefined;

  let targetDirReal: string;
  let workspaceRootReal: string | null = null;
  let relativeSegments: string[] = [];
  let chatUploadsRoot: string | null = null;

  if (inWorkspace) {
    workspaceRootReal = await resolveChatWorkspaceRootForWrite(deps, chatId);
    if (workspaceRootReal === null) {
      throw new PeerTransferError(403, 'project_not_authorized', 'Workspace root is unavailable.');
    }
    let subdirSegments: string[];
    if (input.rawTargetSubdir === undefined) {
      subdirSegments = [DEFAULT_UPLOAD_FOLDER, today];
    } else if (typeof input.rawTargetSubdir !== 'string') {
      throw new PeerTransferError(400, 'invalid_upload_path', "'targetSubdir' must be a string.");
    } else if (input.rawTargetSubdir === '') {
      subdirSegments = [];
    } else {
      subdirSegments = parseSafeRelativePath(input.rawTargetSubdir, {
        code: 'invalid_upload_path'
      });
    }
    targetDirReal = ensureSafeDirectoryChain(workspaceRootReal, subdirSegments, {
      create: true,
      mode: 0o700
    });
    assertNotInsideServerDataDir(deps.dataDir, targetDirReal);
    relativeSegments = subdirSegments;
  } else {
    const dataRoot = realpathSync(deps.dataDir);
    chatUploadsRoot = path.join(dataRoot, 'chat-uploads', chatId);
    targetDirReal = ensureSafeDirectoryChain(
      dataRoot,
      ['chat-uploads', chatId, today],
      { create: true, mode: 0o700 }
    );
    const allowedRoot = realpathSync(chatUploadsRoot);
    // Ensure the dedicated per-chat directory exists before realpath check above.
    assertNotInsideServerDataDir(deps.dataDir, targetDirReal, allowedRoot);
  }

  const partPath = path.join(targetDirReal, `.${randomUUID()}.part`);
  let handle: FileHandle | undefined;
  let renamed = false;
  const hash = createHash('sha256');
  let sizeBytes = 0;

  try {
    handle = await openFile(
      partPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600
    );
    const expectedBytes = input.expectedBytes ?? input.contentLength;
    const idleTimeoutMs = input.chunkIdleTimeoutMs ?? DEFAULT_UPLOAD_IDLE_TIMEOUT_MS;
    const abortError = (): PeerTransferError =>
      new PeerTransferError(400, 'upload_aborted', 'Upload stream was aborted.');
    const iterator = input.stream[Symbol.asyncIterator]();
    try {
      for (;;) {
        if (input.signal?.aborted) throw abortError();
        const next = await new Promise<IteratorResult<Uint8Array>>((resolve, reject) => {
          let done = false;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const cleanup = (): void => {
            if (timer !== undefined) {
              clearTimeout(timer);
              timer = undefined;
            }
            input.signal?.removeEventListener('abort', onAbort);
          };
          const onAbort = (): void => {
            if (done) return;
            done = true;
            cleanup();
            reject(abortError());
          };
          input.signal?.addEventListener('abort', onAbort, { once: true });
          if (idleTimeoutMs > 0) {
            timer = setTimeout(() => {
              if (done) return;
              done = true;
              cleanup();
              reject(
                new PeerTransferError(
                  408,
                  'upload_idle_timeout',
                  'Upload stalled before the next chunk arrived.'
                )
              );
            }, idleTimeoutMs);
            timer.unref?.();
          }
          iterator.next().then(
            (result) => {
              if (done) return;
              done = true;
              cleanup();
              resolve(result);
            },
            (error) => {
              if (done) return;
              done = true;
              cleanup();
              reject(error instanceof Error ? error : new Error(String(error)));
            }
          );
        });
        if (next.done) break;
        if (input.signal?.aborted) throw abortError();
        const raw = next.value;
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        if (chunk.byteLength === 0) continue;
        sizeBytes += chunk.byteLength;
        if (input.contentLength !== undefined && sizeBytes > input.contentLength) {
          throw new PeerTransferError(
            400,
            'upload_incomplete',
            'Upload exceeded its declared Content-Length.'
          );
        }
        if (expectedBytes !== undefined && sizeBytes > expectedBytes) {
          throw new PeerTransferError(
            400,
            'upload_incomplete',
            'Upload exceeded its declared expected size.'
          );
        }
        hash.update(chunk);
        await writeAll(handle, chunk);
      }
      if (input.signal?.aborted) throw abortError();
    } catch (error) {
      if (input.signal?.aborted) {
        try {
          const destroy = (input.stream as { destroy?: () => void }).destroy;
          if (typeof destroy === 'function') destroy.call(input.stream);
        } catch {
          // Ignore stream destroy failures during abort cleanup.
        }
      }
      throw error;
    }
    if (input.contentLength !== undefined && sizeBytes !== input.contentLength) {
      throw new PeerTransferError(
        400,
        'upload_incomplete',
        'Upload ended before Content-Length bytes were received.'
      );
    }
    if (expectedBytes !== undefined && sizeBytes !== expectedBytes) {
      throw new PeerTransferError(
        400,
        'upload_incomplete',
        'Upload ended before the expected number of bytes were received.'
      );
    }
    await handle.sync();
    await handle.close();
    handle = undefined;

    let finalPath: string | undefined;
    if (input.overwrite) {
      const candidate = path.join(targetDirReal, filename);
      let existing;
      try {
        existing = lstatSync(candidate);
      } catch (error) {
        if ((error as { code?: string }).code !== 'ENOENT') throw error;
        existing = undefined;
      }
      if (existing !== undefined) {
        if (existing.isSymbolicLink() || !existing.isFile()) {
          throw new PeerTransferError(
            400,
            'invalid_upload_path',
            'Refusing to overwrite a symlink or non-regular file.'
          );
        }
      }
      renameSync(partPath, candidate);
      renamed = true;
      finalPath = candidate;
    } else {
      let finalName: string | null = null;
      for (let attempt = 0; attempt < 10_000; attempt += 1) {
        const candidateName = buildDeduplicatedName(filename, attempt);
        const candidatePath = path.join(targetDirReal, candidateName);
        try {
          lstatSync(candidatePath);
        } catch (error) {
          if ((error as { code?: string }).code !== 'ENOENT') throw error;
          renameSync(partPath, candidatePath);
          renamed = true;
          finalName = candidateName;
          finalPath = candidatePath;
          break;
        }
      }
      if (finalName === null) {
        throw new PeerTransferError(
          500,
          'upload_name_exhausted',
          'Could not allocate a unique destination filename.'
        );
      }
    }
    if (finalPath === undefined) {
      throw new PeerTransferError(
        500,
        'upload_name_exhausted',
        'Could not allocate a unique destination filename.'
      );
    }

    const finalReal = realpathSync(finalPath);
    if (inWorkspace) {
      if (workspaceRootReal === null || !isWithinDirectoryRoot(workspaceRootReal, finalReal)) {
        throw new PeerTransferError(
          403,
          'project_not_authorized',
          'Destination escaped the workspace root.'
        );
      }
      assertNotInsideServerDataDir(deps.dataDir, finalReal);
    } else {
      const allowedRoot = realpathSync(chatUploadsRoot!);
      if (!isWithinDirectoryRoot(allowedRoot, finalReal)) {
        throw new PeerTransferError(
          403,
          'project_not_authorized',
          'Destination escaped the chat uploads directory.'
        );
      }
    }

    const relativePath = inWorkspace
      ? [...relativeSegments, path.basename(finalPath)].join('/')
      : null;
    const mimeType = normalizeClientMime(input.clientMime) ?? guessMimeType(filename);
    const kind = classifyUploadKind(filename);
    const savedName = path.basename(finalPath);
    const downloadPath = inWorkspace
      ? `chats/${chatId}/workspace-download?path=${encodeURIComponent(relativePath!)}`
      : `chats/${chatId}/chat-uploads/${today}/${encodeURIComponent(savedName)}`;

    return {
      uploadId: randomUUID(),
      chatId,
      filename: savedName,
      savedPath: finalReal,
      relativePath,
      inWorkspace,
      sizeBytes,
      sha256: hash.digest('hex'),
      mimeType,
      kind,
      downloadPath
    };
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // Ignore close failure.
      }
    }
    if (!renamed) {
      try {
        unlinkSync(partPath);
      } catch {
        // Temp file may already be gone.
      }
    }
  }
}

export async function resolveWorkspaceDownloadTarget(
  deps: StreamingUploadDeps,
  chatIdRaw: unknown,
  rawPath: unknown
): Promise<ResolvedDownloadTarget> {
  const chatId = assertValidChatId(chatIdRaw);
  if (typeof rawPath !== 'string' || rawPath === '') {
    throw new PeerTransferError(400, 'invalid_upload_path', "'path' query parameter is required.");
  }
  const segments = parseSafeRelativePath(rawPath, { code: 'invalid_upload_path' });
  const normalizedRelative = segments.join('/');

  const summary = await readChatSummary(deps, chatId);
  if (summary.directory === undefined) {
    throw new PeerTransferError(
      409,
      'workspace_no_directory',
      'This chat does not have an associated workspace directory.'
    );
  }

  let target;
  try {
    target = await resolveChatAuthorizedTarget(
      deps.chat.service,
      chatId,
      normalizedRelative,
      deps.workspaceRoots.getAuthorizedRoots(),
      { requireFile: false }
    );
  } catch (error) {
    mapWorkspaceError(error);
  }
  if (target.relativePath !== normalizedRelative) {
    throw new PeerTransferError(
      404,
      'workspace_path_not_found',
      'Requested workspace path does not exist.'
    );
  }
  assertNotInsideServerDataDir(deps.dataDir, target.targetPath);

  if (target.isDirectory) {
    const dirReal = realpathSync(target.targetPath);
    return {
      kind: 'directory',
      dirPath: dirReal,
      dirName: path.basename(dirReal) || 'folder'
    };
  }
  const filename = path.basename(target.targetPath);
  const contentType = guessMimeType(filename);
  return {
    kind: 'file',
    filePath: realpathSync(target.targetPath),
    filename,
    contentType,
    sizeBytes: target.sizeBytes,
    inlineAllowed: isSafeInlineImageMime(contentType)
  };
}

export async function resolveChatUploadDownloadTarget(
  deps: StreamingUploadDeps,
  chatIdRaw: unknown,
  date: unknown,
  filenameRaw: unknown
): Promise<ResolvedDownloadFile> {
  const chatId = assertValidChatId(chatIdRaw);
  if (typeof date !== 'string' || !UPLOAD_DATE_PATTERN.test(date)) {
    throw new PeerTransferError(400, 'invalid_upload_path', 'Upload date segment is invalid.');
  }
  const filename = validatePlainFilename(filenameRaw);
  await readChatSummary(deps, chatId);
  const chatUploadsRoot = path.join(realpathSync(deps.dataDir), 'chat-uploads', chatId);
  const dirReal = ensureSafeDirectoryChain(
    realpathSync(deps.dataDir),
    ['chat-uploads', chatId, date],
    { create: false }
  );
  const allowedRoot = realpathSync(chatUploadsRoot);
  if (!isWithinDirectoryRoot(allowedRoot, dirReal)) {
    throw new PeerTransferError(
      403,
      'project_not_authorized',
      'Upload path escaped the chat uploads directory.'
    );
  }
  const candidatePath = path.join(dirReal, filename);
  let stat;
  try {
    stat = lstatSync(candidatePath);
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') {
      throw new PeerTransferError(404, 'workspace_path_not_found', 'Uploaded file was not found.');
    }
    throw error;
  }
  if (stat.isSymbolicLink()) {
    throw new PeerTransferError(403, 'project_not_authorized', 'Symbolic links are not permitted.');
  }
  if (!stat.isFile()) {
    throw new PeerTransferError(400, 'invalid_upload_path', 'Upload target is not a regular file.');
  }
  const fileReal = realpathSync(candidatePath);
  if (!isWithinDirectoryRoot(allowedRoot, fileReal)) {
    throw new PeerTransferError(
      403,
      'project_not_authorized',
      'Upload path escaped the chat uploads directory.'
    );
  }
  const contentType = guessMimeType(filename);
  return {
    kind: 'file',
    filePath: fileReal,
    filename,
    contentType,
    sizeBytes: stat.size,
    inlineAllowed: isSafeInlineImageMime(contentType)
  };
}

export function openRegularFileStreamNoFollow(filePath: string): {
  readonly stream: Readable;
  readonly sizeBytes: number;
} {
  let fd: number | undefined;
  try {
    fd = openSync(
      filePath,
      fsConstants.O_RDONLY |
        (typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0) |
        fsConstants.O_NOFOLLOW
    );
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new PeerTransferError(400, 'invalid_upload_path', 'Download target is not a regular file.');
    }
    const ownedFd = fd;
    fd = undefined;
    const stream = createReadStream('', {
      fd: ownedFd,
      autoClose: true,
      highWaterMark: 64 * 1024
    });
    return { stream, sizeBytes: stat.size };
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure.
      }
    }
    if (error instanceof PeerTransferError) throw error;
    const code = (error as { code?: string }).code;
    if (code === 'ELOOP') {
      throw new PeerTransferError(403, 'project_not_authorized', 'Symbolic links are not permitted.');
    }
    if (code === 'ENOENT') {
      throw new PeerTransferError(404, 'workspace_path_not_found', 'File was not found.');
    }
    throw error;
  }
}

function isPinnedRootStillValid(pinned: PinnedAuthorizedRoot): boolean {
  try {
    const lstat = lstatSync(pinned.canonicalPath);
    if (lstat.isSymbolicLink() || !lstat.isDirectory()) return false;
    const real = realpathSync(pinned.canonicalPath);
    if (real !== pinned.canonicalPath) return false;
    const stat = lstatSync(pinned.canonicalPath);
    return stat.isDirectory() && stat.dev === pinned.dev && stat.ino === pinned.ino;
  } catch {
    return false;
  }
}

export function validateAuthorizedDirectoryTarget(
  rawTargetDirectory: unknown,
  roots: WorkspaceAuthorizedRoots,
  dataDir: string
): string {
  if (typeof rawTargetDirectory !== 'string' || rawTargetDirectory.trim() === '') {
    throw new PeerTransferError(
      400,
      'invalid_request',
      "'targetDirectory' must be an absolute directory path."
    );
  }
  const raw = rawTargetDirectory.trim();
  if (!path.isAbsolute(raw) || raw.includes('\0') || raw.includes('\\')) {
    throw new PeerTransferError(
      400,
      'invalid_request',
      "'targetDirectory' must be an absolute POSIX directory path."
    );
  }
  const rawSegments = raw.split('/').slice(1);
  if (rawSegments.some((segment) => segment === '.' || segment === '..')) {
    throw new PeerTransferError(
      400,
      'invalid_request',
      "'targetDirectory' must not contain traversal segments."
    );
  }
  let entryStat;
  try {
    entryStat = lstatSync(raw);
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') {
      throw new PeerTransferError(404, 'workspace_path_not_found', 'Target directory does not exist.');
    }
    throw error;
  }
  if (entryStat.isSymbolicLink() || !entryStat.isDirectory()) {
    throw new PeerTransferError(
      403,
      'project_not_authorized',
      'Target directory must be a real directory inside an authorized root.'
    );
  }
  const canonical = realpathSync(raw);
  if (rawSegments.some((segment) => isForbiddenPathSegment(segment))) {
    throw new PeerTransferError(
      403,
      'project_not_authorized',
      'Paths inside .git or .ssh are not permitted.'
    );
  }
  const matched = roots.pinnedRoots.find(
    (root) =>
      isWithinDirectoryRoot(root.canonicalPath, canonical) && isPinnedRootStillValid(root)
  );
  if (matched === undefined) {
    throw new PeerTransferError(
      403,
      'project_not_authorized',
      'Target directory is outside authorized workspace roots.'
    );
  }
  assertNotInsideServerDataDir(dataDir, canonical);
  return canonical;
}

export interface AuthorizedAbsoluteTarget {
  readonly targetPath: string;
  readonly isDirectory: boolean;
  readonly sizeBytes: number;
}

export function resolveAuthorizedAbsoluteTarget(
  rawPath: unknown,
  roots: WorkspaceAuthorizedRoots,
  dataDir: string,
  options: { readonly code?: string } = {}
): AuthorizedAbsoluteTarget {
  const code = options.code ?? 'workspace_path_invalid';
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    throw new PeerTransferError(400, code, "'sourcePath' must be an absolute path.");
  }
  const raw = rawPath.trim();
  if (!path.isAbsolute(raw) || raw.includes('\0') || raw.includes('\\')) {
    throw new PeerTransferError(400, code, "'sourcePath' must be a POSIX absolute path.");
  }
  const rawSegments = raw.split('/').slice(1);
  if (
    rawSegments.length === 0 ||
    rawSegments.some(
      (segment) => segment === '' || segment === '.' || segment === '..'
    )
  ) {
    throw new PeerTransferError(
      400,
      code,
      "'sourcePath' must not contain empty or traversal segments."
    );
  }
  if (rawSegments.some((segment) => isForbiddenPathSegment(segment))) {
    throw new PeerTransferError(
      403,
      'project_not_authorized',
      'Paths inside .git or .ssh are not permitted.'
    );
  }
  let matchingRoot: PinnedAuthorizedRoot | undefined;
  let matchedPrefix = '';
  for (const root of roots.pinnedRoots) {
    if (!isPinnedRootStillValid(root)) continue;
    const prefixes =
      root.resolvedPath === undefined ? [root.canonicalPath] : [root.canonicalPath, root.resolvedPath];
    for (const prefix of prefixes) {
      if (isWithinDirectoryRoot(prefix, raw) && prefix.length > matchedPrefix.length) {
        matchingRoot = root;
        matchedPrefix = prefix;
      }
    }
  }
  if (matchingRoot === undefined) {
    throw new PeerTransferError(
      403,
      'project_not_authorized',
      "'sourcePath' is outside authorized workspace roots."
    );
  }
  const relative = path.relative(matchedPrefix, raw);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new PeerTransferError(
      403,
      'project_not_authorized',
      "'sourcePath' is outside authorized workspace roots."
    );
  }
  const segments = relative.split(path.sep).filter(Boolean);
  let cursor = matchingRoot.canonicalPath;
  let lastStat;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    try {
      lastStat = lstatSync(cursor);
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') {
        throw new PeerTransferError(404, 'workspace_path_not_found', 'Source path does not exist.');
      }
      throw error;
    }
    if (lastStat.isSymbolicLink()) {
      throw new PeerTransferError(
        403,
        'project_not_authorized',
        'Symbolic links are not permitted in source paths.'
      );
    }
    const real = realpathSync(cursor);
    if (!isWithinDirectoryRoot(matchingRoot.canonicalPath, real)) {
      throw new PeerTransferError(
        403,
        'project_not_authorized',
        'Source path escaped its authorized root.'
      );
    }
    cursor = real;
  }
  if (lastStat === undefined) {
    throw new PeerTransferError(404, 'workspace_path_not_found', 'Source path does not exist.');
  }
  if (!lastStat.isDirectory() && !lastStat.isFile()) {
    throw new PeerTransferError(
      400,
      code,
      'sourcePath must reference a regular file or directory.'
    );
  }
  assertNotInsideServerDataDir(dataDir, cursor);
  return {
    targetPath: cursor,
    isDirectory: lastStat.isDirectory(),
    sizeBytes: lastStat.isFile() ? lastStat.size : 0
  };
}
