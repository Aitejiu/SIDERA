import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AllowedWorkspaceRootsPort } from '../../shared/allowed-roots.js';
import { asRecord, badRequest, conflict, forbidden, notFound, HttpError } from '../../shared/http-errors.js';
import type {
  FederationBridgePort,
  FederationEndpoint,
  FederationEndpointKind,
  FederationProxyResponse
} from '../../shared/federation-ports.js';
import {
  createDefaultSshRunner,
  validateSshTarget,
  type SshRunnerPort,
  type TransferChatLookupPort
} from '../../shared/peer-transfer-ports.js';
import {
  createTarGzipStream,
  extractTarStream,
  TarSecurityError
} from '../../shared/tar-stream.js';
import { isUiClientRequest, wrapUiData } from '../../shared/ui-events.js';
import { openSseStream, type SseStream } from '../../shared/sse.js';

export const MAX_STREAM_BYTES = 10 * 1024 * 1024 * 1024;
const RELAY_GUARD_BYTES = 20 * 1024 * 1024;
const JOIN_CODE_TTL_MS = 10 * 60 * 1000;
const DIRECT_PROBE_TIMEOUT_MS = 80;
const JOIN_PROBE_TIMEOUT_MS = 3500;
const DIRECT_PROBE_CACHE_MS = 5 * 60 * 1000;
const MAX_TICKET_AGE_MS = 10 * 60 * 1000;

export interface PeerTransferModuleOptions {
  readonly dataDir: string;
  readonly federation: FederationBridgePort;
  readonly chatLookup: TransferChatLookupPort;
  readonly allowedRoots: AllowedWorkspaceRootsPort;
  readonly sshRunner?: SshRunnerPort;
}

export interface PeerTransferModule {
  readonly name: 'peer-transfer';
  register(app: FastifyInstance): void;
  dispose(): void;
}

interface JoinTicket {
  readonly token: string;
  readonly expiresAt: number;
}

interface DirectProbeCache {
  readonly direct: boolean;
  readonly endpointUrl: string | null;
  readonly expiresAt: number;
}

interface DirectTransferTicket {
  readonly ticket: string;
  readonly targetScope: 'workspace_relative' | 'downloads';
  readonly targetDir: string;
  readonly fileName: string;
  readonly expiresAt: number;
}

interface TransferJobInternal {
  id: string;
  kind: 'p2p-transfer';
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  targetMachineId: string;
  targetLabel?: string;
  sourceChatId?: string;
  sourcePath: string;
  targetScope: 'workspace_relative' | 'downloads';
  targetDir: string;
  fileName: string;
  direction: 'send' | 'receive';
  uiDirection?: 'send' | 'upload_to_machine';
  routeUsed?: string;
  isDirectory: boolean;
  relay: boolean;
  bytesTotal: number;
  bytesTransferred: number;
  speedBps: number;
  progress: number;
  confirmRelayOver20Mb: boolean;
  queuedAt: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  abortController?: AbortController;
}

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tgz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.json': 'application/json',
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.ts': 'text/plain',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.wav': 'audio/wav'
};

function guessMimeType(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.tar.gz')) return 'application/gzip';
  const extension = path.extname(lower);
  return MIME_TYPES[extension] ?? 'application/octet-stream';
}

function isImageMime(mimeType: string, fileName: string): boolean {
  if (mimeType.startsWith('image/')) return true;
  const ext = path.extname(fileName).toLowerCase();
  return ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.avif'].includes(ext);
}

function safeFileName(raw: unknown, fallback = 'upload.bin'): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) return fallback;
  let decoded = raw.trim();
  try {
    if (/%[0-9a-f]{2}/i.test(decoded)) decoded = decodeURIComponent(decoded);
  } catch {
    // Keep raw when percent decoding fails.
  }
  const base = path.basename(decoded.replace(/\\/g, '/')).replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (base.length === 0 || base === '.' || base === '..') return fallback;
  return base.length > 180 ? base.slice(0, 180) : base;
}

function uniqueDestination(dir: string, fileName: string): string {
  const direct = path.join(dir, fileName);
  if (!fs.existsSync(direct)) return direct;
  const parsed = path.parse(fileName);
  for (let index = 1; index < 1000; index += 1) {
    const candidate = path.join(dir, `${parsed.name}-${index}${parsed.ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(dir, `${parsed.name}-${randomBytes(3).toString('hex')}${parsed.ext}`);
}

function safeRelativeInside(root: string, rawRelative: string, allowEmpty = true): string {
  const normalized = rawRelative.replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (normalized.includes('\0')) throw badRequest('Path contains NUL byte', 'invalid_path');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw badRequest('Path must be relative', 'invalid_path');
  }
  const segments = normalized.split('/').filter((segment) => segment.length > 0);
  if (segments.some((segment) => segment === '..')) {
    throw badRequest('Path escapes the bound directory', 'invalid_path');
  }
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, ...segments);
  if (resolved !== resolvedRoot && !resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw badRequest('Path escapes the bound directory', 'invalid_path');
  }
  if (!allowEmpty && resolved === resolvedRoot) {
    throw badRequest('A non-empty path is required', 'invalid_path');
  }
  return resolved;
}

function relativePosix(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join('/');
}

function tokenHash(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

function tokensEqual(storedToken: string, providedToken: string): boolean {
  const stored = tokenHash(storedToken);
  const provided = tokenHash(providedToken);
  return stored.length === provided.length && timingSafeEqual(stored, provided);
}

function decodeJoinCode(joinCode: string): {
  readonly version: number;
  readonly urls: readonly string[];
  readonly endpoints: readonly FederationEndpoint[];
  readonly label: string;
  readonly token: string;
  readonly expiresAt: number;
} {
  if (typeof joinCode !== 'string' || !joinCode.startsWith('sidera-join://')) {
    throw badRequest('joinCode must start with sidera-join://', 'invalid_join_code');
  }
  const encoded = joinCode.slice('sidera-join://'.length).trim();
  if (encoded.length === 0 || encoded.length > 8192) {
    throw badRequest('joinCode payload is invalid', 'invalid_join_code');
  }
  let parsed: unknown;
  try {
    const text = Buffer.from(encoded, 'base64url').toString('utf8');
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw badRequest('joinCode payload is invalid', 'invalid_join_code');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw badRequest('joinCode payload is invalid', 'invalid_join_code');
  }
  const record = parsed as Record<string, unknown>;
  if (record.v !== 1) throw badRequest('Unsupported joinCode version', 'invalid_join_code');
  if (typeof record.t !== 'string' || record.t.length < 16) {
    throw badRequest('joinCode token is invalid', 'invalid_join_code');
  }
  if (typeof record.exp !== 'number' || !Number.isFinite(record.exp) || record.exp <= Date.now()) {
    throw badRequest('joinCode is expired', 'join_code_expired');
  }
  const urls: string[] = [];
  if (Array.isArray(record.u)) {
    for (const entry of record.u) {
      if (typeof entry !== 'string') continue;
      try {
        const url = new URL(entry.trim());
        if (url.protocol === 'http:' || url.protocol === 'https:') {
          urls.push(url.href.replace(/\/+$/, ''));
        }
      } catch {
        // Ignore malformed endpoint entries.
      }
    }
  }
  const endpoints: FederationEndpoint[] = [];
  if (Array.isArray(record.ep)) {
    for (const entry of record.ep) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
      const ep = entry as Record<string, unknown>;
      if (typeof ep.url !== 'string') continue;
      try {
        const url = new URL(ep.url.trim());
        if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
        const kind: FederationEndpointKind =
          ep.kind === 'lan' ||
          ep.kind === 'overlay_ip' ||
          ep.kind === 'public' ||
          ep.kind === 'loopback'
            ? ep.kind
            : 'lan';
        endpoints.push({
          kind,
          url: url.href.replace(/\/+$/, ''),
          ...(typeof ep.label === 'string' && ep.label.trim().length > 0
            ? { label: ep.label.trim() }
            : {})
        });
      } catch {
        // Ignore malformed endpoint entries.
      }
    }
  }
  if (urls.length === 0) throw badRequest('joinCode has no candidate endpoints', 'invalid_join_code');
  return {
    version: 1,
    urls,
    endpoints,
    label: typeof record.l === 'string' ? record.l : 'Peer Machine',
    token: record.t,
    expiresAt: record.exp
  };
}

function endpointKindFromUrl(url: string): FederationEndpointKind {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname;
    if (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]') {
      return 'loopback';
    }
    const parts = host.split('.').map((part) => Number(part));
    if (
      parts.length === 4 &&
      parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) &&
      parts[0] === 100 &&
      (parts[1] ?? 0) >= 64 &&
      (parts[1] ?? 0) <= 127
    ) {
      return 'overlay_ip';
    }
    if (
      parts.length === 4 &&
      (parts[0] === 192 && parts[1] === 168 ||
        parts[0] === 10 ||
        (parts[0] === 172 && (parts[1] ?? 0) >= 16 && (parts[1] ?? 0) <= 31))
    ) {
      return 'lan';
    }
    if (parts.length === 4) return 'public';
  } catch {
    // Fall through.
  }
  return 'lan';
}

function endpointPriority(kind: FederationEndpointKind): number {
  if (kind === 'lan' || kind === 'loopback') return 0;
  if (kind === 'overlay_ip') return 1;
  return 2;
}

async function raceCandidateEndpoints(
  candidates: readonly { readonly url: string; readonly kind: FederationEndpointKind }[],
  timeoutMs = DIRECT_PROBE_TIMEOUT_MS
): Promise<{ readonly url: string; readonly latencyMs: number } | null> {
  const unique = new Map<string, FederationEndpointKind>();
  for (const candidate of candidates) {
    if (!unique.has(candidate.url)) unique.set(candidate.url, candidate.kind);
  }
  const attempts = [...unique.entries()].map(async ([url, kind]) => {
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${url}/api/peer-transfer/join/probe`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: controller.signal
      });
      if (!response.ok) return null;
      await response.text().catch(() => '');
      return { url, kind, latencyMs: Date.now() - started };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  });
  const settled = await Promise.all(attempts);
  const reachable = settled.filter(
    (entry): entry is { readonly url: string; readonly kind: FederationEndpointKind; readonly latencyMs: number } =>
      entry !== null
  );
  if (reachable.length === 0) return null;
  reachable.sort((left, right) => {
    const priority = endpointPriority(left.kind) - endpointPriority(right.kind);
    if (priority !== 0) return priority;
    const latency = left.latencyMs - right.latencyMs;
    if (latency !== 0) return latency;
    return left.url.localeCompare(right.url);
  });
  const winner = reachable[0]!;
  return { url: winner.url, latencyMs: winner.latencyMs };
}

async function readResponseText(response: FederationProxyResponse, limit = 1024 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of response.body) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buffer.length;
    if (total > limit) {
      response.body.destroy();
      break;
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function writeUploadStream(
  source: Readable,
  destinationPath: string,
  maxBytes: number,
  onProgress?: (bytes: number) => void
): Promise<{ readonly bytes: number; readonly finalPath: string }> {
  fs.mkdirSync(path.dirname(destinationPath), { recursive: true, mode: 0o700 });
  const partPath = `${destinationPath}.${randomBytes(4).toString('hex')}.part`;
  const writeStream = fs.createWriteStream(partPath, { mode: 0o644 });
  let bytes = 0;
  const limiter = new Transform({
    transform(chunk: Buffer | string, _encoding, callback) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > maxBytes) {
        callback(new HttpError(413, 'stream_too_large', `Upload exceeds ${maxBytes} bytes`));
        return;
      }
      onProgress?.(bytes);
      callback(null, buffer);
    }
  });
  try {
    await pipeline(source, limiter, writeStream);
    if (fs.existsSync(destinationPath)) {
      fs.rmSync(destinationPath, { force: true });
    }
    fs.renameSync(partPath, destinationPath);
    return { bytes, finalPath: destinationPath };
  } catch (error) {
    try {
      writeStream.destroy();
    } catch {
      // Ignore destroy errors.
    }
    try {
      fs.rmSync(partPath, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
    throw error;
  }
}

function requestBodyStream(request: FastifyRequest): Readable {
  const body = request.body as unknown;
  if (!body || typeof (body as Readable).pipe !== 'function') {
    throw badRequest(
      'Content-Type application/x-sidera-stream with a raw stream body is required',
      'stream_required'
    );
  }
  return body as Readable;
}

async function readBodyBuffer(
  body: unknown,
  maxBytes: number
): Promise<Buffer> {
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === 'string') return Buffer.from(body);
  if (!body || typeof (body as Readable).pipe !== 'function') {
    throw badRequest(
      'Content-Type application/x-sidera-stream with a raw stream body is required',
      'stream_required'
    );
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of body as Readable) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buffer.length;
    if (total > maxBytes) {
      throw new HttpError(413, 'stream_too_large', `Upload exceeds ${maxBytes} bytes`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function queryStringValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

function headerString(request: FastifyRequest, name: string): string | undefined {
  const raw = request.headers[name.toLowerCase()];
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) return raw[0];
  return undefined;
}

function directorySizeBytes(root: string): number {
  let total = 0;
  const walk = (current: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) walk(full);
      else if (stat.isFile()) total += stat.size;
    }
  };
  walk(root);
  return total;
}

function contentDispositionAttachment(fileName: string): string {
  const ascii = fileName.replace(/[^A-Za-z0-9._-]+/g, '_') || 'download';
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

export function createPeerTransferModule(options: PeerTransferModuleOptions): PeerTransferModule {
  const dataDir = path.resolve(options.dataDir);
  const federation = options.federation;
  const sshRunner = options.sshRunner ?? createDefaultSshRunner();
  const joinTickets: JoinTicket[] = [];
  const directProbeCache = new Map<string, DirectProbeCache>();
  const transferTickets = new Map<string, DirectTransferTicket>();
  const jobs = new Map<string, TransferJobInternal>();
  const activeControllers = new Map<string, AbortController>();
  const jobStreams = new Set<SseStream>();
  let jobEventSeq = 0;
  let disposed = false;

  const issueJoinTicket = (): JoinTicket => {
    const token = randomBytes(24).toString('base64url');
    const ticket: JoinTicket = { token, expiresAt: Date.now() + JOIN_CODE_TTL_MS };
    joinTickets.push(ticket);
    while (joinTickets.length > 64) joinTickets.shift();
    return ticket;
  };

  const consumeJoinTicket = (provided: string): boolean => {
    const now = Date.now();
    for (let index = joinTickets.length - 1; index >= 0; index -= 1) {
      const ticket = joinTickets[index]!;
      if (ticket.expiresAt <= now) {
        joinTickets.splice(index, 1);
        continue;
      }
      if (tokensEqual(ticket.token, provided)) {
        joinTickets.splice(index, 1);
        return true;
      }
    }
    return false;
  };

  const publicJob = (job: TransferJobInternal): Record<string, unknown> => {
    const elapsedMs = job.startedAt ? Math.max(1, Date.now() - Date.parse(job.startedAt)) : 0;
    const speedBps =
      job.status === 'running' && elapsedMs > 0
        ? Math.round((job.bytesTransferred / elapsedMs) * 1000)
        : job.speedBps;
    const progress =
      job.bytesTotal > 0
        ? Math.max(0, Math.min(1, job.bytesTransferred / job.bytesTotal))
        : job.status === 'succeeded'
          ? 1
          : 0;
    return {
      id: job.id,
      kind: job.kind,
      status: job.status,
      targetMachineId: job.targetMachineId,
      ...(job.targetLabel ? { targetLabel: job.targetLabel } : {}),
      ...(job.sourceChatId ? { sourceChatId: job.sourceChatId } : {}),
      sourcePath: job.sourcePath,
      targetScope: job.targetScope,
      targetDir: job.targetDir,
      fileName: job.fileName,
      direction: job.direction,
      isDirectory: job.isDirectory,
      relay: job.relay,
      bytesTotal: job.bytesTotal,
      bytesTransferred: job.bytesTransferred,
      speedBps,
      progress,
      confirmRelayOver20Mb: job.confirmRelayOver20Mb,
      queuedAt: job.queuedAt,
      ...(job.startedAt ? { startedAt: job.startedAt } : {}),
      ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
      ...(job.error ? { error: job.error } : {})
    };
  };

  const toUiJob = (job: TransferJobInternal): Record<string, unknown> => {
    const elapsedMs = job.startedAt ? Math.max(1, Date.now() - Date.parse(job.startedAt)) : 0;
    const speedBps =
      job.status === 'running' && elapsedMs > 0
        ? Math.round((job.bytesTransferred / elapsedMs) * 1000)
        : job.speedBps;
    const status =
      job.status === 'queued'
        ? 'preparing'
        : job.status === 'succeeded'
          ? 'completed'
          : job.status;
    return {
      jobId: job.id,
      direction: job.uiDirection ?? (job.direction === 'send' ? 'send' : 'upload_to_machine'),
      status,
      filename: job.fileName,
      targetMachineId: job.targetMachineId,
      targetLabel: job.targetLabel ?? null,
      sourceChatId: job.sourceChatId ?? null,
      sourcePath: job.sourcePath,
      sizeBytes: job.bytesTotal,
      transferredBytes: job.bytesTransferred,
      bytesPerSecond: speedBps,
      routeUsed: job.routeUsed ?? (job.relay ? 'hub_relay' : 'lan_p2p'),
      createdAt: job.queuedAt,
      error: job.error ?? null
    };
  };

  const emitJobUpdate = (job: TransferJobInternal): void => {
    const payload = { job: toUiJob(job) };
    for (const stream of [...jobStreams]) {
      if (stream.closed) {
        jobStreams.delete(stream);
        continue;
      }
      jobEventSeq += 1;
      stream.send(payload, { event: 'job.updated', id: jobEventSeq });
    }
  };

  const dataDirReal = (() => {
    try {
      return fs.realpathSync(dataDir);
    } catch {
      return dataDir;
    }
  })();
  const protectedInternalRoots = [
    path.resolve(dataDir, 'l4'),
    path.resolve(dataDir, 'agent'),
    path.resolve(dataDirReal, 'l4'),
    path.resolve(dataDirReal, 'agent')
  ];
  const pathInside = (child: string, parent: string): boolean =>
    child === parent || child.startsWith(`${parent}${path.sep}`);
  const isProtectedInternalPath = (targetPath: string): boolean => {
    const resolved = path.resolve(targetPath);
    return protectedInternalRoots.some((root) => pathInside(resolved, root));
  };

  const rejectProtectedSource = (): never => {
    throw forbidden('Source path points to protected internal data', 'forbidden_path');
  };

  const resolveSourcePath = async (input: {
    readonly sourceChatId?: string;
    readonly sourcePath: string;
    readonly authMode?: string;
  }): Promise<{ readonly absolutePath: string; readonly stat: fs.Stats; readonly chatId?: string }> => {
    if (path.isAbsolute(input.sourcePath) && isProtectedInternalPath(input.sourcePath)) {
      rejectProtectedSource();
    }
    if (input.sourceChatId) {
      const chat = await options.chatLookup.lookupChat(input.sourceChatId);
      if (!chat.exists) throw notFound(`Chat not found: ${input.sourceChatId}`, 'chat_not_found');
      if (chat.unbound || !chat.cwd) {
        throw badRequest('Source chat has no bound workspace cwd', 'workspace_unavailable');
      }
      if (isProtectedInternalPath(path.resolve(chat.cwd, input.sourcePath))) {
        rejectProtectedSource();
      }
      const resolved = path.isAbsolute(input.sourcePath)
        ? path.resolve(input.sourcePath)
        : safeRelativeInside(chat.cwd, input.sourcePath, false);
      if (isProtectedInternalPath(resolved)) rejectProtectedSource();
      const relative = path.relative(path.resolve(chat.cwd), resolved);
      if (relative.startsWith('..') || path.isAbsolute(relative)) {
        throw badRequest('sourcePath escapes chat workspace', 'invalid_path');
      }
      const stat = fs.lstatSync(resolved);
      if (stat.isSymbolicLink()) throw forbidden('Symlink transfer is forbidden', 'symlink_forbidden');
      const real = fs.realpathSync(resolved);
      if (isProtectedInternalPath(real)) rejectProtectedSource();
      const realCwd = fs.realpathSync(path.resolve(chat.cwd));
      if (!real.startsWith(`${realCwd}${path.sep}`)) {
        throw forbidden('sourcePath escapes chat workspace', 'path_outside_chat_workspace');
      }
      return { absolutePath: real, stat: fs.lstatSync(real), chatId: input.sourceChatId };
    }
    const resolved = path.resolve(input.sourcePath);
    if (isProtectedInternalPath(resolved)) rejectProtectedSource();
    if (input.authMode !== 'local_loopback') {
      throw forbidden(
        'Only local loopback callers may transfer arbitrary host source paths',
        'local_owner_required'
      );
    }
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) throw forbidden('Symlink transfer is forbidden', 'symlink_forbidden');
    const real = fs.realpathSync(resolved);
    if (isProtectedInternalPath(real)) rejectProtectedSource();
    const allowed =
      typeof options.allowedRoots.isPathAllowed === 'function'
        ? options.allowedRoots.isPathAllowed(real)
        : options.allowedRoots.isAllowedRoot(real);
    if (!allowed) {
      throw forbidden(
        'Source path is outside allowed workspace roots',
        'path_outside_allowed_roots'
      );
    }
    return { absolutePath: real, stat: fs.lstatSync(real) };
  };

  const probeDirect = async (machineId: string): Promise<DirectProbeCache> => {
    const cached = directProbeCache.get(machineId);
    if (cached && cached.expiresAt > Date.now()) return cached;
    const peer = federation.getPeer(machineId);
    if (!peer) {
      const missing: DirectProbeCache = {
        direct: false,
        endpointUrl: null,
        expiresAt: Date.now() + DIRECT_PROBE_CACHE_MS
      };
      directProbeCache.set(machineId, missing);
      return missing;
    }
    const candidates = peer.endpoints.map((endpoint) => ({
      url: endpoint.url,
      kind: endpoint.kind
    }));
    const winner = await raceCandidateEndpoints(candidates);
    const result: DirectProbeCache = {
      direct: winner !== null,
      endpointUrl: winner?.url ?? null,
      expiresAt: Date.now() + DIRECT_PROBE_CACHE_MS
    };
    directProbeCache.set(machineId, result);
    return result;
  };

  const issueTransferTicket = async (
    machineId: string,
    input: {
      readonly targetScope: 'workspace_relative' | 'downloads';
      readonly targetDir: string;
      readonly fileName: string;
    },
    transport: 'auto' | 'tunnel' = 'auto'
  ): Promise<{ readonly ticket: string; readonly receiverPath: string } | null> => {
    try {
      const response = await federation.requestPeer(machineId, {
        method: 'POST',
        path: '/api/peer-transfer/peer/ticket',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(input),
        timeoutMs: 4000,
        transport
      });
      const text = await readResponseText(response);
      if (response.statusCode !== 200) return null;
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (typeof parsed.ticket !== 'string') return null;
      return { ticket: parsed.ticket, receiverPath: `/api/peer-transfer/peer/receive?ticket=${encodeURIComponent(parsed.ticket)}` };
    } catch {
      return null;
    }
  };

  const runTransferJob = async (
    job: TransferJobInternal,
    source: { readonly absolutePath: string; readonly stat: fs.Stats }
  ): Promise<void> => {
    const controller = new AbortController();
    job.abortController = controller;
    activeControllers.set(job.id, controller);
    job.status = 'running';
    job.startedAt = new Date().toISOString();
    emitJobUpdate(job);
    const startMs = Date.now();
    try {
      const transport = job.relay ? 'tunnel' : 'auto';
      const ticket = await issueTransferTicket(
        job.targetMachineId,
        {
          targetScope: job.targetScope,
          targetDir: job.targetDir,
          fileName: job.fileName
        },
        transport
      );
      if (!ticket) throw new Error('Target machine could not issue a transfer ticket');
      if (controller.signal.aborted) throw new Error('Transfer cancelled');
      const sourceStream: Readable = source.stat.isDirectory()
        ? createTarGzipStream(source.absolutePath, path.parse(source.absolutePath).base)
        : fs.createReadStream(source.absolutePath);
      const progressStream = new Transform({
        transform: (chunk: Buffer | string, _encoding, callback) => {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          job.bytesTransferred += buffer.length;
          const elapsed = Date.now() - startMs;
          if (elapsed > 0) job.speedBps = Math.round((job.bytesTransferred / elapsed) * 1000);
          job.progress =
            job.bytesTotal > 0 ? Math.min(1, job.bytesTransferred / job.bytesTotal) : 0;
          emitJobUpdate(job);
          callback(null, buffer);
        }
      });
      sourceStream.on('error', (error) => progressStream.destroy(error));
      controller.signal.addEventListener(
        'abort',
        () => progressStream.destroy(new Error('Transfer cancelled')),
        { once: true }
      );
      sourceStream.pipe(progressStream);
      const query = new URLSearchParams();
      query.set('scope', job.targetScope);
      query.set('dir', job.targetDir);
      query.set('filename', job.fileName);
      if (source.stat.isDirectory()) query.set('archive', 'tgz');
      const response = await federation.requestPeer(job.targetMachineId, {
        method: 'POST',
        path: `${ticket.receiverPath}&${query.toString()}`,
        headers: {
          'content-type': 'application/x-sidera-stream',
          'x-sidera-filename': encodeURIComponent(job.fileName)
        },
        body: progressStream,
        signal: controller.signal,
        timeoutMs: 60_000,
        transport
      });
      const text = await readResponseText(response).catch(() => '');
      if (response.statusCode !== 200) {
        let message = `Target rejected transfer (${response.statusCode})`;
        try {
          const parsed = JSON.parse(text) as Record<string, unknown>;
          if (typeof parsed.message === 'string') message = parsed.message;
        } catch {
          // Ignore parse errors.
        }
        throw new Error(message);
      }
      job.bytesTransferred = Math.max(job.bytesTransferred, job.bytesTotal);
      job.progress = 1;
      job.status = 'succeeded';
      job.finishedAt = new Date().toISOString();
      emitJobUpdate(job);
    } catch (error) {
      if (controller.signal.aborted) {
        job.status = 'cancelled';
        job.error = 'Transfer cancelled';
      } else {
        job.status = 'failed';
        job.error = error instanceof Error ? error.message : String(error);
      }
      job.finishedAt = new Date().toISOString();
      emitJobUpdate(job);
    } finally {
      activeControllers.delete(job.id);
      job.abortController = undefined;
    }
  };

  const enqueueTransfer = async (
    request: FastifyRequest
  ): Promise<Record<string, unknown>> => {
    const body = asRecord(request.body);
    const targetMachineId =
      typeof body.targetMachineId === 'string' ? body.targetMachineId.trim() : '';
    if (targetMachineId.length === 0) throw badRequest('targetMachineId is required');
    const peer = federation.getPeer(targetMachineId);
    if (!peer) throw notFound(`Unknown peer machine: ${targetMachineId}`, 'machine_not_found');
    if (typeof body.sourcePath !== 'string' || body.sourcePath.trim().length === 0) {
      throw badRequest('sourcePath is required');
    }
    const sourceChatId =
      typeof body.sourceChatId === 'string' && body.sourceChatId.trim().length > 0
        ? body.sourceChatId.trim()
        : undefined;
    const targetScope =
      body.targetScope === 'downloads' || body.targetScope === undefined
        ? 'downloads'
        : body.targetScope === 'workspace_relative'
          ? 'workspace_relative'
          : null;
    if (!targetScope) {
      throw badRequest('targetScope must be workspace_relative or downloads');
    }
    const targetDir =
      typeof body.targetDir === 'string' && body.targetDir.trim().length > 0
        ? body.targetDir.trim()
        : '';
    if (targetDir.includes('\0') || path.isAbsolute(targetDir) || targetDir.split(/[\\/]/).includes('..')) {
      throw badRequest('targetDir must be a safe relative path', 'invalid_path');
    }
    const confirmRelayOver20Mb = body.confirmRelayOver20Mb === true;
    let source: { readonly absolutePath: string; readonly stat: fs.Stats };
    try {
      source = await resolveSourcePath({
        ...(sourceChatId ? { sourceChatId } : {}),
        sourcePath: body.sourcePath.trim(),
        authMode: request.accessContext?.authMode
      });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw notFound('sourcePath was not found', 'source_not_found');
    }
    const isDirectory = source.stat.isDirectory();
    if (!isDirectory && !source.stat.isFile()) {
      throw badRequest('sourcePath must be a regular file or directory', 'invalid_source');
    }
    const fileName = path.basename(source.absolutePath);
    const bytesTotal = isDirectory ? directorySizeBytes(source.absolutePath) : source.stat.size;
    const direct = await probeDirect(targetMachineId);
    const relay = !direct.direct;
    if (relay && bytesTotal > RELAY_GUARD_BYTES && !confirmRelayOver20Mb) {
      throw conflict(
        'Transfer larger than 20 MiB requires relay traffic confirmation',
        'relay_traffic_confirmation_required'
      );
    }
    const job: TransferJobInternal = {
      id: `xfr_${randomUUID()}`,
      kind: 'p2p-transfer',
      status: 'queued',
      targetMachineId,
      targetLabel: peer.label,
      ...(sourceChatId ? { sourceChatId } : {}),
      sourcePath: body.sourcePath.trim(),
      targetScope,
      targetDir,
      fileName,
      direction: 'send',
      isDirectory,
      relay,
      bytesTotal,
      bytesTransferred: 0,
      speedBps: 0,
      progress: 0,
      confirmRelayOver20Mb,
      queuedAt: new Date().toISOString()
    };
    jobs.set(job.id, job);
    void runTransferJob(job, source);
    return {
      transfer: publicJob(job),
      transferId: job.id,
      ...publicJob(job)
    };
  };

  const module: PeerTransferModule = {
    name: 'peer-transfer',

    register(app: FastifyInstance): void {
      app.get('/api/peer-transfer/join/probe', async () => ({
        ok: true,
        machineId: federation.getSelfMachineId(),
        label: federation.getSelfIdentity().label
      }));

      app.post('/api/peer-transfer/join/create-code', async () => {
        const identity = federation.getSelfIdentity();
        const ticket = issueJoinTicket();
        const payload = {
          v: 1,
          u: identity.endpoints.map((endpoint) => endpoint.url),
          ep: identity.endpoints,
          l: identity.label,
          exp: ticket.expiresAt,
          t: ticket.token
        };
        const joinCode = `sidera-join://${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`;
        return {
          joinCode,
          code: joinCode,
          expiresAt: new Date(ticket.expiresAt).toISOString(),
          machineId: identity.machineId,
          label: identity.label,
          endpoints: identity.endpoints
        };
      });

      app.post('/api/peer-transfer/join/mint-code', async (request) => {
        const body = (request.body !== undefined && request.body !== null
          ? asRecord(request.body)
          : {}) as Record<string, unknown>;
        const identity = federation.getSelfIdentity();
        const ticket = issueJoinTicket();
        const isLoopbackUrl = (url: string): boolean => {
          try {
            const host = new URL(url).hostname.toLowerCase();
            return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
          } catch {
            return false;
          }
        };
        const externalEndpoints = identity.endpoints.filter(
          (endpoint) => endpoint.kind !== 'loopback' && !isLoopbackUrl(endpoint.url)
        );
        const loopbackEndpoints = identity.endpoints.filter(
          (endpoint) => endpoint.kind === 'loopback' || isLoopbackUrl(endpoint.url)
        );
        const displayEndpoints =
          externalEndpoints.length > 0 ? externalEndpoints : identity.endpoints;
        const urls = [...new Set(displayEndpoints.map((endpoint) => endpoint.url))];
        if (urls.length === 0) urls.push('http://127.0.0.1:4520');
        const endpointMap = new Map<string, FederationEndpoint>();
        for (const endpoint of [...externalEndpoints, ...loopbackEndpoints]) {
          if (!endpointMap.has(endpoint.url)) endpointMap.set(endpoint.url, endpoint);
        }
        const usableEndpoints =
          endpointMap.size > 0 ? [...endpointMap.values()] : identity.endpoints;
        const selfLabel =
          typeof body.labelHint === 'string' && body.labelHint.trim().length > 0
            ? body.labelHint.trim()
            : identity.label;
        const payload = {
          v: 1,
          u: urls,
          ep: usableEndpoints,
          l: selfLabel,
          exp: ticket.expiresAt,
          t: ticket.token
        };
        const joinCode = `sidera-join://${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`;
        return wrapUiData({
          joinCode,
          urls,
          selfLabel,
          expiresAt: new Date(ticket.expiresAt).toISOString()
        });
      });

      app.post('/api/peer-transfer/join/accept-code', async (request) => {
        const body = asRecord(request.body);
        if (typeof body.joinCode !== 'string' || body.joinCode.trim().length === 0) {
          throw badRequest('joinCode must be a non-empty string', 'invalid_join_code');
        }
        const decoded = decodeJoinCode(body.joinCode.trim());
        const candidates = decoded.urls.map((url) => ({
          url,
          kind: endpointKindFromUrl(url)
        }));
        for (const endpoint of decoded.endpoints) {
          if (!candidates.some((candidate) => candidate.url === endpoint.url)) {
            candidates.push({ url: endpoint.url, kind: endpoint.kind });
          }
        }
        const winner = await raceCandidateEndpoints(candidates, JOIN_PROBE_TIMEOUT_MS);
        if (!winner) {
          throw new HttpError(
            502,
            'peer_unreachable',
            `No candidate endpoint responded within ${JOIN_PROBE_TIMEOUT_MS}ms`
          );
        }
        const localIdentity = federation.getSelfIdentity();
        const outgoingLabel =
          typeof body.machineLabel === 'string' && body.machineLabel.trim().length > 0
            ? body.machineLabel.trim()
            : localIdentity.label;
        const peerToken = randomBytes(24).toString('hex');
        let consumeResponse: Response;
        try {
          consumeResponse = await fetch(
            `${winner.url}/api/peer-transfer/join/consume`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json', accept: 'application/json' },
              body: JSON.stringify({
                joinToken: decoded.token,
                machine: {
                  machineId: localIdentity.machineId,
                  label: outgoingLabel,
                  hostname: localIdentity.hostname,
                  platform: localIdentity.platform,
                  endpoints: localIdentity.endpoints
                },
                peerToken
              })
            }
          );
        } catch (error) {
          throw new HttpError(
            502,
            'peer_unreachable',
            `Failed to consume join code: ${error instanceof Error ? error.message : String(error)}`
          );
        }
        const text = await consumeResponse.text();
        if (!consumeResponse.ok) {
          let code = 'invalid_join_code';
          let message = `Join handshake failed (${consumeResponse.status})`;
          try {
            const parsed = JSON.parse(text) as Record<string, unknown>;
            if (typeof parsed.error === 'string') code = parsed.error;
            if (typeof parsed.message === 'string') message = parsed.message;
          } catch {
            // Keep defaults.
          }
          throw new HttpError(consumeResponse.status >= 400 ? consumeResponse.status : 403, code, message);
        }
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          throw new HttpError(502, 'invalid_peer_response', 'Peer join response was not JSON');
        }
        const remoteSelf =
          typeof parsed.self === 'object' && parsed.self !== null && !Array.isArray(parsed.self)
            ? (parsed.self as Record<string, unknown>)
            : null;
        if (!remoteSelf || typeof remoteSelf.machineId !== 'string') {
          throw new HttpError(502, 'invalid_peer_response', 'Peer join response omitted self identity');
        }
        const remoteEndpoints: FederationEndpoint[] = [];
        const addEndpoint = (kind: FederationEndpointKind, url: string, label?: string): void => {
          const normalized = url.replace(/\/+$/, '');
          if (remoteEndpoints.some((entry) => entry.url === normalized)) return;
          remoteEndpoints.push({ kind, url: normalized, ...(label ? { label } : {}) });
        };
        addEndpoint(
          decoded.endpoints.find((entry) => entry.url === winner.url)?.kind ??
            endpointKindFromUrl(winner.url),
          winner.url,
          'race-winner'
        );
        const supplied = Array.isArray(remoteSelf.endpoints) ? remoteSelf.endpoints : decoded.endpoints;
        for (const entry of supplied) {
          if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
          const record = entry as Record<string, unknown>;
          if (typeof record.url !== 'string') continue;
          const kind: FederationEndpointKind =
            record.kind === 'lan' ||
            record.kind === 'overlay_ip' ||
            record.kind === 'public' ||
            record.kind === 'loopback'
              ? record.kind
              : endpointKindFromUrl(record.url);
          try {
            const url = new URL(record.url);
            if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
            addEndpoint(kind, url.href, typeof record.label === 'string' ? record.label : undefined);
          } catch {
            // Ignore invalid endpoint entries.
          }
        }
        for (const entry of decoded.endpoints) addEndpoint(entry.kind, entry.url, entry.label);
        const peerIdentity = await federation.registerPeer({
          machineId: remoteSelf.machineId,
          label:
            typeof remoteSelf.label === 'string' && remoteSelf.label.trim().length > 0
              ? remoteSelf.label
              : decoded.label,
          ...(typeof remoteSelf.alias === 'string' && remoteSelf.alias.trim().length > 0
            ? { alias: remoteSelf.alias }
            : {}),
          hostname: typeof remoteSelf.hostname === 'string' ? remoteSelf.hostname : undefined,
          platform: typeof remoteSelf.platform === 'string' ? remoteSelf.platform : undefined,
          endpoints: remoteEndpoints,
          peerToken,
          source: 'join_code',
          initiateTunnel: true
        });
        directProbeCache.set(peerIdentity.machineId, {
          direct: true,
          endpointUrl: winner.url,
          expiresAt: Date.now() + DIRECT_PROBE_CACHE_MS
        });
        if (isUiClientRequest(request)) {
          return wrapUiData({
            connectedUrl: winner.url,
            peerLabel: decoded.label || peerIdentity.label,
            machine: peerIdentity
          });
        }
        return {
          ok: true,
          machine: peerIdentity,
          self: localIdentity,
          endpoint: winner.url,
          latencyMs: winner.latencyMs
        };
      });

      app.post('/api/peer-transfer/join/consume', async (request) => {
        const body = asRecord(request.body);
        if (typeof body.joinToken !== 'string' || body.joinToken.length === 0) {
          throw forbidden('Invalid or expired join code', 'invalid_join_code');
        }
        if (!consumeJoinTicket(body.joinToken)) {
          throw forbidden('Invalid or expired join code', 'invalid_join_code');
        }
        const machineRaw = body.machine;
        if (typeof machineRaw !== 'object' || machineRaw === null || Array.isArray(machineRaw)) {
          throw badRequest('machine identity is required', 'invalid_peer_identity');
        }
        const machine = machineRaw as Record<string, unknown>;
        const machineId = typeof machine.machineId === 'string' ? machine.machineId.trim() : '';
        if (machineId.length === 0) throw badRequest('machine.machineId is required');
        if (typeof body.peerToken !== 'string' || body.peerToken.length < 16) {
          throw badRequest('peerToken is required', 'invalid_peer_token');
        }
        const endpoints = Array.isArray(machine.endpoints)
          ? machine.endpoints
              .filter(
                (entry): entry is Record<string, unknown> =>
                  typeof entry === 'object' && entry !== null && !Array.isArray(entry)
              )
              .map((entry) => {
                const url = typeof entry.url === 'string' ? entry.url : '';
                const kind: FederationEndpointKind =
                  entry.kind === 'lan' ||
                  entry.kind === 'overlay_ip' ||
                  entry.kind === 'public' ||
                  entry.kind === 'loopback'
                    ? entry.kind
                    : 'lan';
                return { kind, url, ...(typeof entry.label === 'string' ? { label: entry.label } : {}) };
              })
              .filter((entry) => entry.url.length > 0)
          : [];
        await federation.registerPeer({
          machineId,
          label: typeof machine.label === 'string' ? machine.label : machineId,
          ...(typeof machine.alias === 'string' ? { alias: machine.alias } : {}),
          ...(typeof machine.hostname === 'string' ? { hostname: machine.hostname } : {}),
          ...(typeof machine.platform === 'string' ? { platform: machine.platform } : {}),
          endpoints,
          peerToken: body.peerToken,
          source: 'join_code',
          initiateTunnel: false
        });
        return {
          accepted: true,
          self: federation.getSelfIdentity()
        };
      });

      app.post('/api/peer-transfer/join/ssh-offer', async (request) => {
        const body = asRecord(request.body);
        const machineRaw = body.machine;
        const peerToken = typeof body.peerToken === 'string' ? body.peerToken : '';
        if (
          typeof machineRaw !== 'object' ||
          machineRaw === null ||
          Array.isArray(machineRaw) ||
          peerToken.length < 16
        ) {
          throw badRequest('machine and peerToken are required');
        }
        const machine = machineRaw as Record<string, unknown>;
        if (typeof machine.machineId !== 'string' || machine.machineId.trim().length === 0) {
          throw badRequest('machine.machineId is required');
        }
        const endpoints = Array.isArray(machine.endpoints)
          ? machine.endpoints
              .filter(
                (entry): entry is Record<string, unknown> =>
                  typeof entry === 'object' && entry !== null && !Array.isArray(entry)
              )
              .map((entry) => {
                const url = typeof entry.url === 'string' ? entry.url : '';
                const kind: FederationEndpointKind =
                  entry.kind === 'lan' ||
                  entry.kind === 'overlay_ip' ||
                  entry.kind === 'public' ||
                  entry.kind === 'loopback'
                    ? entry.kind
                    : 'lan';
                return { kind, url, ...(typeof entry.label === 'string' ? { label: entry.label } : {}) };
              })
              .filter((entry) => entry.url.length > 0)
          : [];
        const peer = await federation.registerPeer({
          machineId: machine.machineId.trim(),
          label: typeof machine.label === 'string' ? machine.label : machine.machineId.trim(),
          ...(typeof machine.alias === 'string' ? { alias: machine.alias } : {}),
          ...(typeof machine.hostname === 'string' ? { hostname: machine.hostname } : {}),
          ...(typeof machine.platform === 'string' ? { platform: machine.platform } : {}),
          endpoints,
          peerToken,
          source: 'ssh',
          initiateTunnel: false
        });
        return {
          accepted: true,
          self: federation.getSelfIdentity(),
          machine: peer
        };
      });

      app.post('/api/peer-transfer/join/ssh', async (request) => {
        const body = asRecord(request.body);
        const sshTarget = validateSshTarget(body.sshTarget ?? body.sshHost);
        if (!sshTarget) {
          throw badRequest('sshTarget or sshHost is invalid', 'invalid_ssh_target');
        }
        const requestedMachineLabel =
          typeof body.machineLabel === 'string' && body.machineLabel.trim().length > 0
            ? body.machineLabel.trim()
            : typeof body.labelHint === 'string' && body.labelHint.trim().length > 0
              ? body.labelHint.trim()
              : undefined;
        let remotePort = 4519;
        if (body.remotePort !== undefined && body.remotePort !== null) {
          if (
            typeof body.remotePort !== 'number' ||
            !Number.isInteger(body.remotePort) ||
            body.remotePort <= 0 ||
            body.remotePort > 65535
          ) {
            throw badRequest('remotePort must be a valid port', 'invalid_remote_port');
          }
          remotePort = body.remotePort;
        }
        const localIdentity = federation.getSelfIdentity();
        const peerToken = randomBytes(24).toString('hex');
        const remotePayload = JSON.stringify({
          machine: {
            machineId: localIdentity.machineId,
            label: requestedMachineLabel ?? localIdentity.label,
            hostname: localIdentity.hostname,
            platform: localIdentity.platform,
            endpoints: localIdentity.endpoints
          },
          peerToken
        });
        const remoteCommand = [
          'curl',
          '-fsS',
          '-X',
          'POST',
          '-H',
          'content-type: application/json',
          '--data-binary',
          remotePayload,
          `http://127.0.0.1:${remotePort}/api/peer-transfer/join/ssh-offer`
        ];
        const executeSsh =
          typeof sshRunner.run === 'function'
            ? sshRunner.run.bind(sshRunner)
            : typeof sshRunner.exec === 'function'
              ? sshRunner.exec.bind(sshRunner)
              : null;
        if (!executeSsh) {
          throw new HttpError(502, 'ssh_join_failed', 'SSH runner is not configured');
        }
        let result;
        try {
          result = await executeSsh(sshTarget, remoteCommand);
        } catch (error) {
          throw new HttpError(
            502,
            'ssh_join_failed',
            error instanceof Error ? error.message : String(error)
          );
        }
        if (result.code !== 0) {
          throw new HttpError(
            502,
            'ssh_join_failed',
            result.stderr.trim().length > 0 ? result.stderr.trim() : `ssh exited ${result.code}`
          );
        }
        let parsed: Record<string, unknown> | null = null;
        try {
          const candidate = JSON.parse(result.stdout.trim()) as unknown;
          if (typeof candidate === 'object' && candidate !== null && !Array.isArray(candidate)) {
            parsed = candidate as Record<string, unknown>;
          }
        } catch {
          parsed = null;
        }
        const rawRemote =
          parsed?.self && typeof parsed.self === 'object' && !Array.isArray(parsed.self)
            ? (parsed.self as Record<string, unknown>)
            : parsed;
        if (!rawRemote || typeof rawRemote.machineId !== 'string' || rawRemote.machineId.trim().length === 0) {
          throw new HttpError(502, 'ssh_join_failed', 'Remote SSH join response was invalid');
        }
        const remoteEndpoints: FederationEndpoint[] = [];
        if (Array.isArray(rawRemote.endpoints)) {
          for (const entry of rawRemote.endpoints) {
            if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
            const record = entry as Record<string, unknown>;
            if (typeof record.url !== 'string') continue;
            try {
              const url = new URL(record.url);
              if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
              const kind: FederationEndpointKind =
                record.kind === 'lan' ||
                record.kind === 'overlay_ip' ||
                record.kind === 'public' ||
                record.kind === 'loopback'
                  ? record.kind
                  : endpointKindFromUrl(record.url);
              remoteEndpoints.push({
                kind,
                url: url.href.replace(/\/+$/, ''),
                ...(typeof record.label === 'string' ? { label: record.label } : {})
              });
            } catch {
              // Ignore invalid endpoint.
            }
          }
        }
        if (remoteEndpoints.length === 0) {
          const host = sshTarget.includes('@')
            ? sshTarget.slice(sshTarget.lastIndexOf('@') + 1)
            : sshTarget;
          remoteEndpoints.push({
            kind: endpointKindFromUrl(`http://${host}:${remotePort}`),
            url: `http://${host}:${remotePort}`
          });
        }
        const identity = await federation.registerPeer({
          machineId: rawRemote.machineId.trim(),
          label:
            typeof rawRemote.label === 'string' && rawRemote.label.trim().length > 0
              ? rawRemote.label
              : sshTarget,
          hostname:
            typeof rawRemote.hostname === 'string'
              ? rawRemote.hostname
              : sshTarget.split('@').pop(),
          platform: typeof rawRemote.platform === 'string' ? rawRemote.platform : undefined,
          endpoints: remoteEndpoints,
          peerToken,
          source: 'ssh',
          initiateTunnel: true
        });
        if (isUiClientRequest(request)) {
          const endpointUsed =
            remoteEndpoints[0]?.url ?? `http://${sshTarget.includes('@') ? sshTarget.slice(sshTarget.lastIndexOf('@') + 1) : sshTarget}:${remotePort}`;
          return wrapUiData({
            sshHost: sshTarget,
            direction: 'local_to_remote',
            peerMachineId: identity.machineId,
            peerLabel: identity.label,
            endpointUsed
          });
        }
        return {
          ok: true,
          machine: identity,
          self: localIdentity
        };
      });

      app.post(
        '/api/peer-transfer/uploads/chat/:chatId',
        { bodyLimit: MAX_STREAM_BYTES },
        async (request) => {
          const params = (request.params ?? {}) as { readonly chatId?: string };
          const chatId = typeof params.chatId === 'string' ? params.chatId.trim() : '';
          if (!chatId) throw badRequest('chatId is required');
          const chat = await options.chatLookup.lookupChat(chatId);
          if (!chat.exists) throw notFound(`Chat not found: ${chatId}`, 'chat_not_found');
          const query = (request.query ?? {}) as Record<string, unknown>;
          const fileName = safeFileName(
            headerString(request, 'x-sidera-filename') ??
              queryStringValue(query.filename) ??
              headerString(request, 'x-filename')
          );
          const date = new Date().toISOString().slice(0, 10);
          let targetDir: string;
          let relativeBase: string;
          if (chat.unbound || !chat.cwd) {
            targetDir = path.join(dataDir, 'chat-uploads', chatId, date);
            relativeBase = `chat-uploads/${chatId}/${date}`;
          } else {
            targetDir = path.join(chat.cwd, '.sidera-uploads', date);
            relativeBase = `.sidera-uploads/${date}`;
          }
          const destination = uniqueDestination(targetDir, fileName);
          const finalName = path.basename(destination);
          const stream = requestBodyStream(request);
          let uploaded;
          try {
            uploaded = await writeUploadStream(stream, destination, MAX_STREAM_BYTES);
          } catch (error) {
            if (error instanceof HttpError) throw error;
            throw new HttpError(400, 'upload_failed', error instanceof Error ? error.message : 'Upload failed');
          }
          const mimeType = guessMimeType(finalName);
          return {
            relativePath: `${relativeBase}/${finalName}`,
            absolutePath: uploaded.finalPath,
            sizeBytes: uploaded.bytes,
            mimeType,
            isImage: isImageMime(mimeType, finalName),
            fileName: finalName,
            chatId
          };
        }
      );

      app.post(
        '/api/peer-transfer/uploads/workspace/:chatId',
        { bodyLimit: MAX_STREAM_BYTES },
        async (request) => {
          const params = (request.params ?? {}) as { readonly chatId?: string };
          const chatId = typeof params.chatId === 'string' ? params.chatId.trim() : '';
          if (!chatId) throw badRequest('chatId is required');
          const chat = await options.chatLookup.lookupChat(chatId);
          if (!chat.exists) throw notFound(`Chat not found: ${chatId}`, 'chat_not_found');
          if (chat.unbound || !chat.cwd) {
            throw badRequest('Chat has no bound workspace cwd', 'workspace_unavailable');
          }
          const query = (request.query ?? {}) as Record<string, unknown>;
          const targetDirRaw = queryStringValue(query.targetDir) ?? '';
          const targetRoot = safeRelativeInside(chat.cwd, targetDirRaw, true);
          fs.mkdirSync(targetRoot, { recursive: true, mode: 0o700 });
          const archive =
            queryStringValue(query.archive) === 'tgz' ||
            queryStringValue(query.archive) === 'tar.gz';
          const stream = requestBodyStream(request);
          if (archive) {
            const archiveBase = path.join(
              targetRoot,
              `.sidera-upload-${randomBytes(6).toString('hex')}.tar.gz`
            );
            let uploadedPath: string | null = null;
            try {
              const uploaded = await writeUploadStream(stream, archiveBase, MAX_STREAM_BYTES);
              uploadedPath = uploaded.finalPath;
              const gunzip = zlib.createGunzip();
              const archiveStream = fs.createReadStream(uploaded.finalPath);
              archiveStream.on('error', (error) => gunzip.destroy(error));
              archiveStream.pipe(gunzip);
              const extractResult = await extractTarStream(gunzip, targetRoot);
              fs.rmSync(uploaded.finalPath, { force: true });
              uploadedPath = null;
              return {
                uploaded: true,
                archive: true,
                targetDir: relativePosix(chat.cwd, targetRoot),
                entries: extractResult.entries,
                sizeBytes: extractResult.bytes,
                extractedFiles: extractResult.files
              };
            } catch (error) {
              if (uploadedPath) {
                try {
                  fs.rmSync(uploadedPath, { force: true });
                } catch {
                  // Ignore cleanup errors.
                }
              }
              if (error instanceof TarSecurityError) {
                throw badRequest(error.message, error.code);
              }
              if (error instanceof HttpError) throw error;
              throw new HttpError(400, 'upload_failed', error instanceof Error ? error.message : 'Upload failed');
            }
          }
          const fileName = safeFileName(
            headerString(request, 'x-sidera-filename') ??
              queryStringValue(query.filename) ??
              headerString(request, 'x-filename')
          );
          const destination = uniqueDestination(targetRoot, fileName);
          const finalName = path.basename(destination);
          const uploaded = await writeUploadStream(stream, destination, MAX_STREAM_BYTES);
          const mimeType = guessMimeType(finalName);
          return {
            uploaded: true,
            archive: false,
            relativePath: relativePosix(chat.cwd, uploaded.finalPath),
            absolutePath: uploaded.finalPath,
            targetDir: relativePosix(chat.cwd, targetRoot),
            fileName: finalName,
            sizeBytes: uploaded.bytes,
            mimeType,
            isImage: isImageMime(mimeType, finalName)
          };
        }
      );

      app.get('/api/peer-transfer/downloads/workspace/:chatId', async (request, reply) => {
        const params = (request.params ?? {}) as { readonly chatId?: string };
        const chatId = typeof params.chatId === 'string' ? params.chatId.trim() : '';
        if (!chatId) throw badRequest('chatId is required');
        const chat = await options.chatLookup.lookupChat(chatId);
        if (!chat.exists) throw notFound(`Chat not found: ${chatId}`, 'chat_not_found');
        if (chat.unbound || !chat.cwd) {
          throw badRequest('Chat has no bound workspace cwd', 'workspace_unavailable');
        }
        const query = (request.query ?? {}) as Record<string, unknown>;
        const rawPath = queryStringValue(query.path) ?? '';
        if (rawPath.length === 0) throw badRequest('path is required', 'invalid_path');
        const target = safeRelativeInside(chat.cwd, rawPath, false);
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(target);
        } catch {
          throw notFound('Workspace path not found', 'file_not_found');
        }
        if (stat.isSymbolicLink()) {
          throw forbidden('Symlinks cannot be downloaded', 'symlink_forbidden');
        }
        const realRoot = fs.realpathSync(chat.cwd);
        const realTarget = fs.realpathSync(target);
        if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) {
          throw forbidden('Path escapes workspace', 'invalid_path');
        }
        if (stat.isFile()) {
          const fileName = path.basename(target);
          reply
            .code(200)
            .header('content-type', guessMimeType(fileName))
            .header('content-length', String(stat.size))
            .header('content-disposition', contentDispositionAttachment(fileName));
          return reply.send(fs.createReadStream(realTarget));
        }
        if (stat.isDirectory()) {
          const folderName = path.basename(target);
          reply
            .code(200)
            .header('content-type', 'application/gzip')
            .header(
              'content-disposition',
              contentDispositionAttachment(`${folderName}.tar.gz`)
            );
          return reply.send(createTarGzipStream(realTarget, folderName));
        }
        throw badRequest('Unsupported workspace path type', 'invalid_source');
      });

      app.post('/api/peer-transfer/transfers', async (request) => {
        return enqueueTransfer(request);
      });

      app.get('/api/peer-transfer/transfers', async () => {
        const list = [...jobs.values()]
          .sort((a, b) => b.queuedAt.localeCompare(a.queuedAt))
          .map((job) => publicJob(job));
        return { transfers: list };
      });

      app.post('/api/peer-transfer/transfers/:transferId/cancel', async (request) => {
        const params = (request.params ?? {}) as { readonly transferId?: string };
        const transferId = typeof params.transferId === 'string' ? params.transferId.trim() : '';
        if (!transferId) throw badRequest('transferId is required');
        const job = jobs.get(transferId);
        if (!job) throw notFound(`Transfer not found: ${transferId}`, 'transfer_not_found');
        if (job.status === 'queued' || job.status === 'running') {
          const controller = activeControllers.get(job.id);
          controller?.abort();
          job.status = 'cancelled';
          job.error = 'Transfer cancelled';
          job.finishedAt = new Date().toISOString();
          activeControllers.delete(job.id);
          emitJobUpdate(job);
        }
        return { cancelled: true, transfer: publicJob(job) };
      });

      app.post('/api/peer-transfer/send', async (request, reply) => {
        const body = asRecord(request.body);
        const targetMachineId =
          typeof body.targetMachineId === 'string' ? body.targetMachineId.trim() : '';
        if (!targetMachineId) throw badRequest('targetMachineId is required');
        const peer = federation.getPeer(targetMachineId);
        if (!peer) throw notFound(`Unknown peer machine: ${targetMachineId}`, 'machine_not_found');
        if (typeof body.sourcePath !== 'string' || body.sourcePath.trim().length === 0) {
          throw badRequest('sourcePath is required');
        }
        const sourceChatId =
          typeof body.sourceChatId === 'string' && body.sourceChatId.trim().length > 0
            ? body.sourceChatId.trim()
            : undefined;
        const placement = body.placement === 'workspace_relative' ? 'workspace_relative' : body.placement === 'inbox' || body.placement === undefined ? 'inbox' : null;
        if (!placement) {
          throw badRequest('placement must be inbox or workspace_relative');
        }
        let source: { readonly absolutePath: string; readonly stat: fs.Stats };
        try {
          source = await resolveSourcePath({
            ...(sourceChatId ? { sourceChatId } : {}),
            sourcePath: body.sourcePath.trim(),
            authMode: request.accessContext?.authMode
          });
        } catch (error) {
          if (error instanceof HttpError) throw error;
          throw notFound('sourcePath was not found', 'source_not_found');
        }
        const isDirectory = source.stat.isDirectory();
        if (!isDirectory && !source.stat.isFile()) {
          throw badRequest('sourcePath must be a regular file or directory', 'invalid_source');
        }
        let fileName = path.basename(source.absolutePath);
        const validateRel = (raw: string): string => {
          const normalized = raw.replace(/\\/g, '/').replace(/^\.\/+/, '');
          if (
            normalized.includes('\0') ||
            path.isAbsolute(raw) ||
            /^[A-Za-z]:/.test(raw) ||
            normalized.split('/').some((segment) => segment === '..')
          ) {
            throw badRequest('Target path must be a safe relative path', 'invalid_path');
          }
          return normalized;
        };
        let targetDir = '';
        if (placement === 'workspace_relative') {
          if (typeof body.targetRelativePath === 'string' && body.targetRelativePath.trim().length > 0) {
            const rel = validateRel(body.targetRelativePath.trim());
            const slash = rel.lastIndexOf('/');
            if (slash >= 0) {
              targetDir = rel.slice(0, slash);
              const base = rel.slice(slash + 1);
              if (base) fileName = base;
            } else if (rel.length > 0) {
              fileName = rel;
            }
          } else if (typeof body.targetDirectory === 'string' && body.targetDirectory.trim().length > 0) {
            targetDir = validateRel(body.targetDirectory.trim());
          }
        }
        const bytesTotal = isDirectory ? directorySizeBytes(source.absolutePath) : source.stat.size;
        const direct = await probeDirect(targetMachineId);
        const relay = !direct.direct;
        const matchedEndpoint = peer.endpoints.find((endpoint) => endpoint.url === direct.endpointUrl);
        const routeUsed = relay
          ? 'hub_relay'
          : matchedEndpoint?.kind === 'overlay_ip'
            ? 'overlay_p2p'
            : 'lan_p2p';
        const policy = federation.getTrafficPolicy?.();
        const softSingleLimitBytes = policy?.softSingleLimitBytes ?? RELAY_GUARD_BYTES;
        const confirmRelay = body.confirmRelay === true;
        if (relay && bytesTotal > softSingleLimitBytes && !confirmRelay) {
          return reply.code(409).send({
            error: 'relay_confirmation_required',
            message: '当前未走通直连，经中转将消耗公网流量',
            sizeBytes: bytesTotal,
            softSingleLimitBytes
          });
        }
        const job: TransferJobInternal = {
          id: `job_${randomUUID()}`,
          kind: 'p2p-transfer',
          status: 'queued',
          targetMachineId,
          targetLabel: peer.label,
          ...(sourceChatId ? { sourceChatId } : {}),
          sourcePath: body.sourcePath.trim(),
          targetScope: placement === 'workspace_relative' ? 'workspace_relative' : 'downloads',
          targetDir,
          fileName,
          direction: 'send',
          uiDirection: 'send',
          routeUsed,
          isDirectory,
          relay,
          bytesTotal,
          bytesTransferred: 0,
          speedBps: 0,
          progress: 0,
          confirmRelayOver20Mb: confirmRelay,
          queuedAt: new Date().toISOString()
        };
        jobs.set(job.id, job);
        emitJobUpdate(job);
        void runTransferJob(job, source);
        return wrapUiData({ job: toUiJob(job) });
      });

      app.post(
        '/api/peer-transfer/upload-to-machine',
        { bodyLimit: MAX_STREAM_BYTES },
        async (request, reply) => {
          const query = (request.query ?? {}) as Record<string, unknown>;
          const targetMachineId = (queryStringValue(query.targetMachineId) ?? '').trim();
          if (!targetMachineId) throw badRequest('targetMachineId is required');
          const peer = federation.getPeer(targetMachineId);
          if (!peer) throw notFound(`Unknown peer machine: ${targetMachineId}`, 'machine_not_found');
          const fileName = safeFileName(
            headerString(request, 'x-filename') ??
              headerString(request, 'x-sidera-filename') ??
              queryStringValue(query.filename)
          );
          const buffer = await readBodyBuffer(request.body, MAX_STREAM_BYTES);
          const sizeBytes = buffer.length;
          const direct = await probeDirect(targetMachineId);
          const relay = !direct.direct;
          const matchedEndpoint = peer.endpoints.find((endpoint) => endpoint.url === direct.endpointUrl);
          const routeUsed = relay
            ? 'hub_relay'
            : matchedEndpoint?.kind === 'overlay_ip'
              ? 'overlay_p2p'
              : 'lan_p2p';
          const policy = federation.getTrafficPolicy?.();
          const softSingleLimitBytes = policy?.softSingleLimitBytes ?? RELAY_GUARD_BYTES;
          const confirmRelay =
            queryStringValue(query.confirmRelay) === '1' ||
            queryStringValue(query.confirmRelay) === 'true' ||
            headerString(request, 'x-confirm-relay') === '1';
          if (relay && sizeBytes > softSingleLimitBytes && !confirmRelay) {
            return reply.code(409).send({
              error: 'relay_confirmation_required',
              message: '当前未走通直连，经中转将消耗公网流量',
              sizeBytes,
              softSingleLimitBytes
            });
          }
          const job: TransferJobInternal = {
            id: `job_${randomUUID()}`,
            kind: 'p2p-transfer',
            status: 'running',
            targetMachineId,
            targetLabel: peer.label,
            sourcePath: fileName,
            targetScope: 'downloads',
            targetDir: '',
            fileName,
            direction: 'receive',
            uiDirection: 'upload_to_machine',
            routeUsed,
            isDirectory: false,
            relay,
            bytesTotal: sizeBytes,
            bytesTransferred: 0,
            speedBps: 0,
            progress: 0,
            confirmRelayOver20Mb: confirmRelay,
            queuedAt: new Date().toISOString(),
            startedAt: new Date().toISOString()
          };
          jobs.set(job.id, job);
          emitJobUpdate(job);
          try {
            const transport = relay ? 'tunnel' : 'auto';
            const ticket = await issueTransferTicket(
              targetMachineId,
              { targetScope: 'downloads', targetDir: '', fileName },
              transport
            );
            if (!ticket) {
              throw new HttpError(502, 'peer_unreachable', 'Target machine could not issue a transfer ticket');
            }
            const response = await federation.requestPeer(targetMachineId, {
              method: 'POST',
              path: ticket.receiverPath,
              headers: {
                'content-type': 'application/x-sidera-stream',
                'x-sidera-filename': encodeURIComponent(fileName)
              },
              body: buffer,
              timeoutMs: 60_000,
              transport
            });
            const text = await readResponseText(response).catch(() => '');
            if (response.statusCode < 200 || response.statusCode >= 300) {
              throw new HttpError(
                response.statusCode >= 400 ? response.statusCode : 502,
                'airdrop_failed',
                text || `Target rejected airdrop (${response.statusCode})`
              );
            }
            job.bytesTransferred = sizeBytes;
            job.progress = 1;
            job.status = 'succeeded';
            job.finishedAt = new Date().toISOString();
            emitJobUpdate(job);
            return wrapUiData({
              ok: true,
              machineId: targetMachineId,
              filename: fileName,
              routeUsed
            });
          } catch (error) {
            job.status = 'failed';
            job.error = error instanceof Error ? error.message : String(error);
            job.finishedAt = new Date().toISOString();
            emitJobUpdate(job);
            throw error;
          }
        }
      );

      app.get('/api/peer-transfer/jobs', async () => {
        const list = [...jobs.values()]
          .sort((a, b) => b.queuedAt.localeCompare(a.queuedAt))
          .map((job) => toUiJob(job));
        return wrapUiData({ jobs: list });
      });

      app.post('/api/peer-transfer/jobs/:jobId/cancel', async (request) => {
        const params = (request.params ?? {}) as { readonly jobId?: string };
        const jobId = typeof params.jobId === 'string' ? params.jobId.trim() : '';
        if (!jobId) throw badRequest('jobId is required');
        const job = jobs.get(jobId);
        if (!job) throw notFound(`Transfer job not found: ${jobId}`, 'job_not_found');
        if (job.status === 'queued' || job.status === 'running') {
          const controller = activeControllers.get(job.id);
          controller?.abort();
          job.status = 'cancelled';
          job.error = 'Transfer cancelled';
          job.finishedAt = new Date().toISOString();
          activeControllers.delete(job.id);
          emitJobUpdate(job);
        }
        return wrapUiData({ cancelled: true, job: toUiJob(job) });
      });

      app.get('/api/peer-transfer/events', async (_request, reply) => {
        const stream = openSseStream(reply);
        jobStreams.add(stream);
        const cleanup = (): void => {
          jobStreams.delete(stream);
        };
        reply.raw.once('close', cleanup);
        if (stream.closed) cleanup();
      });

      app.post('/api/peer-transfer/peer/ticket', async (request) => {
        const body = asRecord(request.body);
        const targetScope =
          body.targetScope === 'workspace_relative' ? 'workspace_relative' : 'downloads';
        const targetDir =
          typeof body.targetDir === 'string' && body.targetDir.trim().length > 0
            ? body.targetDir.trim()
            : '';
        if (targetDir.includes('\0') || path.isAbsolute(targetDir) || targetDir.split(/[\\/]/).includes('..')) {
          throw badRequest('targetDir is invalid', 'invalid_path');
        }
        const fileName = safeFileName(body.fileName);
        const ticket = randomBytes(18).toString('hex');
        transferTickets.set(ticket, {
          ticket,
          targetScope,
          targetDir,
          fileName,
          expiresAt: Date.now() + MAX_TICKET_AGE_MS
        });
        while (transferTickets.size > 256) {
          const first = transferTickets.keys().next().value;
          if (typeof first !== 'string') break;
          transferTickets.delete(first);
        }
        return {
          ticket,
          expiresAt: new Date(Date.now() + MAX_TICKET_AGE_MS).toISOString()
        };
      });

      app.post(
        '/api/peer-transfer/peer/receive',
        { bodyLimit: MAX_STREAM_BYTES },
        async (request) => {
          const query = (request.query ?? {}) as Record<string, unknown>;
          const ticketValue = queryStringValue(query.ticket) ?? '';
          const ticket = transferTickets.get(ticketValue);
          if (!ticket || ticket.expiresAt <= Date.now()) {
            if (ticket) transferTickets.delete(ticketValue);
            throw forbidden('Invalid or expired transfer ticket', 'invalid_transfer_ticket');
          }
          transferTickets.delete(ticketValue);
          const stream = requestBodyStream(request);
          const scopeRaw = queryStringValue(query.scope) ?? ticket.targetScope;
          const targetScope =
            scopeRaw === 'workspace_relative' ? 'workspace_relative' : 'downloads';
          const rawDir = queryStringValue(query.dir) ?? ticket.targetDir;
          const fileName = safeFileName(queryStringValue(query.filename) ?? ticket.fileName);
          const archive = queryStringValue(query.archive) === 'tgz';
          let targetRoot: string;
          if (targetScope === 'downloads') {
            targetRoot = path.join(dataDir, 'downloads');
          } else {
            const base = path.resolve(options.chatLookup.getDefaultWorkspaceCwd());
            targetRoot = safeRelativeInside(base, rawDir, true);
          }
          fs.mkdirSync(targetRoot, { recursive: true, mode: 0o700 });
          if (archive) {
            const archivePath = uniqueDestination(
              targetRoot,
              fileName.endsWith('.tar.gz') ? fileName : `${fileName}.tar.gz`
            );
            const uploaded = await writeUploadStream(stream, archivePath, MAX_STREAM_BYTES);
            if (targetScope === 'workspace_relative') {
              const gunzip = zlib.createGunzip();
              const archiveStream = fs.createReadStream(uploaded.finalPath);
              archiveStream.on('error', (error) => gunzip.destroy(error));
              archiveStream.pipe(gunzip);
              const extractResult = await extractTarStream(gunzip, targetRoot);
              fs.rmSync(uploaded.finalPath, { force: true });
              return {
                ok: true,
                targetScope,
                extracted: true,
                entries: extractResult.entries,
                bytes: extractResult.bytes,
                targetDir: relativePosix(targetRoot, targetRoot)
              };
            }
            return {
              ok: true,
              targetScope,
              archivePath: uploaded.finalPath,
              bytes: uploaded.bytes
            };
          }
          const destination = uniqueDestination(targetRoot, fileName);
          const uploaded = await writeUploadStream(stream, destination, MAX_STREAM_BYTES);
          return {
            ok: true,
            targetScope,
            path: uploaded.finalPath,
            bytes: uploaded.bytes
          };
        }
      );

      app.post('/api/peer-transfer/peer/cancel', async (request) => {
        const body = asRecord(request.body);
        const transferId = typeof body.transferId === 'string' ? body.transferId.trim() : '';
        if (transferId) {
          const controller = activeControllers.get(transferId);
          controller?.abort();
        }
        return { ok: true };
      });

      app.post(
        '/api/peer-transfer/uploads/machine/:machineId',
        { bodyLimit: MAX_STREAM_BYTES },
        async (request) => {
          const params = (request.params ?? {}) as { readonly machineId?: string };
          const machineId = typeof params.machineId === 'string' ? params.machineId.trim() : '';
          if (!machineId) throw badRequest('machineId is required');
          const peer = federation.getPeer(machineId);
          if (!peer) throw notFound(`Unknown peer machine: ${machineId}`, 'machine_not_found');
          const query = (request.query ?? {}) as Record<string, unknown>;
          const fileName = safeFileName(
            headerString(request, 'x-sidera-filename') ??
              queryStringValue(query.filename) ??
              headerString(request, 'x-filename')
          );
          const ticket = await issueTransferTicket(machineId, {
            targetScope: 'downloads',
            targetDir: '',
            fileName
          });
          if (!ticket) {
            throw new HttpError(502, 'peer_unreachable', 'Target machine could not issue a transfer ticket');
          }
          const stream = requestBodyStream(request);
          const response = await federation.requestPeer(machineId, {
            method: 'POST',
            path: ticket.receiverPath,
            headers: {
              'content-type': 'application/x-sidera-stream',
              'x-sidera-filename': encodeURIComponent(fileName)
            },
            body: stream,
            timeoutMs: 60_000
          });
          const text = await readResponseText(response).catch(() => '');
          if (response.statusCode !== 200) {
            throw new HttpError(
              response.statusCode >= 400 ? response.statusCode : 502,
              'airdrop_failed',
              text || `Target rejected airdrop (${response.statusCode})`
            );
          }
          return {
            ok: true,
            machineId,
            fileName,
            result: text.length > 0 ? JSON.parse(text) : null
          };
        }
      );
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      joinTickets.length = 0;
      transferTickets.clear();
      directProbeCache.clear();
      for (const stream of [...jobStreams]) stream.close();
      jobStreams.clear();
      for (const controller of activeControllers.values()) {
        try {
          controller.abort();
        } catch {
          // Ignore abort failures.
        }
      }
      activeControllers.clear();
      for (const job of jobs.values()) {
        if (job.status === 'queued' || job.status === 'running') {
          job.status = 'cancelled';
          job.finishedAt = new Date().toISOString();
        }
      }
    }
  };

  return module;
}
