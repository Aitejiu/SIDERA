import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  createReadStream,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync
} from 'node:fs';
import { open as openFile, type FileHandle } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { Readable } from 'node:stream';

import type { ChatModule } from '@sidera/chat';
import type { FastifyInstance } from 'fastify';

import {
  DEFAULT_SOFT_SINGLE_LIMIT_BYTES,
  type FederationCoordinator,
  type PeerEndpointCandidate
} from '../federation/index.js';
import type { RemoteAccessManager } from '../remote-access/index.js';
import {
  WorkspaceInspectorError,
  resolveChatAuthorizedTarget,
  verifyResolvedChatTargetIdentity
} from '../workspace-inspector.js';
import type { WorkspaceRootRegistry } from '../workspace-root-registry.js';
import {
  DEFAULT_JOIN_CODE_TTL_MS,
  HEALTH_PROBE_TIMEOUT_MS,
  PeerTransferError,
  decodeJoinCode,
  defaultSshRunner,
  encodeJoinCode,
  isLoopbackUrlHost,
  isMetadataHostname,
  normalizeJoinCandidateUrl,
  orderJoinCandidateUrls,
  parseRemotePortInput,
  probeHttpHealth,
  raceProbeHealthUrls,
  sanitizeJoinCandidateUrls,
  validateSshHostInput,
  type SshRunner
} from './join-codec.js';
import {
  assertNotInsideServerDataDir,
  assertSegmentsAllowed,
  assertValidChatId,
  decodeFilenameHeader,
  ensureSafeDirectoryChain,
  formatUtcDate,
  isWithinDirectoryRoot,
  parseSafeRelativePath,
  resolveAuthorizedAbsoluteTarget,
  resolveChatWorkspaceRootForWrite,
  validateAuthorizedDirectoryTarget,
  validatePlainFilename,
  type WorkspaceUploadDto
} from './streaming-upload.js';
import { createTarGzStream, extractTarGzToDirectory } from './tar-stream.js';

export const RECEIVE_TICKET_TTL_MS = 120_000;
export const WORKSPACE_UPLOAD_TICKET_TTL_MS = 120_000;
export const ROUTE_CACHE_TTL_MS = 5 * 60 * 1000;
export const ROUTE_PROBE_TIMEOUT_MS = HEALTH_PROBE_TIMEOUT_MS;
export const MAX_STREAM_BYTES = 10 * 1024 * 1024 * 1024;
export const DEFAULT_UPLOAD_IDLE_TIMEOUT_MS = 15_000;

export type PeerTransferRouteUsed = 'overlay_p2p' | 'lan_p2p' | 'p2p' | 'hub_relay';
export type PeerTransferJobStatus =
  | 'preparing'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface PeerTransferJobDto {
  readonly jobId: string;
  readonly direction: 'send' | 'upload_to_machine';
  readonly sourceChatId: string | null;
  readonly sourcePath: string | null;
  readonly targetMachineId: string;
  readonly targetLabel: string | null;
  readonly filename: string;
  readonly kind: 'file' | 'folder';
  readonly sizeBytes: number | null;
  readonly transferredBytes: number;
  readonly sha256: string | null;
  readonly routeUsed: PeerTransferRouteUsed | null;
  readonly status: PeerTransferJobStatus;
  readonly error: string | null;
  readonly errorCode: string | null;
  readonly savedPath: string | null;
  readonly bytesPerSecond: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface DirectEndpointCandidate {
  readonly kind: string;
  readonly address: string;
  readonly url: string;
}

export interface PeerTransferServiceDeps {
  readonly app: FastifyInstance;
  readonly dataDir: string;
  readonly chat: ChatModule;
  readonly workspaceRoots: WorkspaceRootRegistry;
  readonly remoteAccess: RemoteAccessManager;
  readonly federation: FederationCoordinator;
  readonly allowLoopbackPeers: boolean;
  readonly sshRunner?: SshRunner;
  readonly uploadIdleTimeoutMs?: number;
}

interface ReceiveTicketRecord {
  readonly ticketId: string;
  readonly secret: string;
  readonly expiresAtMs: number;
  readonly placement: 'inbox' | 'workspace_relative';
  readonly targetDirectoryCanonical: string | null;
  readonly targetRelativePath: string | null;
  readonly archive: boolean;
  readonly filename: string;
  consumed: boolean;
  consumedAtMs: number | null;
}

export interface WorkspaceUploadTicketRecord {
  readonly ticketId: string;
  readonly secret: string;
  readonly expiresAtMs: number;
  readonly chatId: string;
  readonly targetSubdir: string | undefined;
  readonly overwrite: boolean;
  readonly filename: string;
  readonly expectedBytes: number | undefined;
  consumed: boolean;
  aborted: boolean;
  completed: boolean;
  readonly abort: AbortController;
}

interface MutableJob {
  readonly jobId: string;
  readonly direction: 'send' | 'upload_to_machine';
  readonly sourceChatId: string | null;
  readonly sourcePath: string | null;
  readonly targetMachineId: string;
  readonly targetLabel: string | null;
  readonly filename: string;
  readonly kind: 'file' | 'folder';
  sizeBytes: number | null;
  transferredBytes: number;
  sha256: string | null;
  routeUsed: PeerTransferRouteUsed | null;
  status: PeerTransferJobStatus;
  error: string | null;
  errorCode: string | null;
  savedPath: string | null;
  bytesPerSecond: number;
  readonly createdAt: string;
  updatedAt: string;
  readonly startedAtMs: number;
  readonly abort: AbortController;
}

interface RouteCacheEntry {
  readonly endpoint: DirectEndpointCandidate;
  readonly expiresAtMs: number;
}

interface SshRemoteResponse {
  readonly statusCode: number;
  readonly body: Record<string, unknown>;
}

interface PreparedSource {
  readonly kind: 'file' | 'folder';
  readonly archive: boolean;
  readonly fileName: string;
  readonly resolvedPath: string;
  readonly sizeBytes: number | null;
  readonly estimatedSizeBytes: number;
  readonly ownsStream?: boolean;
  readonly openStream: () => Readable;
}

class TransferCancelledError extends Error {
  constructor() {
    super('Transfer cancelled.');
    this.name = 'TransferCancelledError';
  }
}

class TransferNetworkError extends Error {
  readonly outcomeUnknown: boolean;
  readonly sourceConsumed: boolean;

  constructor(message: string, outcomeUnknown = false, sourceConsumed = false) {
    super(message);
    this.name = 'TransferNetworkError';
    this.outcomeUnknown = outcomeUnknown;
    this.sourceConsumed = sourceConsumed;
  }
}

function transferOutcomeUnknownError(): PeerTransferError {
  return new PeerTransferError(
    502,
    'transfer_outcome_unknown',
    'Target response was lost after payload delivery started; to avoid duplicate files the transfer was not retried automatically.',
    { outcomeUnknown: true }
  );
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function headerSingle(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

function parseHttpJsonBody(buf: Buffer): Record<string, unknown> | undefined {
  if (buf.byteLength === 0) return undefined;
  try {
    const parsed = JSON.parse(buf.toString('utf8')) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '::1') return true;
  const parts = host.split('.').map((part) => Number(part));
  if (parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    const [a, b] = parts as [number, number, number, number];
    return (
      a === 127 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  return host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:');
}

function routeUsedForEndpoint(endpoint: DirectEndpointCandidate): PeerTransferRouteUsed {
  if (endpoint.kind === 'overlay_ip') return 'overlay_p2p';
  if (endpoint.kind === 'lan') return 'lan_p2p';
  const url = new URL(endpoint.url);
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const parts = host.split('.').map((part) => Number(part));
  if (parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    const [a, b] = parts as [number, number, number, number];
    if (a === 100 && b >= 64 && b <= 127) return 'overlay_p2p';
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
      return 'lan_p2p';
    }
  }
  if (host.startsWith('fd7a:')) return 'overlay_p2p';
  return 'p2p';
}

function normalizeEndpointCandidate(
  raw: unknown,
  allowLoopbackPeers: boolean
): DirectEndpointCandidate | null {
  let urlRaw: string | undefined;
  let kindRaw: string | undefined;
  let addressRaw: string | undefined;
  if (typeof raw === 'string') {
    urlRaw = raw;
  } else if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.url === 'string') urlRaw = obj.url;
    if (typeof obj.kind === 'string') kindRaw = obj.kind;
    if (typeof obj.address === 'string') addressRaw = obj.address;
  }
  if (urlRaw === undefined) return null;
  const normalized = normalizeJoinCandidateUrl(urlRaw);
  if (normalized === null) return null;
  const url = new URL(normalized);
  if (isMetadataHostname(url.hostname)) return null;
  if (isLoopbackUrlHost(url) && !allowLoopbackPeers) return null;
  if (kindRaw === 'webrtc_ice' || kindRaw === 'hub_relay') return null;
  const kind =
    kindRaw === 'overlay_ip' || kindRaw === 'lan' || kindRaw === 'public'
      ? kindRaw
      : isPrivateOrLoopbackHost(url.hostname)
        ? 'lan'
        : 'public';
  return {
    kind,
    address: addressRaw !== undefined && addressRaw !== '' ? addressRaw : url.hostname,
    url: normalized
  };
}

function estimateDirectoryBytes(rootDir: string): number {
  let total = 0;
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const lower = name.toLowerCase();
      if (lower === '.git' || lower === '.ssh') continue;
      const full = path.join(dir, name);
      let stat;
      try {
        stat = lstatSync(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) stack.push(full);
      else if (stat.isFile()) total += stat.size;
      if (total > Number.MAX_SAFE_INTEGER / 2) return total;
    }
  }
  return total;
}

function buildDeduplicatedName(filename: string, attempt: number): string {
  if (attempt === 0) return filename;
  const parsed = path.posix.parse(filename);
  const suffix = `-${attempt}`;
  const maxStemLength = Math.max(1, 255 - parsed.ext.length - suffix.length);
  const stem = parsed.name.slice(0, maxStemLength);
  return `${stem}${suffix}${parsed.ext}`;
}

function moveDirectoryContents(sourceDir: string, destDir: string): void {
  const names = readdirSync(sourceDir);
  for (const name of names) {
    const from = path.join(sourceDir, name);
    const to = path.join(destDir, name);
    const fromStat = lstatSync(from);
    if (fromStat.isSymbolicLink()) {
      throw new PeerTransferError(
        400,
        'invalid_tar_entry',
        'Symbolic links are not permitted during folder merge.'
      );
    }
    let existing;
    try {
      existing = lstatSync(to);
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') throw error;
      existing = undefined;
    }
    if (existing !== undefined && existing.isSymbolicLink()) {
      throw new PeerTransferError(
        403,
        'project_not_authorized',
        'Destination contains a symbolic link; refusing folder merge.'
      );
    }
    if (fromStat.isDirectory()) {
      if (existing !== undefined && !existing.isDirectory()) {
        throw new PeerTransferError(
          400,
          'invalid_tar_entry',
          'Destination conflict between file and directory during folder merge.'
        );
      }
      if (existing === undefined) {
        renameSync(from, to);
      } else {
        moveDirectoryContents(from, to);
      }
    } else if (fromStat.isFile()) {
      if (existing !== undefined && existing.isDirectory()) {
        throw new PeerTransferError(
          400,
          'invalid_tar_entry',
          'Destination conflict between directory and file during folder merge.'
        );
      }
      renameSync(from, to);
    }
  }
}

export class PeerTransferService {
  readonly #deps: PeerTransferServiceDeps;
  readonly #sshRunner: SshRunner;
  readonly #ticketsByHash = new Map<string, ReceiveTicketRecord>();
  readonly #workspaceUploadTicketsById = new Map<string, WorkspaceUploadTicketRecord>();
  readonly #workspaceUploadTicketsByHash = new Map<string, string>();
  readonly #routeCache = new Map<string, RouteCacheEntry>();
  readonly #probeCounts = new Map<string, number>();
  readonly #jobs = new Map<string, MutableJob>();
  readonly #listeners = new Set<(job: PeerTransferJobDto) => void>();
  #closed = false;

  constructor(deps: PeerTransferServiceDeps) {
    this.#deps = deps;
    this.#sshRunner = deps.sshRunner ?? defaultSshRunner;
  }

  get deps(): PeerTransferServiceDeps {
    return this.#deps;
  }

  get subscriberCount(): number {
    return this.#listeners.size;
  }

  get uploadIdleTimeoutMs(): number {
    const value = this.#deps.uploadIdleTimeoutMs;
    return typeof value === 'number' && Number.isFinite(value) && value > 0
      ? value
      : DEFAULT_UPLOAD_IDLE_TIMEOUT_MS;
  }

  getLocalPort(): number | null {
    const address = this.#deps.app.server.address();
    if (address === null || typeof address === 'string') return null;
    return (address as AddressInfo).port || null;
  }

  #localOrigin(): string | null {
    const port = this.getLocalPort();
    return port === null ? null : `http://127.0.0.1:${port}`;
  }

  #localEndpointCandidates(): DirectEndpointCandidate[] {
    const status = this.#deps.federation.getStatus();
    const rawEndpoints = Array.isArray(status.self.endpoints) ? status.self.endpoints : [];
    const out: DirectEndpointCandidate[] = [];
    const seen = new Set<string>();
    for (const raw of rawEndpoints) {
      const normalized = normalizeEndpointCandidate(raw, this.#deps.allowLoopbackPeers);
      if (normalized === null || seen.has(normalized.url)) continue;
      seen.add(normalized.url);
      out.push(normalized);
    }
    if (this.#deps.allowLoopbackPeers) {
      const port = this.getLocalPort();
      if (port !== null) {
        const url = `http://127.0.0.1:${port}`;
        if (!seen.has(url)) {
          out.push({ kind: 'lan', address: '127.0.0.1', url });
          seen.add(url);
        }
      }
    }
    if (out.length === 0) {
      const hubUrl = status.uplink.hubUrl;
      if (typeof hubUrl === 'string' && hubUrl.trim() !== '') {
        const normalized = normalizeJoinCandidateUrl(hubUrl);
        if (normalized !== null) {
          const parsed = new URL(normalized);
          out.push({ kind: 'public', address: parsed.hostname, url: parsed.origin });
        }
      }
    }
    const orderedUrls = orderJoinCandidateUrls(
      out.map((candidate) => ({ url: candidate.url, kind: candidate.kind }))
    );
    const byUrl = new Map(out.map((candidate) => [candidate.url, candidate]));
    return orderedUrls
      .map((url) => byUrl.get(url))
      .filter((candidate): candidate is DirectEndpointCandidate => candidate !== undefined);
  }

  #collectJoinUrls(): string[] {
    const candidates = this.#localEndpointCandidates();
    return sanitizeJoinCandidateUrls(
      candidates.map((candidate) => candidate.url),
      { allowLoopbackPeers: this.#deps.allowLoopbackPeers }
    );
  }

  #localEndpointCandidatesAsPeerEndpoints(): PeerEndpointCandidate[] {
    return this.#localEndpointCandidates().map(
      (endpoint): PeerEndpointCandidate => ({
        kind:
          endpoint.kind === 'overlay_ip' || endpoint.kind === 'lan'
            ? endpoint.kind
            : 'overlay_ip',
        address: endpoint.address,
        url: endpoint.url
      })
    );
  }

  async #localJsonRequest(
    method: 'GET' | 'POST',
    requestPath: string,
    body?: unknown,
    timeoutMs = 20_000
  ): Promise<{ readonly statusCode: number; readonly json: Record<string, unknown> | undefined }> {
    const origin = this.#localOrigin();
    const payloadBuf =
      body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
    if (origin === null) {
      const res = await this.#deps.app.inject({
        method,
        url: requestPath,
        headers: {
          host: '127.0.0.1',
          ...(payloadBuf === undefined ? {} : { 'content-type': 'application/json' })
        },
        ...(payloadBuf === undefined ? {} : { payload: payloadBuf })
      });
      return { statusCode: res.statusCode, json: parseHttpJsonBody(res.rawPayload) };
    }
    const url = new URL(requestPath, origin);
    return new Promise((resolve, reject) => {
      const req = http.request(
        url,
        {
          method,
          headers: {
            ...(payloadBuf === undefined
              ? {}
              : {
                  'content-type': 'application/json',
                  'content-length': String(payloadBuf.byteLength)
                })
          }
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer | string) => {
            chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
          });
          res.once('end', () => {
            const json = parseHttpJsonBody(Buffer.concat(chunks));
            resolve({ statusCode: res.statusCode ?? 0, json });
          });
          res.once('error', reject);
        }
      );
      const timer = setTimeout(() => {
        req.destroy(new Error('Local control request timed out.'));
      }, timeoutMs);
      timer.unref?.();
      req.once('close', () => clearTimeout(timer));
      req.once('error', reject);
      if (payloadBuf !== undefined) req.write(payloadBuf);
      req.end();
    });
  }

  #throwControlError(response: {
    readonly statusCode: number;
    readonly json: Record<string, unknown> | undefined;
  }): never {
    const errorCode =
      typeof response.json?.error === 'string' ? response.json.error : 'target_control_failed';
    const message =
      typeof response.json?.message === 'string'
        ? response.json.message
        : `Target control request failed (${response.statusCode}).`;
    const details: Record<string, unknown> = {};
    if (response.json !== undefined) {
      for (const [key, value] of Object.entries(response.json)) {
        if (key !== 'error' && key !== 'message') details[key] = value;
      }
    }
    throw new PeerTransferError(
      response.statusCode >= 400 && response.statusCode < 600 ? response.statusCode : 502,
      errorCode,
      message,
      Object.keys(details).length > 0 ? details : undefined
    );
  }

  async #mintTicketViaControl(
    targetMachineId: string,
    payload: Record<string, unknown>
  ): Promise<{ readonly ticketId: string; readonly ticketSecret: string }> {
    let response: { statusCode: number; json: Record<string, unknown> | undefined };
    try {
      response = await this.#localJsonRequest(
        'POST',
        `/api/m/${encodeURIComponent(targetMachineId)}/peer-transfer/mint-receive-ticket`,
        payload
      );
    } catch (error) {
      throw new PeerTransferError(
        502,
        'target_control_unavailable',
        error instanceof Error ? error.message : 'Failed to reach target control plane.'
      );
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      this.#throwControlError(response);
    }
    const wrapper =
      response.json !== undefined &&
      typeof response.json.data === 'object' &&
      response.json.data !== null
        ? (response.json.data as Record<string, unknown>)
        : response.json;
    const ticketId = wrapper?.ticketId;
    const ticketSecret = wrapper?.ticketSecret;
    if (typeof ticketId !== 'string' || typeof ticketSecret !== 'string') {
      throw new PeerTransferError(
        502,
        'invalid_ticket_response',
        'Target machine returned an invalid receive ticket.'
      );
    }
    return { ticketId, ticketSecret };
  }

  #resolveTarget(targetMachineId: string): {
    readonly machineId: string;
    readonly label: string;
    readonly endpoints: DirectEndpointCandidate[];
  } {
    const status = this.#deps.federation.getStatus();
    if (targetMachineId === status.self.machineId) {
      throw new PeerTransferError(
        400,
        'cannot_transfer_to_self',
        'Target machine must be a different machine.'
      );
    }
    const machine = status.machines.find(
      (entry) => !entry.isSelf && entry.machineId === targetMachineId
    );
    if (machine === undefined) {
      throw new PeerTransferError(
        404,
        'machine_not_found',
        `Machine '${targetMachineId}' was not found.`
      );
    }
    if (!machine.online) {
      throw new PeerTransferError(
        503,
        'machine_offline_readonly',
        'Target machine is currently offline.'
      );
    }
    const endpoints: DirectEndpointCandidate[] = [];
    const seen = new Set<string>();
    for (const raw of machine.endpoints) {
      const normalized = normalizeEndpointCandidate(raw, this.#deps.allowLoopbackPeers);
      if (normalized === null || seen.has(normalized.url)) continue;
      seen.add(normalized.url);
      endpoints.push(normalized);
    }
    return { machineId: machine.machineId, label: machine.label, endpoints };
  }

  #probeEndpoints(
    endpoints: readonly DirectEndpointCandidate[],
    timeoutMs: number = ROUTE_PROBE_TIMEOUT_MS
  ): Promise<DirectEndpointCandidate | null> {
    if (endpoints.length === 0) return Promise.resolve(null);
    return new Promise((resolve) => {
      let settled = false;
      let remaining = endpoints.length;
      const controllers = endpoints.map(() => new AbortController());
      const abortAll = (): void => {
        for (const controller of controllers) {
          if (!controller.signal.aborted) controller.abort();
        }
      };
      const finish = (endpoint: DirectEndpointCandidate | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(overallTimer);
        abortAll();
        resolve(endpoint);
      };
      const overallTimer = setTimeout(() => finish(null), timeoutMs + 10);
      overallTimer.unref?.();
      endpoints.forEach((endpoint, index) => {
        void probeHttpHealth(endpoint.url, timeoutMs, controllers[index]!.signal).then(
          (result) => {
            remaining -= 1;
            if (result.ok) {
              finish(endpoint);
              return;
            }
            if (remaining === 0) finish(null);
          }
        );
      });
    });
  }

  async #resolveDirectRoute(
    targetMachineId: string,
    endpoints: readonly DirectEndpointCandidate[],
    options: { readonly forceReprobe?: boolean } = {}
  ): Promise<DirectEndpointCandidate | null> {
    const now = Date.now();
    const cached = this.#routeCache.get(targetMachineId);
    if (cached !== undefined) {
      if (cached.expiresAtMs <= now || !endpoints.some((e) => e.url === cached.endpoint.url)) {
        this.#routeCache.delete(targetMachineId);
      } else if (options.forceReprobe !== true) {
        return cached.endpoint;
      }
    }
    if (endpoints.length === 0) {
      this.#routeCache.delete(targetMachineId);
      return null;
    }
    this.#probeCounts.set(targetMachineId, (this.#probeCounts.get(targetMachineId) ?? 0) + 1);
    const selected = await this.#probeEndpoints(endpoints);
    if (selected === null) {
      this.#routeCache.delete(targetMachineId);
      return null;
    }
    this.#routeCache.set(targetMachineId, {
      endpoint: selected,
      expiresAtMs: now + ROUTE_CACHE_TTL_MS
    });
    return selected;
  }

  invalidateRouteCache(targetMachineId: string): void {
    this.#routeCache.delete(targetMachineId);
  }

  getRouteCacheEntry(
    targetMachineId: string
  ): { readonly url: string; readonly kind: string; readonly expiresAtMs: number } | undefined {
    const entry = this.#routeCache.get(targetMachineId);
    if (entry === undefined) return undefined;
    return {
      url: entry.endpoint.url,
      kind: entry.endpoint.kind,
      expiresAtMs: entry.expiresAtMs
    };
  }

  getRouteProbeCount(targetMachineId: string): number {
    return this.#probeCounts.get(targetMachineId) ?? 0;
  }

  mintJoinCode(input: { readonly labelHint?: string } = {}): {
    readonly joinCode: string;
    readonly urls: string[];
    readonly selfLabel: string;
    readonly expiresAt: string;
  } {
    const urls = this.#collectJoinUrls();
    if (urls.length === 0) {
      throw new PeerTransferError(
        409,
        'no_reachable_addresses',
        'This machine has no reachable network address to advertise.'
      );
    }
    const enrollment = this.#deps.federation.createEnrollment({
      ...(input.labelHint === undefined || input.labelHint.trim() === ''
        ? {}
        : { labelHint: input.labelHint.trim() }),
      ttlSeconds: Math.round(DEFAULT_JOIN_CODE_TTL_MS / 1000)
    });
    const selfLabel = this.#deps.remoteAccess.getSettings().machineLabel || 'SIDERA';
    const joinCode = encodeJoinCode({
      v: 1,
      u: urls,
      t: enrollment.enrollmentToken,
      l: selfLabel,
      exp: enrollment.expiresAt
    });
    return {
      joinCode,
      urls,
      selfLabel,
      expiresAt: enrollment.expiresAt
    };
  }

  async acceptJoinCode(input: {
    readonly joinCode: unknown;
    readonly machineLabel?: unknown;
  }): Promise<{
    readonly connectedUrl: string;
    readonly peerLabel: string;
    readonly status: ReturnType<FederationCoordinator['getStatus']>;
  }> {
    if (typeof input.joinCode !== 'string') {
      throw new PeerTransferError(400, 'invalid_join_code', 'Join code must be a string.');
    }
    if (
      input.machineLabel !== undefined &&
      typeof input.machineLabel !== 'string'
    ) {
      throw new PeerTransferError(400, 'invalid_request', "'machineLabel' must be a string.");
    }
    const decoded = decodeJoinCode(input.joinCode);
    if (!decoded.ok) {
      throw new PeerTransferError(decoded.statusCode, decoded.error, decoded.message);
    }
    const urls = sanitizeJoinCandidateUrls(decoded.payload.u, {
      allowLoopbackPeers: this.#deps.allowLoopbackPeers
    });
    if (urls.length === 0) {
      throw new PeerTransferError(
        400,
        'invalid_join_code',
        'Join code contains no reachable candidate URLs for this machine.'
      );
    }
    const winning = await raceProbeHealthUrls(urls, ROUTE_PROBE_TIMEOUT_MS);
    const bestUrl = winning?.url ?? urls[0]!;
    let status: ReturnType<FederationCoordinator['getStatus']>;
    try {
      status = await this.#deps.federation.connectUplink({
        hubUrl: bestUrl,
        enrollmentToken: decoded.payload.t,
        ...(input.machineLabel !== undefined && input.machineLabel.trim() !== ''
          ? { machineLabel: input.machineLabel.trim() }
          : {})
      });
    } catch (error) {
      const err = error as { statusCode?: number; code?: string; message?: string };
      throw new PeerTransferError(
        err.statusCode !== undefined && err.statusCode >= 400 && err.statusCode < 600
          ? err.statusCode
          : 502,
        err.code ?? 'join_connect_failed',
        err.message ?? 'Failed to connect to the peer machine.'
      );
    }
    return {
      connectedUrl: bestUrl,
      peerLabel: decoded.payload.l,
      status
    };
  }

  async #runSshRemote(
    sshHost: string,
    remotePort: number,
    method: 'GET' | 'POST',
    requestPath: string,
    body?: unknown
  ): Promise<SshRemoteResponse> {
    let result;
    try {
      result = await this.#sshRunner({
        sshHost,
        remotePort,
        method,
        path: requestPath,
        ...(body === undefined ? {} : { body })
      });
    } catch (error) {
      throw new PeerTransferError(
        502,
        'ssh_unreachable',
        `SSH connection to '${sshHost}' failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    if (!result.ok || result.exitCode !== 0) {
      throw new PeerTransferError(
        502,
        'ssh_unreachable',
        `SSH connection to '${sshHost}' failed${result.stderr.trim() === '' ? '' : `: ${result.stderr.trim().slice(0, 300)}`}`
      );
    }
    let envelope: unknown;
    try {
      envelope = JSON.parse(result.stdout.trim()) as unknown;
    } catch {
      throw new PeerTransferError(
        502,
        'remote_sidera_unavailable',
        'Remote machine did not return a valid SIDERA HTTP response.'
      );
    }
    if (
      typeof envelope !== 'object' ||
      envelope === null ||
      Array.isArray(envelope) ||
      typeof (envelope as { statusCode?: unknown }).statusCode !== 'number' ||
      typeof (envelope as { body?: unknown }).body !== 'string'
    ) {
      throw new PeerTransferError(
        502,
        'remote_sidera_unavailable',
        'Remote machine returned a malformed SIDERA HTTP envelope.'
      );
    }
    const statusCode = (envelope as { statusCode: number }).statusCode;
    const rawBody = (envelope as { body: string }).body;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody) as unknown;
    } catch {
      throw new PeerTransferError(
        502,
        'remote_sidera_unavailable',
        'Remote machine is not running SIDERA or returned non-JSON output.'
      );
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new PeerTransferError(
        502,
        'remote_sidera_unavailable',
        'Remote machine returned an unexpected response body.'
      );
    }
    return { statusCode, body: parsed as Record<string, unknown> };
  }

  #remoteData(body: Record<string, unknown>): Record<string, unknown> | undefined {
    if (typeof body.data === 'object' && body.data !== null && !Array.isArray(body.data)) {
      return body.data as Record<string, unknown>;
    }
    return undefined;
  }

  async sshJoin(input: {
    readonly sshHost: unknown;
    readonly remotePort?: unknown;
    readonly labelHint?: unknown;
  }): Promise<{
    readonly sshHost: string;
    readonly direction: 'local_to_remote' | 'remote_to_local';
    readonly peerMachineId: string;
    readonly peerLabel: string;
    readonly endpointUsed: string;
  }> {
    const sshHost = validateSshHostInput(input.sshHost);
    const remotePort = parseRemotePortInput(input.remotePort);
    if (input.labelHint !== undefined && typeof input.labelHint !== 'string') {
      throw new PeerTransferError(400, 'invalid_request', "'labelHint' must be a string.");
    }
    const labelHint = typeof input.labelHint === 'string' ? input.labelHint.trim() : '';

    const statusRes = await this.#runSshRemote(
      sshHost,
      remotePort,
      'GET',
      '/api/federation/status'
    );
    if (statusRes.statusCode !== 200) {
      throw new PeerTransferError(
        502,
        'remote_sidera_unavailable',
        `Remote SIDERA status endpoint returned HTTP ${statusRes.statusCode}.`
      );
    }
    const statusData = this.#remoteData(statusRes.body) ?? statusRes.body;
    const selfObj = statusData.self;
    if (
      typeof selfObj !== 'object' ||
      selfObj === null ||
      typeof (selfObj as { machineId?: unknown }).machineId !== 'string' ||
      typeof (selfObj as { label?: unknown }).label !== 'string'
    ) {
      throw new PeerTransferError(
        502,
        'remote_sidera_unavailable',
        'Remote SIDERA status response is missing machine identity.'
      );
    }
    const remoteMachineId = (selfObj as { machineId: string }).machineId;
    const remoteLabel = (selfObj as { label: string }).label;
    const remoteEndpointsRaw = (selfObj as { endpoints?: unknown }).endpoints;
    const remoteEndpointCandidates: DirectEndpointCandidate[] = [];
    if (Array.isArray(remoteEndpointsRaw)) {
      for (const raw of remoteEndpointsRaw) {
        const normalized = normalizeEndpointCandidate(raw, this.#deps.allowLoopbackPeers);
        if (normalized !== null) remoteEndpointCandidates.push(normalized);
      }
    }
    const remoteEndpointUrls = remoteEndpointCandidates.map((c) => c.url);
    const reachableRemote = await raceProbeHealthUrls(remoteEndpointUrls, ROUTE_PROBE_TIMEOUT_MS);

    if (reachableRemote !== null) {
      // local -> remote: mint enrollment on remote loopback and connect locally.
      const mintRes = await this.#runSshRemote(
        sshHost,
        remotePort,
        'POST',
        '/api/peer-transfer/join/mint-code',
        labelHint === '' ? {} : { labelHint }
      );
      if (mintRes.statusCode < 200 || mintRes.statusCode >= 300) {
        throw new PeerTransferError(
          502,
          'remote_sidera_unavailable',
          `Remote mint-code failed with HTTP ${mintRes.statusCode}.`
        );
      }
      const mintData = this.#remoteData(mintRes.body) ?? mintRes.body;
      if (typeof mintData.joinCode !== 'string') {
        throw new PeerTransferError(
          502,
          'remote_sidera_unavailable',
          'Remote mint-code response is missing joinCode.'
        );
      }
      const decoded = decodeJoinCode(mintData.joinCode);
      if (!decoded.ok) {
        throw new PeerTransferError(502, 'remote_sidera_unavailable', decoded.message);
      }
      const mintedUrls = sanitizeJoinCandidateUrls(decoded.payload.u, {
        allowLoopbackPeers: this.#deps.allowLoopbackPeers
      });
      let endpointUsed: string | null = null;
      if (mintedUrls.includes(reachableRemote.url)) {
        endpointUsed = reachableRemote.url;
      } else {
        const probed = await raceProbeHealthUrls(mintedUrls, ROUTE_PROBE_TIMEOUT_MS);
        endpointUsed = probed?.url ?? mintedUrls[0] ?? reachableRemote.url;
      }
      try {
        await this.#deps.federation.connectUplink({
          hubUrl: endpointUsed,
          enrollmentToken: decoded.payload.t,
          ...(labelHint === '' ? {} : { machineLabel: labelHint })
        });
      } catch (error) {
        const err = error as { message?: string };
        throw new PeerTransferError(
          502,
          'remote_sidera_unavailable',
          `Failed to complete local-to-remote handshake: ${err.message ?? 'unknown error'}`
        );
      }
      return {
        sshHost,
        direction: 'local_to_remote',
        peerMachineId: remoteMachineId,
        peerLabel: remoteLabel,
        endpointUsed
      };
    }

    // remote -> local: mint locally and instruct remote loopback to connect back.
    const localMint = this.mintJoinCode(labelHint === '' ? {} : { labelHint });
    const acceptRes = await this.#runSshRemote(
      sshHost,
      remotePort,
      'POST',
      '/api/peer-transfer/join/accept-code',
      {
        joinCode: localMint.joinCode,
        ...(labelHint === '' ? {} : { machineLabel: labelHint })
      }
    );
    if (acceptRes.statusCode < 200 || acceptRes.statusCode >= 300) {
      throw new PeerTransferError(
        502,
        'remote_sidera_unavailable',
        `Remote accept-code failed with HTTP ${acceptRes.statusCode}.`
      );
    }
    const acceptData = this.#remoteData(acceptRes.body) ?? acceptRes.body;
    const endpointUsed =
      typeof acceptData.connectedUrl === 'string' ? acceptData.connectedUrl : localMint.urls[0] ?? '';
    return {
      sshHost,
      direction: 'remote_to_local',
      peerMachineId: remoteMachineId,
      peerLabel: remoteLabel,
      endpointUsed
    };
  }

  #pruneTickets(): void {
    const now = Date.now();
    if (this.#ticketsByHash.size < 64) return;
    for (const [hash, ticket] of this.#ticketsByHash) {
      if (ticket.expiresAtMs + RECEIVE_TICKET_TTL_MS < now) {
        this.#ticketsByHash.delete(hash);
      }
    }
  }

  mintReceiveTicket(input: {
    readonly placement?: unknown;
    readonly targetDirectory?: unknown;
    readonly targetRelativePath?: unknown;
    readonly archive?: unknown;
    readonly filename?: unknown;
  }): {
    readonly ticketId: string;
    readonly ticketSecret: string;
    readonly endpoints: readonly PeerEndpointCandidate[];
  } {
    this.#pruneTickets();
    const placement = input.placement;
    if (placement !== 'inbox' && placement !== 'workspace_relative') {
      throw new PeerTransferError(
        400,
        'invalid_placement',
        "'placement' must be 'inbox' or 'workspace_relative'."
      );
    }
    if (input.archive !== undefined && typeof input.archive !== 'boolean') {
      throw new PeerTransferError(400, 'invalid_request', "'archive' must be a boolean.");
    }
    const archive = input.archive === true;
    let filename: string;
    if (input.filename !== undefined) {
      filename = validatePlainFilename(input.filename);
    } else if (typeof input.targetRelativePath === 'string' && input.targetRelativePath !== '') {
      const segs = parseSafeRelativePath(input.targetRelativePath, { code: 'invalid_request' });
      filename = validatePlainFilename(segs[segs.length - 1]!);
    } else {
      filename = archive ? 'folder' : 'upload.bin';
    }

    let targetDirectoryCanonical: string | null = null;
    let targetRelativePath: string | null = null;
    if (placement === 'workspace_relative') {
      targetDirectoryCanonical = validateAuthorizedDirectoryTarget(
        input.targetDirectory,
        this.#deps.workspaceRoots.getAuthorizedRoots(),
        this.#deps.dataDir
      );
      if (typeof input.targetRelativePath !== 'string' || input.targetRelativePath === '') {
        throw new PeerTransferError(
          400,
          'invalid_request',
          "'targetRelativePath' is required for workspace_relative placement."
        );
      }
      const segments = parseSafeRelativePath(input.targetRelativePath, {
        code: 'invalid_request'
      });
      this.#validateTargetRelativeChain(targetDirectoryCanonical, segments, archive);
      targetRelativePath = segments.join('/');
      assertNotInsideServerDataDir(
        this.#deps.dataDir,
        path.join(targetDirectoryCanonical, ...segments)
      );
    }

    const ticketId = `ptk_${randomBytes(12).toString('hex')}`;
    const secret = randomBytes(32).toString('base64url');
    const hash = sha256Hex(secret);
    const record: ReceiveTicketRecord = {
      ticketId,
      secret,
      expiresAtMs: Date.now() + RECEIVE_TICKET_TTL_MS,
      placement,
      targetDirectoryCanonical,
      targetRelativePath,
      archive,
      filename,
      consumed: false,
      consumedAtMs: null
    };
    this.#ticketsByHash.set(hash, record);
    const endpoints = this.#localEndpointCandidates().map(
      (endpoint): PeerEndpointCandidate => ({
        kind: endpoint.kind === 'overlay_ip' || endpoint.kind === 'lan' ? endpoint.kind : 'overlay_ip',
        address: endpoint.address,
        url: endpoint.url
      })
    );
    return { ticketId, ticketSecret: secret, endpoints };
  }

  #validateTargetRelativeChain(
    canonicalRoot: string,
    segments: readonly string[],
    archive: boolean
  ): void {
    assertSegmentsAllowed(segments, 'invalid_request');
    let cursor = canonicalRoot;
    let missing = false;
    for (let i = 0; i < segments.length; i += 1) {
      const segment = segments[i]!;
      cursor = path.join(cursor, segment);
      if (missing) continue;
      let stat;
      try {
        stat = lstatSync(cursor);
      } catch (error) {
        if ((error as { code?: string }).code === 'ENOENT') {
          missing = true;
          continue;
        }
        throw error;
      }
      if (stat.isSymbolicLink()) {
        throw new PeerTransferError(
          403,
          'project_not_authorized',
          'Symbolic links are not permitted in transfer target paths.'
        );
      }
      const isLast = i === segments.length - 1;
      if (!isLast && !stat.isDirectory()) {
        throw new PeerTransferError(
          400,
          'invalid_request',
          'Target relative path ancestor is not a directory.'
        );
      }
      if (isLast) {
        if (archive && !stat.isDirectory()) {
          throw new PeerTransferError(
            400,
            'invalid_request',
            'Folder transfer target already exists and is not a directory.'
          );
        }
        if (!archive && stat.isDirectory()) {
          throw new PeerTransferError(
            400,
            'invalid_request',
            'File transfer target already exists as a directory.'
          );
        }
      }
      const real = realpathSync(cursor);
      if (!isWithinDirectoryRoot(canonicalRoot, real)) {
        throw new PeerTransferError(
          403,
          'project_not_authorized',
          'Target relative path escaped the target directory.'
        );
      }
      cursor = real;
    }
  }

  consumeReceiveTicket(authorizationHeader: string | undefined): ReceiveTicketRecord {
    const raw = typeof authorizationHeader === 'string' ? authorizationHeader.trim() : '';
    const match = /^Bearer\s+(.+)$/i.exec(raw);
    const presented = match?.[1]?.trim() ?? '';
    if (presented === '') {
      throw new PeerTransferError(
        401,
        'missing_p2p_ticket',
        'Authorization: Bearer <ticketSecret> is required.'
      );
    }
    const hash = sha256Hex(presented);
    const record = this.#ticketsByHash.get(hash);
    if (record === undefined) {
      throw new PeerTransferError(403, 'invalid_p2p_ticket', 'Receive ticket is invalid.');
    }
    const presentedBuf = Buffer.from(presented, 'utf8');
    const expectedBuf = Buffer.from(record.secret, 'utf8');
    if (
      presentedBuf.byteLength !== expectedBuf.byteLength ||
      !timingSafeEqual(presentedBuf, expectedBuf)
    ) {
      throw new PeerTransferError(403, 'invalid_p2p_ticket', 'Receive ticket is invalid.');
    }
    const now = Date.now();
    if (now > record.expiresAtMs) {
      this.#ticketsByHash.delete(hash);
      throw new PeerTransferError(401, 'p2p_ticket_expired', 'Receive ticket has expired.');
    }
    if (record.consumed) {
      throw new PeerTransferError(
        403,
        'p2p_ticket_replayed',
        'Receive ticket has already been consumed.'
      );
    }
    record.consumed = true;
    record.consumedAtMs = now;
    return record;
  }

  #pruneWorkspaceUploadTickets(): void {
    const now = Date.now();
    for (const [ticketId, ticket] of this.#workspaceUploadTicketsById) {
      if (ticket.expiresAtMs + WORKSPACE_UPLOAD_TICKET_TTL_MS < now) {
        if (!ticket.abort.signal.aborted) {
          try {
            ticket.abort.abort(new Error('ticket_expired'));
          } catch {
            // Ignore abort failure during prune.
          }
        }
        this.#workspaceUploadTicketsById.delete(ticketId);
        this.#workspaceUploadTicketsByHash.delete(sha256Hex(ticket.secret));
      }
    }
  }

  async mintWorkspaceUploadTicket(input: {
    readonly chatId?: unknown;
    readonly targetSubdir?: unknown;
    readonly overwrite?: unknown;
    readonly filename?: unknown;
    readonly expectedBytes?: unknown;
  }): Promise<{
    readonly ticketId: string;
    readonly ticketSecret: string;
    readonly endpoints: readonly PeerEndpointCandidate[];
  }> {
    this.#pruneWorkspaceUploadTickets();
    const chatId = assertValidChatId(input.chatId);
    const filename = validatePlainFilename(input.filename);
    if (input.overwrite !== undefined && typeof input.overwrite !== 'boolean') {
      throw new PeerTransferError(400, 'invalid_request', "'overwrite' must be a boolean.");
    }
    const overwrite = input.overwrite === true;
    let targetSubdir: string | undefined;
    if (input.targetSubdir !== undefined) {
      if (typeof input.targetSubdir !== 'string') {
        throw new PeerTransferError(400, 'invalid_upload_path', "'targetSubdir' must be a string.");
      }
      if (input.targetSubdir !== '') {
        parseSafeRelativePath(input.targetSubdir, { code: 'invalid_upload_path' });
      }
      targetSubdir = input.targetSubdir;
    }
    let expectedBytes: number | undefined;
    if (input.expectedBytes !== undefined) {
      if (
        typeof input.expectedBytes !== 'number' ||
        !Number.isSafeInteger(input.expectedBytes) ||
        input.expectedBytes < 0
      ) {
        throw new PeerTransferError(
          400,
          'invalid_request',
          "'expectedBytes' must be a non-negative integer."
        );
      }
      expectedBytes = input.expectedBytes;
    }
    await resolveChatWorkspaceRootForWrite(
      {
        dataDir: this.#deps.dataDir,
        chat: this.#deps.chat,
        workspaceRoots: this.#deps.workspaceRoots
      },
      chatId
    );
    const ticketId = `pwt_${randomBytes(12).toString('hex')}`;
    const secret = randomBytes(32).toString('base64url');
    const hash = sha256Hex(secret);
    const record: WorkspaceUploadTicketRecord = {
      ticketId,
      secret,
      expiresAtMs: Date.now() + WORKSPACE_UPLOAD_TICKET_TTL_MS,
      chatId,
      targetSubdir,
      overwrite,
      filename,
      expectedBytes,
      consumed: false,
      aborted: false,
      completed: false,
      abort: new AbortController()
    };
    this.#workspaceUploadTicketsById.set(ticketId, record);
    this.#workspaceUploadTicketsByHash.set(hash, ticketId);
    return {
      ticketId,
      ticketSecret: secret,
      endpoints: this.#localEndpointCandidatesAsPeerEndpoints()
    };
  }

  consumeWorkspaceUploadTicket(
    authorizationHeader: string | undefined
  ): WorkspaceUploadTicketRecord {
    const raw = typeof authorizationHeader === 'string' ? authorizationHeader.trim() : '';
    const match = /^Bearer\s+(.+)$/i.exec(raw);
    const presented = match?.[1]?.trim() ?? '';
    if (presented === '') {
      throw new PeerTransferError(
        401,
        'missing_p2p_ticket',
        'Authorization: Bearer <ticketSecret> is required.'
      );
    }
    const hash = sha256Hex(presented);
    const ticketId = this.#workspaceUploadTicketsByHash.get(hash);
    const record = ticketId === undefined ? undefined : this.#workspaceUploadTicketsById.get(ticketId);
    if (record === undefined) {
      throw new PeerTransferError(403, 'invalid_p2p_ticket', 'Upload ticket is invalid.');
    }
    const presentedBuf = Buffer.from(presented, 'utf8');
    const expectedBuf = Buffer.from(record.secret, 'utf8');
    if (
      presentedBuf.byteLength !== expectedBuf.byteLength ||
      !timingSafeEqual(presentedBuf, expectedBuf)
    ) {
      throw new PeerTransferError(403, 'invalid_p2p_ticket', 'Upload ticket is invalid.');
    }
    const now = Date.now();
    if (now > record.expiresAtMs) {
      this.#workspaceUploadTicketsById.delete(record.ticketId);
      this.#workspaceUploadTicketsByHash.delete(hash);
      throw new PeerTransferError(401, 'p2p_ticket_expired', 'Upload ticket has expired.');
    }
    if (record.aborted) {
      throw new PeerTransferError(400, 'upload_aborted', 'Upload ticket was aborted.');
    }
    if (record.consumed) {
      throw new PeerTransferError(
        403,
        'p2p_ticket_replayed',
        'Upload ticket has already been consumed.'
      );
    }
    record.consumed = true;
    return record;
  }

  abortWorkspaceUploadTicket(input: {
    readonly ticketId?: unknown;
    readonly ticketSecret?: unknown;
  }): { readonly ticketId: string; readonly aborted: true } {
    if (typeof input.ticketId !== 'string' || input.ticketId.trim() === '') {
      throw new PeerTransferError(400, 'invalid_request', "'ticketId' is required.");
    }
    if (typeof input.ticketSecret !== 'string' || input.ticketSecret === '') {
      throw new PeerTransferError(400, 'invalid_request', "'ticketSecret' is required.");
    }
    const record = this.#workspaceUploadTicketsById.get(input.ticketId.trim());
    if (record === undefined) {
      throw new PeerTransferError(403, 'invalid_p2p_ticket', 'Upload ticket is invalid.');
    }
    const presentedBuf = Buffer.from(input.ticketSecret, 'utf8');
    const expectedBuf = Buffer.from(record.secret, 'utf8');
    if (
      presentedBuf.byteLength !== expectedBuf.byteLength ||
      !timingSafeEqual(presentedBuf, expectedBuf)
    ) {
      throw new PeerTransferError(403, 'invalid_p2p_ticket', 'Upload ticket is invalid.');
    }
    record.aborted = true;
    if (!record.abort.signal.aborted) {
      try {
        record.abort.abort(new Error('workspace_upload_aborted'));
      } catch {
        // Ignore abort failure.
      }
    }
    return { ticketId: record.ticketId, aborted: true };
  }

  completeWorkspaceUploadTicket(ticketId: string): void {
    const record = this.#workspaceUploadTicketsById.get(ticketId);
    if (record !== undefined) {
      record.completed = true;
    }
  }

  async #mintWorkspaceUploadTicketViaControl(
    targetMachineId: string,
    payload: Record<string, unknown>
  ): Promise<{ readonly ticketId: string; readonly ticketSecret: string }> {
    let response: { statusCode: number; json: Record<string, unknown> | undefined };
    try {
      response = await this.#localJsonRequest(
        'POST',
        `/api/m/${encodeURIComponent(targetMachineId)}/peer-transfer/mint-workspace-upload-ticket`,
        payload
      );
    } catch (error) {
      throw new PeerTransferError(
        502,
        'target_control_unavailable',
        error instanceof Error ? error.message : 'Failed to reach target control plane.'
      );
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      this.#throwControlError(response);
    }
    const wrapper =
      response.json !== undefined &&
      typeof response.json.data === 'object' &&
      response.json.data !== null
        ? (response.json.data as Record<string, unknown>)
        : response.json;
    const ticketId = wrapper?.ticketId;
    const ticketSecret = wrapper?.ticketSecret;
    if (typeof ticketId !== 'string' || typeof ticketSecret !== 'string') {
      throw new PeerTransferError(
        502,
        'invalid_ticket_response',
        'Target machine returned an invalid workspace upload ticket.'
      );
    }
    return { ticketId, ticketSecret };
  }

  async #abortWorkspaceUploadTicketViaControl(
    targetMachineId: string,
    ticket: { readonly ticketId: string; readonly ticketSecret: string }
  ): Promise<void> {
    try {
      await this.#localJsonRequest(
        'POST',
        `/api/m/${encodeURIComponent(targetMachineId)}/peer-transfer/abort-workspace-upload-ticket`,
        { ticketId: ticket.ticketId, ticketSecret: ticket.ticketSecret },
        2_000
      );
    } catch {
      // Best-effort remote abort; the receiver watchdog bounds any straggler.
    }
  }

  async forwardWorkspaceUpload(input: {
    readonly targetMachineId: string;
    readonly chatId: string;
    readonly targetSubdir: string | undefined;
    readonly overwrite: boolean;
    readonly filename: string;
    readonly clientMime?: string | undefined;
    readonly contentLength?: number | undefined;
    readonly expectedBytes?: number | undefined;
    readonly stream: AsyncIterable<Uint8Array>;
    readonly signal: AbortSignal;
  }): Promise<WorkspaceUploadDto> {
    if (input.signal.aborted) {
      throw new PeerTransferError(400, 'upload_aborted', 'Upload was aborted.');
    }
    const target = this.#resolveTarget(input.targetMachineId);
    const directEndpoint = await this.#resolveDirectRoute(
      input.targetMachineId,
      target.endpoints
    );
    const expectedBytes = input.expectedBytes ?? input.contentLength;
    const mintPayload = (): Record<string, unknown> => ({
      chatId: input.chatId,
      ...(input.targetSubdir === undefined ? {} : { targetSubdir: input.targetSubdir }),
      overwrite: input.overwrite,
      filename: input.filename,
      ...(expectedBytes === undefined ? {} : { expectedBytes })
    });

    const attempt = async (
      ticket: { readonly ticketId: string; readonly ticketSecret: string },
      mode: 'direct' | 'relay',
      endpoint?: DirectEndpointCandidate
    ): Promise<WorkspaceUploadDto> => {
      let url: URL;
      if (mode === 'direct') {
        if (endpoint === undefined) {
          throw new PeerTransferError(502, 'missing_direct_endpoint', 'Direct endpoint is unavailable.');
        }
        url = new URL('/api/peer-transfer/p2p-workspace-upload', endpoint.url);
      } else {
        const origin = this.#localOrigin();
        if (origin === null) {
          throw new PeerTransferError(
            503,
            'server_not_listening',
            'Relay upload requires the local server to be listening.'
          );
        }
        url = new URL(
          `/api/m/${encodeURIComponent(input.targetMachineId)}/peer-transfer/p2p-workspace-upload`,
          origin
        );
      }
      const response = await this.#performStreamingPut({
        url,
        headers: {
          authorization: `Bearer ${ticket.ticketSecret}`,
          'content-type': 'application/x-sidera-stream',
          ...(expectedBytes === undefined
            ? {}
            : { 'x-expected-bytes': String(expectedBytes) }),
          ...(input.clientMime === undefined ? {} : { 'x-client-mime': input.clientMime })
        },
        stream: input.stream,
        ...(input.contentLength === undefined ? {} : { contentLength: input.contentLength }),
        signal: input.signal,
        waitForConnectBeforeRead: true,
        onChunk: () => undefined
      });
      const parsed = parseHttpJsonBody(response.body);
      if (response.statusCode < 200 || response.statusCode >= 300) {
        const errorCode =
          typeof parsed?.error === 'string' ? parsed.error : 'remote_upload_failed';
        const message =
          typeof parsed?.message === 'string'
            ? parsed.message
            : `Target machine rejected upload (HTTP ${response.statusCode}).`;
        const details: Record<string, unknown> = {};
        if (parsed !== undefined) {
          for (const [key, value] of Object.entries(parsed)) {
            if (key !== 'error' && key !== 'message') details[key] = value;
          }
        }
        throw new PeerTransferError(
          response.statusCode >= 400 && response.statusCode < 600
            ? response.statusCode
            : 502,
          errorCode,
          message,
          Object.keys(details).length > 0 ? details : undefined
        );
      }
      const data =
        parsed !== undefined &&
        typeof parsed.data === 'object' &&
        parsed.data !== null &&
        !Array.isArray(parsed.data)
          ? (parsed.data as Record<string, unknown>)
          : parsed;
      if (data === undefined || typeof data.savedPath !== 'string') {
        throw new PeerTransferError(
          502,
          'invalid_upload_response',
          'Target machine returned an invalid upload response.'
        );
      }
      return data as unknown as WorkspaceUploadDto;
    };

    const runWithTicket = async (
      ticket: { readonly ticketId: string; readonly ticketSecret: string },
      mode: 'direct' | 'relay',
      endpoint?: DirectEndpointCandidate
    ): Promise<WorkspaceUploadDto> => {
      try {
        return await attempt(ticket, mode, endpoint);
      } catch (error) {
        await this.#abortWorkspaceUploadTicketViaControl(input.targetMachineId, ticket);
        throw error;
      }
    };

    const mapFailure = (error: unknown): never => {
      if (error instanceof TransferCancelledError || input.signal.aborted) {
        throw new PeerTransferError(400, 'upload_aborted', 'Upload was aborted.');
      }
      if (error instanceof PeerTransferError) throw error;
      if (error instanceof TransferNetworkError) {
        if (error.outcomeUnknown) throw transferOutcomeUnknownError();
        throw new PeerTransferError(502, 'upload_failed', error.message);
      }
      throw new PeerTransferError(
        500,
        'upload_failed',
        error instanceof Error ? error.message : 'Upload failed.'
      );
    };

    let ticket = await this.#mintWorkspaceUploadTicketViaControl(
      input.targetMachineId,
      mintPayload()
    );
    if (input.signal.aborted) {
      await this.#abortWorkspaceUploadTicketViaControl(input.targetMachineId, ticket);
      throw new PeerTransferError(400, 'upload_aborted', 'Upload was aborted.');
    }

    let needsFreshRelayTicket = false;
    if (directEndpoint !== null) {
      try {
        return await runWithTicket(ticket, 'direct', directEndpoint);
      } catch (error) {
        if (error instanceof PeerTransferError) throw error;
        if (error instanceof TransferCancelledError || input.signal.aborted) {
          throw new PeerTransferError(400, 'upload_aborted', 'Upload was aborted.');
        }
        if (!(error instanceof TransferNetworkError)) throw mapFailure(error);
        if (error.outcomeUnknown) throw transferOutcomeUnknownError();
        if (error.sourceConsumed) {
          this.invalidateRouteCache(input.targetMachineId);
          throw new PeerTransferError(
            502,
            'upload_stream_interrupted',
            'Direct upload connection dropped after streaming started; retry the upload.'
          );
        }
        this.invalidateRouteCache(input.targetMachineId);
        // Safe fallback only when no payload bytes were written or connection failed.
        needsFreshRelayTicket = true;
      }
    }

    try {
      if (needsFreshRelayTicket) {
        ticket = await this.#mintWorkspaceUploadTicketViaControl(
          input.targetMachineId,
          mintPayload()
        );
        if (input.signal.aborted) {
          await this.#abortWorkspaceUploadTicketViaControl(input.targetMachineId, ticket);
          throw new PeerTransferError(400, 'upload_aborted', 'Upload was aborted.');
        }
      }
      return await runWithTicket(ticket, 'relay');
    } catch (error) {
      return mapFailure(error);
    }
  }

  #resolveInboxDayDirectory(): string {
    const dataRoot = realpathSync(this.#deps.dataDir);
    return ensureSafeDirectoryChain(dataRoot, ['inbox', formatUtcDate()], {
      create: true,
      mode: 0o700
    });
  }

  #assertTicketWorkspaceRootStillValid(ticket: ReceiveTicketRecord): string {
    if (ticket.targetDirectoryCanonical === null) {
      throw new PeerTransferError(403, 'project_not_authorized', 'Ticket is missing a target directory.');
    }
    const canonical = validateAuthorizedDirectoryTarget(
      ticket.targetDirectoryCanonical,
      this.#deps.workspaceRoots.getAuthorizedRoots(),
      this.#deps.dataDir
    );
    return canonical;
  }

  async #receiveSingleFile(
    ticket: ReceiveTicketRecord,
    stream: AsyncIterable<Uint8Array>
  ): Promise<{
    readonly savedPath: string;
    readonly sizeBytes: number;
    readonly sha256: string;
    readonly kind: 'file';
  }> {
    let destDir: string;
    let targetName: string;
    let workspaceRoot: string | null = null;
    if (ticket.placement === 'workspace_relative') {
      workspaceRoot = this.#assertTicketWorkspaceRootStillValid(ticket);
      const segments = parseSafeRelativePath(ticket.targetRelativePath ?? '', {
        code: 'invalid_request'
      });
      const parentSegments = segments.slice(0, -1);
      targetName = segments[segments.length - 1]!;
      destDir = ensureSafeDirectoryChain(workspaceRoot, parentSegments, {
        create: true,
        mode: 0o700
      });
      assertNotInsideServerDataDir(this.#deps.dataDir, destDir);
    } else {
      destDir = this.#resolveInboxDayDirectory();
      targetName = ticket.filename;
    }

    const partPath = path.join(destDir, `.${randomUUID()}.part`);
    let handle: FileHandle | undefined;
    let published = false;
    const hash = createHash('sha256');
    let sizeBytes = 0;
    try {
      handle = await openFile(
        partPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
        0o600
      );
      for await (const raw of stream) {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        if (chunk.byteLength === 0) continue;
        sizeBytes += chunk.byteLength;
        hash.update(chunk);
        let offset = 0;
        while (offset < chunk.byteLength) {
          const res = await handle.write(chunk, offset, chunk.byteLength - offset);
          if (res.bytesWritten <= 0) {
            throw new PeerTransferError(500, 'receive_write_failed', 'Failed to write received file.');
          }
          offset += res.bytesWritten;
        }
      }
      await handle.sync();
      await handle.close();
      handle = undefined;

      let finalPath: string | null = null;
      for (let attempt = 0; attempt < 10_000; attempt += 1) {
        const candidateName = buildDeduplicatedName(targetName, attempt);
        const candidatePath = path.join(destDir, candidateName);
        let existing;
        try {
          existing = lstatSync(candidatePath);
        } catch (error) {
          if ((error as { code?: string }).code !== 'ENOENT') throw error;
          existing = undefined;
        }
        if (existing !== undefined) {
          if (existing.isSymbolicLink()) {
            throw new PeerTransferError(
              403,
              'project_not_authorized',
              'Symbolic links are not permitted in destination paths.'
            );
          }
          continue;
        }
        renameSync(partPath, candidatePath);
        published = true;
        finalPath = candidatePath;
        break;
      }
      if (finalPath === null) {
        throw new PeerTransferError(
          500,
          'receive_name_exhausted',
          'Could not allocate a unique destination filename.'
        );
      }
      const finalReal = realpathSync(finalPath);
      if (workspaceRoot !== null) {
        if (!isWithinDirectoryRoot(workspaceRoot, finalReal)) {
          throw new PeerTransferError(
            403,
            'project_not_authorized',
            'Received file escaped target directory.'
          );
        }
        assertNotInsideServerDataDir(this.#deps.dataDir, finalReal);
      }
      return { savedPath: finalReal, sizeBytes, sha256: hash.digest('hex'), kind: 'file' };
    } finally {
      if (handle !== undefined) {
        try {
          await handle.close();
        } catch {
          // Ignore close failure.
        }
      }
      if (!published) {
        try {
          unlinkSync(partPath);
        } catch {
          // Part file may already be gone.
        }
      }
    }
  }

  async #receiveArchive(
    ticket: ReceiveTicketRecord,
    stream: AsyncIterable<Uint8Array>
  ): Promise<{
    readonly savedPath: string;
    readonly sizeBytes: number;
    readonly sha256: string;
    readonly extractedBytes: number;
    readonly entryCount: number;
    readonly kind: 'folder';
  }> {
    const stagingToken = `.sidera-recv-${randomUUID()}.part`;
    let stagingDir: string | null = null;
    let destinationDir: string;
    let published = false;
    try {
      if (ticket.placement === 'workspace_relative') {
        const workspaceRoot = this.#assertTicketWorkspaceRootStillValid(ticket);
        const segments = parseSafeRelativePath(ticket.targetRelativePath ?? '', {
          code: 'invalid_request'
        });
        this.#validateTargetRelativeChain(workspaceRoot, segments, true);
        const parentDir = ensureSafeDirectoryChain(workspaceRoot, segments.slice(0, -1), {
          create: true,
          mode: 0o700
        });
        assertNotInsideServerDataDir(this.#deps.dataDir, parentDir);
        destinationDir = path.join(parentDir, segments[segments.length - 1]!);
        stagingDir = path.join(parentDir, stagingToken);
        const extraction = await extractTarGzToDirectory({
          stream,
          destinationDir: stagingDir
        });
        let existing;
        try {
          existing = lstatSync(destinationDir);
        } catch (error) {
          if ((error as { code?: string }).code !== 'ENOENT') throw error;
          existing = undefined;
        }
        if (existing === undefined) {
          renameSync(stagingDir, destinationDir);
          published = true;
        } else {
          if (existing.isSymbolicLink() || !existing.isDirectory()) {
            throw new PeerTransferError(
              403,
              'project_not_authorized',
              'Destination folder path is unsafe.'
            );
          }
          moveDirectoryContents(stagingDir, destinationDir);
          rmSync(stagingDir, { recursive: true, force: true });
          published = true;
        }
        const finalReal = realpathSync(destinationDir);
        if (!isWithinDirectoryRoot(workspaceRoot, finalReal)) {
          throw new PeerTransferError(
            403,
            'project_not_authorized',
            'Received folder escaped target directory.'
          );
        }
        assertNotInsideServerDataDir(this.#deps.dataDir, finalReal);
        return {
          savedPath: finalReal,
          sizeBytes: extraction.archiveBytes,
          sha256: extraction.sha256,
          extractedBytes: extraction.extractedBytes,
          entryCount: extraction.entryCount,
          kind: 'folder'
        };
      }

      const dayDir = this.#resolveInboxDayDirectory();
      let finalName: string | null = null;
      let finalDir = '';
      for (let attempt = 0; attempt < 10_000; attempt += 1) {
        const candidateName = buildDeduplicatedName(ticket.filename, attempt);
        const candidatePath = path.join(dayDir, candidateName);
        try {
          lstatSync(candidatePath);
        } catch (error) {
          if ((error as { code?: string }).code !== 'ENOENT') throw error;
          finalName = candidateName;
          finalDir = candidatePath;
          break;
        }
      }
      if (finalName === null) {
        throw new PeerTransferError(
          500,
          'receive_name_exhausted',
          'Could not allocate a unique destination folder name.'
        );
      }
      stagingDir = path.join(dayDir, stagingToken);
      const extraction = await extractTarGzToDirectory({
        stream,
        destinationDir: stagingDir
      });
      renameSync(stagingDir, finalDir);
      published = true;
      return {
        savedPath: realpathSync(finalDir),
        sizeBytes: extraction.archiveBytes,
        sha256: extraction.sha256,
        extractedBytes: extraction.extractedBytes,
        entryCount: extraction.entryCount,
        kind: 'folder'
      };
    } finally {
      if (!published && stagingDir !== null) {
        try {
          rmSync(stagingDir, { recursive: true, force: true });
        } catch {
          // Ignore cleanup failure.
        }
      }
    }
  }

  async receiveTicketStream(
    ticket: ReceiveTicketRecord,
    stream: AsyncIterable<Uint8Array>
  ): Promise<Record<string, unknown>> {
    if (ticket.archive) {
      const result = await this.#receiveArchive(ticket, stream);
      return result as unknown as Record<string, unknown>;
    }
    const result = await this.#receiveSingleFile(ticket, stream);
    return result as unknown as Record<string, unknown>;
  }

  #emit(job: MutableJob): void {
    const snapshot = this.#toPublicJob(job);
    for (const listener of [...this.#listeners]) {
      try {
        listener(snapshot);
      } catch {
        // Listener failures must not affect transfer jobs.
      }
    }
  }

  #toPublicJob(job: MutableJob): PeerTransferJobDto {
    return {
      jobId: job.jobId,
      direction: job.direction,
      sourceChatId: job.sourceChatId,
      sourcePath: job.sourcePath,
      targetMachineId: job.targetMachineId,
      targetLabel: job.targetLabel,
      filename: job.filename,
      kind: job.kind,
      sizeBytes: job.sizeBytes,
      transferredBytes: job.transferredBytes,
      sha256: job.sha256,
      routeUsed: job.routeUsed,
      status: job.status,
      error: job.error,
      errorCode: job.errorCode,
      savedPath: job.savedPath,
      bytesPerSecond: job.bytesPerSecond,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt
    };
  }

  #createJob(input: {
    readonly direction: 'send' | 'upload_to_machine';
    readonly sourceChatId: string | null;
    readonly sourcePath: string | null;
    readonly targetMachineId: string;
    readonly targetLabel: string | null;
    readonly filename: string;
    readonly kind: 'file' | 'folder';
    readonly sizeBytes: number | null;
  }): MutableJob {
    const nowIso = new Date().toISOString();
    const job: MutableJob = {
      jobId: `ptj_${randomUUID()}`,
      direction: input.direction,
      sourceChatId: input.sourceChatId,
      sourcePath: input.sourcePath,
      targetMachineId: input.targetMachineId,
      targetLabel: input.targetLabel,
      filename: input.filename,
      kind: input.kind,
      sizeBytes: input.sizeBytes,
      transferredBytes: 0,
      sha256: null,
      routeUsed: null,
      status: 'preparing',
      error: null,
      errorCode: null,
      savedPath: null,
      bytesPerSecond: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
      startedAtMs: Date.now(),
      abort: new AbortController()
    };
    this.#jobs.set(job.jobId, job);
    if (this.#jobs.size > 200) {
      for (const [id, candidate] of this.#jobs) {
        if (this.#jobs.size <= 150) break;
        if (
          candidate.status === 'completed' ||
          candidate.status === 'failed' ||
          candidate.status === 'cancelled'
        ) {
          this.#jobs.delete(id);
        }
      }
    }
    this.#emit(job);
    return job;
  }

  #markRunning(job: MutableJob): void {
    job.status = 'running';
    job.updatedAt = new Date().toISOString();
    this.#emit(job);
  }

  #markCompleted(job: MutableJob, result: {
    readonly sha256: string;
    readonly sizeBytes: number;
    readonly savedPath: string | null;
    readonly routeUsed: PeerTransferRouteUsed;
  }): PeerTransferJobDto {
    job.status = 'completed';
    job.sha256 = result.sha256;
    job.sizeBytes = result.sizeBytes;
    job.transferredBytes = result.sizeBytes;
    job.savedPath = result.savedPath;
    job.routeUsed = result.routeUsed;
    job.error = null;
    job.errorCode = null;
    job.updatedAt = new Date().toISOString();
    const elapsed = Math.max(0.001, (Date.now() - job.startedAtMs) / 1000);
    job.bytesPerSecond = Math.round(result.sizeBytes / elapsed);
    this.#emit(job);
    return this.#toPublicJob(job);
  }

  #markFailed(job: MutableJob, code: string, message: string): void {
    if (job.status === 'cancelled' || job.status === 'completed') return;
    job.status = 'failed';
    job.error = message;
    job.errorCode = code;
    job.updatedAt = new Date().toISOString();
    this.#emit(job);
  }

  #markCancelled(job: MutableJob): PeerTransferError {
    job.status = 'cancelled';
    job.error = 'Transfer was cancelled.';
    job.errorCode = 'transfer_cancelled';
    job.updatedAt = new Date().toISOString();
    this.#emit(job);
    return new PeerTransferError(409, 'transfer_cancelled', 'Transfer was cancelled.', {
      job: this.#toPublicJob(job)
    });
  }

  #updateProgress(job: MutableJob, transferredBytes: number, hash?: ReturnType<typeof createHash>): void {
    if (
      job.status === 'completed' ||
      job.status === 'failed' ||
      job.status === 'cancelled' ||
      job.abort.signal.aborted
    ) {
      return;
    }
    job.transferredBytes = transferredBytes;
    if (hash !== undefined) job.sha256 = null;
    const elapsed = Math.max(0.001, (Date.now() - job.startedAtMs) / 1000);
    job.bytesPerSecond = Math.round(transferredBytes / elapsed);
    job.updatedAt = new Date().toISOString();
    this.#emit(job);
  }

  async #performStreamingPut(input: {
    readonly url: URL;
    readonly headers: Readonly<Record<string, string>>;
    readonly stream: AsyncIterable<Uint8Array>;
    readonly contentLength?: number;
    readonly signal: AbortSignal;
    readonly onChunk: (chunk: Buffer) => void;
    readonly waitForConnectBeforeRead?: boolean;
  }): Promise<{ readonly statusCode: number; readonly body: Buffer }> {
    if (input.signal.aborted) throw new TransferCancelledError();
    return new Promise((resolve, reject) => {
      const transport = input.url.protocol === 'https:' ? https : http;
      let settled = false;
      let socketConnected = false;
      let payloadAttempted = false;
      let payloadWritten = false;
      let bodyFullySent = false;
      let sourceConsumed = false;
      const operationAbort = new AbortController();
      let req: http.ClientRequest | undefined;
      let signalConnectWait: () => void = () => undefined;
      const connectReady = new Promise<void>((resolveWait) => {
        signalConnectWait = resolveWait;
      });
      const abortOperation = (): void => {
        if (!operationAbort.signal.aborted) operationAbort.abort();
        signalConnectWait();
      };
      const cleanup = (): void => {
        input.signal.removeEventListener('abort', onAbort);
      };
      const makeNetworkError = (message: string): TransferNetworkError =>
        new TransferNetworkError(message, payloadWritten || bodyFullySent, sourceConsumed);
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        abortOperation();
        reject(error);
      };
      const succeed = (result: { statusCode: number; body: Buffer }): void => {
        if (settled) return;
        settled = true;
        cleanup();
        abortOperation();
        if (req !== undefined && !req.destroyed && !bodyFullySent) {
          req.destroy();
        }
        resolve(result);
      };
      const markConnected = (): void => {
        socketConnected = true;
        if (payloadAttempted) payloadWritten = true;
        signalConnectWait();
      };
      const onAbort = (): void => {
        if (req !== undefined && !req.destroyed) req.destroy();
        fail(new TransferCancelledError());
      };
      input.signal.addEventListener('abort', onAbort, { once: true });
      operationAbort.signal.addEventListener('abort', signalConnectWait, { once: true });

      req = transport.request(
        input.url,
        {
          method: 'PUT',
          headers: {
            ...input.headers,
            ...(input.contentLength !== undefined
              ? { 'content-length': String(input.contentLength) }
              : {})
          }
        },
        (res) => {
          signalConnectWait();
          let responseEnded = false;
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer | string) => {
            chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
          });
          res.once('end', () => {
            responseEnded = true;
            if (input.signal.aborted) {
              fail(new TransferCancelledError());
              return;
            }
            succeed({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks) });
          });
          res.once('aborted', () => {
            if (responseEnded) return;
            fail(
              input.signal.aborted
                ? new TransferCancelledError()
                : makeNetworkError('Target response was aborted before completion.')
            );
          });
          res.once('error', (error) => {
            if (responseEnded) return;
            fail(
              input.signal.aborted
                ? new TransferCancelledError()
                : makeNetworkError(error.message)
            );
          });
          res.once('close', () => {
            if (responseEnded || settled) return;
            fail(
              input.signal.aborted
                ? new TransferCancelledError()
                : makeNetworkError('Target connection closed before the response completed.')
            );
          });
        }
      );
      let observedSocket: http.ClientRequest['socket'];
      const attachSocket = (socket: http.ClientRequest['socket']): void => {
        if (socket === null || socket === undefined || socket === observedSocket) return;
        observedSocket = socket;
        if (socket.connecting) {
          socket.once('connect', markConnected);
        } else if (!socket.destroyed) {
          markConnected();
        }
      };
      req.once('socket', (socket) => attachSocket(socket));
      if (req.socket !== null && req.socket !== undefined) attachSocket(req.socket);
      req.once('error', (error) => {
        signalConnectWait();
        fail(
          input.signal.aborted
            ? new TransferCancelledError()
            : makeNetworkError(error.message)
        );
      });
      req.once('close', () => {
        signalConnectWait();
        if (
          input.waitForConnectBeforeRead === true &&
          !settled &&
          !socketConnected
        ) {
          fail(makeNetworkError('Request closed before connection completed.'));
        }
      });
      req.setTimeout(120_000, () => {
        req?.destroy(new Error('Transfer timed out.'));
      });

      void (async () => {
        try {
          if (input.waitForConnectBeforeRead === true) {
            if (req !== undefined && !req.destroyed) req.flushHeaders();
            if (req?.socket && !req.socket.connecting && !req.socket.destroyed) {
              markConnected();
            }
            await connectReady;
            if (
              settled ||
              input.signal.aborted ||
              operationAbort.signal.aborted ||
              !socketConnected
            ) {
              return;
            }
          }
          sourceConsumed = true;
          const iterator = (input.stream as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
          for (;;) {
            if (input.signal.aborted) throw new TransferCancelledError();
            if (operationAbort.signal.aborted) return;
            const next = await new Promise<IteratorResult<Uint8Array>>((resolveNext, rejectNext) => {
              let done = false;
              const onAbortNext = (): void => {
                if (done) return;
                done = true;
                operationAbort.signal.removeEventListener('abort', onAbortNext);
                rejectNext(new TransferCancelledError());
              };
              operationAbort.signal.addEventListener('abort', onAbortNext, { once: true });
              iterator.next().then(
                (result) => {
                  if (done) return;
                  done = true;
                  operationAbort.signal.removeEventListener('abort', onAbortNext);
                  resolveNext(result);
                },
                (error) => {
                  if (done) return;
                  done = true;
                  operationAbort.signal.removeEventListener('abort', onAbortNext);
                  rejectNext(error instanceof Error ? error : new Error(String(error)));
                }
              );
            });
            if (next.done) break;
            if (input.signal.aborted) throw new TransferCancelledError();
            if (operationAbort.signal.aborted) return;
            const raw = next.value as Buffer | Uint8Array;
            const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
            if (chunk.byteLength === 0) continue;
            const activeReq = req;
            const canContinue = activeReq.write(chunk);
            payloadAttempted = true;
            if (socketConnected) payloadWritten = true;
            if (!canContinue) {
              await new Promise<void>((resolveDrain, rejectDrain) => {
                let drainDone = false;
                const cleanupDrain = (): void => {
                  activeReq.off('drain', onDrain);
                  activeReq.off('error', onError);
                  activeReq.off('close', onClose);
                  operationAbort.signal.removeEventListener('abort', onAbortDrain);
                };
                const onDrain = (): void => {
                  if (drainDone) return;
                  drainDone = true;
                  cleanupDrain();
                  resolveDrain();
                };
                const onError = (error: Error): void => {
                  if (drainDone) return;
                  drainDone = true;
                  cleanupDrain();
                  rejectDrain(
                    input.signal.aborted
                      ? new TransferCancelledError()
                      : makeNetworkError(error.message)
                  );
                };
                const onClose = (): void => {
                  if (drainDone) return;
                  drainDone = true;
                  cleanupDrain();
                  if (input.signal.aborted || operationAbort.signal.aborted) {
                    rejectDrain(new TransferCancelledError());
                  } else {
                    rejectDrain(makeNetworkError('Request closed before backpressure drained.'));
                  }
                };
                const onAbortDrain = (): void => {
                  if (drainDone) return;
                  drainDone = true;
                  cleanupDrain();
                  rejectDrain(new TransferCancelledError());
                };
                activeReq.once('drain', onDrain);
                activeReq.once('error', onError);
                activeReq.once('close', onClose);
                operationAbort.signal.addEventListener('abort', onAbortDrain, { once: true });
              });
            }
            if (input.signal.aborted) throw new TransferCancelledError();
            if (operationAbort.signal.aborted) return;
            input.onChunk(chunk);
          }
          if (input.signal.aborted) throw new TransferCancelledError();
          if (operationAbort.signal.aborted) return;
          bodyFullySent = true;
          if (req !== undefined && !req.destroyed) req.end();
        } catch (error) {
          if (input.signal.aborted) {
            if (req !== undefined && !req.destroyed) req.destroy();
            fail(new TransferCancelledError());
            return;
          }
          if (operationAbort.signal.aborted) return;
          if (req !== undefined && !req.destroyed) req.destroy();
          if (!settled) {
            fail(
              error instanceof TransferNetworkError
                ? error
                : error instanceof Error
                  ? error
                  : new Error(String(error))
            );
          }
        }
      })();
    });
  }

  async #runAttempt(input: {
    readonly job: MutableJob;
    readonly source: PreparedSource;
    readonly mode: 'direct' | 'relay';
    readonly directEndpoint?: DirectEndpointCandidate;
    readonly ticketSecret: string;
    readonly targetMachineId: string;
  }): Promise<{
    readonly sha256: string;
    readonly sizeBytes: number;
    readonly savedPath: string | null;
    readonly routeUsed: PeerTransferRouteUsed;
  }> {
    const { job, source } = input;
    let url: URL;
    if (input.mode === 'direct') {
      if (input.directEndpoint === undefined) {
        throw new PeerTransferError(502, 'missing_direct_endpoint', 'Direct endpoint is unavailable.');
      }
      url = new URL('/api/peer-transfer/p2p-stream', input.directEndpoint.url);
    } else {
      const origin = this.#localOrigin();
      if (origin === null) {
        throw new PeerTransferError(
          503,
          'server_not_listening',
          'Relay transfer requires the local server to be listening.'
        );
      }
      url = new URL(
        `/api/m/${encodeURIComponent(input.targetMachineId)}/peer-transfer/relay-stream`,
        origin
      );
    }
    const routeUsed: PeerTransferRouteUsed =
      input.mode === 'relay'
        ? 'hub_relay'
        : routeUsedForEndpoint(input.directEndpoint!);
    job.routeUsed = routeUsed;
    job.updatedAt = new Date().toISOString();
    this.#emit(job);
    const sourceStream = source.openStream();
    const hash = createHash('sha256');
    let transferred = 0;
    try {
      const response = await this.#performStreamingPut({
        url,
        headers: {
          authorization: `Bearer ${input.ticketSecret}`,
          'content-type': 'application/x-sidera-stream'
        },
        stream: sourceStream,
        ...(source.kind === 'file' && source.sizeBytes !== null
          ? { contentLength: source.sizeBytes }
          : {}),
        signal: job.abort.signal,
        waitForConnectBeforeRead: source.ownsStream === false,
        onChunk: (chunk) => {
          hash.update(chunk);
          transferred += chunk.byteLength;
          this.#updateProgress(job, transferred, hash);
        }
      });
      if (response.statusCode < 200 || response.statusCode >= 300) {
        const parsed = parseHttpJsonBody(response.body);
        const errorCode =
          typeof parsed?.error === 'string' ? parsed.error : 'remote_transfer_failed';
        const message =
          typeof parsed?.message === 'string'
            ? parsed.message
            : `Target machine rejected transfer (HTTP ${response.statusCode}).`;
        const details: Record<string, unknown> = {};
        if (parsed !== undefined) {
          for (const [key, value] of Object.entries(parsed)) {
            if (key !== 'error' && key !== 'message') details[key] = value;
          }
        }
        throw new PeerTransferError(
          response.statusCode >= 400 && response.statusCode < 600 ? response.statusCode : 502,
          errorCode,
          message,
          Object.keys(details).length > 0 ? details : undefined
        );
      }
      const parsed = parseHttpJsonBody(response.body);
      const data =
        parsed !== undefined &&
        typeof parsed.data === 'object' &&
        parsed.data !== null &&
        !Array.isArray(parsed.data)
          ? (parsed.data as Record<string, unknown>)
          : parsed;
      const savedPath = typeof data?.savedPath === 'string' ? data.savedPath : null;
      return {
        sha256: hash.digest('hex'),
        sizeBytes: transferred,
        savedPath,
        routeUsed
      };
    } finally {
      if (source.ownsStream !== false && !sourceStream.destroyed) sourceStream.destroy();
    }
  }

  async #prepareSendSource(input: {
    readonly sourceChatId: string | undefined;
    readonly sourcePath: string;
  }): Promise<PreparedSource> {
    let resolvedPath: string;
    let isDirectory: boolean;
    let lstatSize = 0;
    if (input.sourceChatId !== undefined) {
      const chatId = assertValidChatId(input.sourceChatId);
      try {
        const target = await resolveChatAuthorizedTarget(
          this.#deps.chat.service,
          chatId,
          input.sourcePath,
          this.#deps.workspaceRoots.getAuthorizedRoots(),
          { requireFile: false }
        );
        verifyResolvedChatTargetIdentity(target);
        if (target.relativePath !== '') {
          parseSafeRelativePath(target.relativePath, { code: 'invalid_upload_path' });
        }
        assertNotInsideServerDataDir(this.#deps.dataDir, target.targetPath);
        resolvedPath = realpathSync(target.targetPath);
        isDirectory = target.isDirectory;
        lstatSize = target.sizeBytes;
      } catch (error) {
        if (error instanceof PeerTransferError) throw error;
        if (error instanceof WorkspaceInspectorError) {
          if (
            error.code === 'project_not_authorized' ||
            error.code === 'workspace_symlink_refused' ||
            error.status === 403
          ) {
            throw new PeerTransferError(403, 'project_not_authorized', error.message);
          }
          if (error.code === 'workspace_path_not_found') {
            throw new PeerTransferError(404, 'workspace_path_not_found', error.message);
          }
          if (error.code === 'chat_not_found') {
            throw new PeerTransferError(404, 'chat_not_found', error.message);
          }
          throw new PeerTransferError(
            error.status >= 400 && error.status < 500 ? error.status : 400,
            error.code === 'workspace_path_invalid' ? 'invalid_upload_path' : error.code,
            error.message
          );
        }
        const errCode = (error as { code?: string }).code;
        if (errCode === 'chat_not_found') {
          throw new PeerTransferError(404, 'chat_not_found', 'Chat not found.');
        }
        if (errCode === 'ENOENT') {
          throw new PeerTransferError(
            404,
            'workspace_path_not_found',
            'Source path does not exist.'
          );
        }
        throw error;
      }
    } else {
      const resolved = resolveAuthorizedAbsoluteTarget(
        input.sourcePath,
        this.#deps.workspaceRoots.getAuthorizedRoots(),
        this.#deps.dataDir
      );
      resolvedPath = resolved.targetPath;
      isDirectory = resolved.isDirectory;
      lstatSize = resolved.sizeBytes;
    }
    const stat = lstatSync(resolvedPath);
    if (stat.isSymbolicLink()) {
      throw new PeerTransferError(
        403,
        'project_not_authorized',
        'Symbolic links are not permitted as transfer source.'
      );
    }
    const fileName = validatePlainFilename(path.basename(resolvedPath));
    if (isDirectory || stat.isDirectory()) {
      return {
        kind: 'folder',
        archive: true,
        fileName,
        resolvedPath,
        sizeBytes: null,
        estimatedSizeBytes: estimateDirectoryBytes(resolvedPath),
        openStream: () => createTarGzStream(resolvedPath, { includeRoot: false })
      };
    }
    if (!stat.isFile()) {
      throw new PeerTransferError(
        400,
        'invalid_upload_path',
        'Source path must reference a regular file or directory.'
      );
    }
    void lstatSize;
    const sizeBytes = stat.size;
    return {
      kind: 'file',
      archive: false,
      fileName,
      resolvedPath,
      sizeBytes,
      estimatedSizeBytes: sizeBytes,
      openStream: () => {
        const fd = openSync(
          resolvedPath,
          fsConstants.O_RDONLY |
            (typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0) |
            fsConstants.O_NOFOLLOW
        );
        try {
          const fdStat = fstatSync(fd);
          if (!fdStat.isFile()) {
            closeSync(fd);
            throw new PeerTransferError(
              400,
              'invalid_upload_path',
              'Source path is not a regular file.'
            );
          }
        } catch (error) {
          try {
            closeSync(fd);
          } catch {
            // Ignore close failure.
          }
          throw error;
        }
        return createReadStream('', {
          fd,
          autoClose: true,
          highWaterMark: 64 * 1024
        });
      }
    };
  }

  async sendTransfer(rawBody: unknown): Promise<PeerTransferJobDto> {
    if (typeof rawBody !== 'object' || rawBody === null || Array.isArray(rawBody)) {
      throw new PeerTransferError(400, 'invalid_request', 'Request body must be a JSON object.');
    }
    const body = rawBody as Record<string, unknown>;
    const allowed = new Set([
      'sourceChatId',
      'sourcePath',
      'targetMachineId',
      'placement',
      'targetDirectory',
      'targetRelativePath',
      'confirmRelay'
    ]);
    for (const key of Object.keys(body)) {
      if (!allowed.has(key)) {
        throw new PeerTransferError(
          400,
          'invalid_request',
          `Request contains unknown field '${key}'.`
        );
      }
    }
    if (typeof body.sourcePath !== 'string' || body.sourcePath.trim() === '') {
      throw new PeerTransferError(400, 'invalid_request', "'sourcePath' is required.");
    }
    if (typeof body.targetMachineId !== 'string' || body.targetMachineId.trim() === '') {
      throw new PeerTransferError(400, 'invalid_request', "'targetMachineId' is required.");
    }
    if (body.placement !== 'inbox' && body.placement !== 'workspace_relative') {
      throw new PeerTransferError(
        400,
        'invalid_placement',
        "'placement' must be 'inbox' or 'workspace_relative'."
      );
    }
    if (body.confirmRelay !== undefined && typeof body.confirmRelay !== 'boolean') {
      throw new PeerTransferError(400, 'invalid_request', "'confirmRelay' must be a boolean.");
    }
    const confirmRelay = body.confirmRelay === true;
    const sourceChatIdRaw = body.sourceChatId;
    if (
      sourceChatIdRaw !== undefined &&
      (typeof sourceChatIdRaw !== 'string' || sourceChatIdRaw.trim() === '')
    ) {
      throw new PeerTransferError(400, 'invalid_request', "'sourceChatId' must be a string.");
    }
    if (
      body.targetDirectory !== undefined &&
      (typeof body.targetDirectory !== 'string' || body.targetDirectory.trim() === '')
    ) {
      throw new PeerTransferError(400, 'invalid_request', "'targetDirectory' must be a string.");
    }
    if (
      body.targetRelativePath !== undefined &&
      (typeof body.targetRelativePath !== 'string' || body.targetRelativePath.trim() === '')
    ) {
      throw new PeerTransferError(400, 'invalid_request', "'targetRelativePath' must be a string.");
    }
    if (body.placement === 'workspace_relative' && typeof body.targetDirectory !== 'string') {
      throw new PeerTransferError(
        400,
        'invalid_request',
        "'targetDirectory' is required for workspace_relative placement."
      );
    }

    const targetMachineId = body.targetMachineId.trim();
    const sourcePath = body.sourcePath.trim();
    const source = await this.#prepareSendSource({
      sourceChatId:
        sourceChatIdRaw === undefined ? undefined : (sourceChatIdRaw as string).trim(),
      sourcePath
    });

    let targetRelativePath: string | undefined;
    if (body.placement === 'workspace_relative') {
      if (typeof body.targetRelativePath === 'string' && body.targetRelativePath.trim() !== '') {
        const segments = parseSafeRelativePath(body.targetRelativePath.trim(), {
          code: 'invalid_request'
        });
        targetRelativePath = segments.join('/');
      } else {
        targetRelativePath = source.fileName;
      }
    }

    const target = this.#resolveTarget(targetMachineId);
    let directEndpoint = await this.#resolveDirectRoute(targetMachineId, target.endpoints);
    if (
      directEndpoint === null &&
      source.estimatedSizeBytes > DEFAULT_SOFT_SINGLE_LIMIT_BYTES &&
      !confirmRelay
    ) {
      throw new PeerTransferError(
        409,
        'relay_confirmation_required',
        'Direct P2P is unavailable and the transfer exceeds the relay threshold. Confirm relay to continue.',
        {
          sizeBytes: source.estimatedSizeBytes,
          softSingleLimitBytes: DEFAULT_SOFT_SINGLE_LIMIT_BYTES
        }
      );
    }

    const job = this.#createJob({
      direction: 'send',
      sourceChatId: sourceChatIdRaw === undefined ? null : (sourceChatIdRaw as string).trim(),
      sourcePath,
      targetMachineId,
      targetLabel: target.label,
      filename: source.fileName,
      kind: source.kind,
      sizeBytes: source.kind === 'file' ? source.sizeBytes : null
    });

    const mintPayload = (): Record<string, unknown> => ({
      placement: body.placement,
      ...(typeof body.targetDirectory === 'string'
        ? { targetDirectory: body.targetDirectory }
        : {}),
      ...(targetRelativePath !== undefined ? { targetRelativePath } : {}),
      archive: source.archive,
      filename: source.fileName
    });

    try {
      let completed: {
        readonly sha256: string;
        readonly sizeBytes: number;
        readonly savedPath: string | null;
        readonly routeUsed: PeerTransferRouteUsed;
      } | null = null;

      if (directEndpoint !== null) {
        this.#markRunning(job);
        const firstTicket = await this.#mintTicketViaControl(targetMachineId, mintPayload());
        try {
          completed = await this.#runAttempt({
            job,
            source,
            mode: 'direct',
            directEndpoint,
            ticketSecret: firstTicket.ticketSecret,
            targetMachineId
          });
        } catch (error) {
          if (error instanceof TransferCancelledError || job.abort.signal.aborted) {
            throw this.#markCancelled(job);
          }
          if (error instanceof PeerTransferError) throw error;
          if (!(error instanceof TransferNetworkError)) throw error;
          if (error.outcomeUnknown) {
            throw transferOutcomeUnknownError();
          }
          this.invalidateRouteCache(targetMachineId);
          this.#updateProgress(job, 0, createHash('sha256'));
          const reprobed = await this.#resolveDirectRoute(targetMachineId, target.endpoints, {
            forceReprobe: true
          });
          if (reprobed !== null && reprobed.url !== directEndpoint.url) {
            directEndpoint = reprobed;
            try {
              const retryTicket = await this.#mintTicketViaControl(targetMachineId, mintPayload());
              completed = await this.#runAttempt({
                job,
                source,
                mode: 'direct',
                directEndpoint,
                ticketSecret: retryTicket.ticketSecret,
                targetMachineId
              });
            } catch (retryError) {
              if (retryError instanceof TransferCancelledError || job.abort.signal.aborted) {
                throw this.#markCancelled(job);
              }
              if (retryError instanceof PeerTransferError) throw retryError;
              if (!(retryError instanceof TransferNetworkError)) throw retryError;
              if (retryError.outcomeUnknown) {
                throw transferOutcomeUnknownError();
              }
              this.invalidateRouteCache(targetMachineId);
              this.#updateProgress(job, 0, createHash('sha256'));
              if (
                source.estimatedSizeBytes > DEFAULT_SOFT_SINGLE_LIMIT_BYTES &&
                !confirmRelay
              ) {
                throw new PeerTransferError(
                  409,
                  'relay_confirmation_required',
                  'Direct P2P failed and the transfer exceeds the relay threshold. Confirm relay to continue.',
                  {
                    sizeBytes: source.estimatedSizeBytes,
                    softSingleLimitBytes: DEFAULT_SOFT_SINGLE_LIMIT_BYTES
                  }
                );
              }
            }
          } else if (
            source.estimatedSizeBytes > DEFAULT_SOFT_SINGLE_LIMIT_BYTES &&
            !confirmRelay
          ) {
            throw new PeerTransferError(
              409,
              'relay_confirmation_required',
              'Direct P2P failed and the transfer exceeds the relay threshold. Confirm relay to continue.',
              {
                sizeBytes: source.estimatedSizeBytes,
                softSingleLimitBytes: DEFAULT_SOFT_SINGLE_LIMIT_BYTES
              }
            );
          }
        }
      }

      if (completed === null) {
        if (job.status !== 'running') this.#markRunning(job);
        const relayTicket = await this.#mintTicketViaControl(targetMachineId, mintPayload());
        completed = await this.#runAttempt({
          job,
          source,
          mode: 'relay',
          ticketSecret: relayTicket.ticketSecret,
          targetMachineId
        });
      }

      return this.#markCompleted(job, completed);
    } catch (error) {
      if (error instanceof TransferCancelledError || job.abort.signal.aborted) {
        if (job.status !== 'cancelled') throw this.#markCancelled(job);
        throw new PeerTransferError(409, 'transfer_cancelled', 'Transfer was cancelled.', {
          job: this.#toPublicJob(job)
        });
      }
      if (error instanceof PeerTransferError) {
        this.#markFailed(job, error.code, error.message);
        throw error;
      }
      if (error instanceof TransferNetworkError && error.outcomeUnknown) {
        const outcomeError = transferOutcomeUnknownError();
        this.#markFailed(job, outcomeError.code, outcomeError.message);
        throw outcomeError;
      }
      this.#markFailed(
        job,
        'transfer_failed',
        error instanceof Error ? error.message : 'Transfer failed.'
      );
      throw new PeerTransferError(
        502,
        'transfer_failed',
        error instanceof Error ? error.message : 'Transfer failed.'
      );
    }
  }

  async uploadToMachine(input: {
    readonly targetMachineId: unknown;
    readonly confirmRelay: unknown;
    readonly placement?: unknown;
    readonly targetDirectory?: unknown;
    readonly targetRelativePath?: unknown;
    readonly rawFilenameHeader: string | undefined;
    readonly contentLength?: number;
    readonly stream: AsyncIterable<Uint8Array>;
  }): Promise<PeerTransferJobDto> {
    if (typeof input.targetMachineId !== 'string' || input.targetMachineId.trim() === '') {
      throw new PeerTransferError(400, 'invalid_request', "'targetMachineId' is required.");
    }
    const targetMachineId = input.targetMachineId.trim();
    const filename = decodeFilenameHeader(input.rawFilenameHeader);

    let confirmRelay = false;
    if (typeof input.confirmRelay === 'boolean') {
      confirmRelay = input.confirmRelay;
    } else if (typeof input.confirmRelay === 'string') {
      const normalized = input.confirmRelay.trim().toLowerCase();
      if (normalized === '1' || normalized === 'true') confirmRelay = true;
      else if (normalized === '' || normalized === '0' || normalized === 'false') confirmRelay = false;
      else {
        throw new PeerTransferError(
          400,
          'invalid_request',
          "'confirmRelay' must be '1' or '0'."
        );
      }
    } else if (input.confirmRelay !== undefined) {
      throw new PeerTransferError(400, 'invalid_request', "'confirmRelay' is invalid.");
    }

    const placement = input.placement === undefined ? 'inbox' : input.placement;
    if (placement !== 'inbox' && placement !== 'workspace_relative') {
      throw new PeerTransferError(
        400,
        'invalid_placement',
        "'placement' must be 'inbox' or 'workspace_relative'."
      );
    }
    let targetDirectory: string | undefined;
    let targetRelativePath: string | undefined;
    if (placement === 'workspace_relative') {
      if (typeof input.targetDirectory !== 'string' || input.targetDirectory.trim() === '') {
        throw new PeerTransferError(
          400,
          'invalid_request',
          "'targetDirectory' is required for workspace_relative placement."
        );
      }
      targetDirectory = input.targetDirectory.trim();
      if (typeof input.targetRelativePath === 'string' && input.targetRelativePath.trim() !== '') {
        targetRelativePath = parseSafeRelativePath(input.targetRelativePath.trim(), {
          code: 'invalid_request'
        }).join('/');
      } else {
        targetRelativePath = filename;
      }
    }

    const target = this.#resolveTarget(targetMachineId);
    const directEndpoint = await this.#resolveDirectRoute(targetMachineId, target.endpoints);
    if (directEndpoint === null && !confirmRelay) {
      if (input.contentLength === undefined || input.contentLength > DEFAULT_SOFT_SINGLE_LIMIT_BYTES) {
        throw new PeerTransferError(
          409,
          'relay_confirmation_required',
          'Direct P2P is unavailable and the upload exceeds the relay threshold. Confirm relay to continue.',
          {
            sizeBytes: input.contentLength ?? 0,
            softSingleLimitBytes: DEFAULT_SOFT_SINGLE_LIMIT_BYTES
          }
        );
      }
    }

    const job = this.#createJob({
      direction: 'upload_to_machine',
      sourceChatId: null,
      sourcePath: null,
      targetMachineId,
      targetLabel: target.label,
      filename,
      kind: 'file',
      sizeBytes: input.contentLength ?? null
    });

    const sourceWrapper: PreparedSource = {
      kind: 'file',
      archive: false,
      fileName: filename,
      resolvedPath: '',
      sizeBytes: input.contentLength ?? null,
      estimatedSizeBytes: input.contentLength ?? 0,
      ownsStream: false,
      openStream: () =>
        input.stream as unknown as Readable
    };

    const mintPayload: Record<string, unknown> = {
      placement,
      ...(targetDirectory === undefined ? {} : { targetDirectory }),
      ...(targetRelativePath === undefined ? {} : { targetRelativePath }),
      archive: false,
      filename
    };

    try {
      this.#markRunning(job);
      const ticket = await this.#mintTicketViaControl(targetMachineId, mintPayload);
      const completed = await this.#runAttempt({
        job,
        source: sourceWrapper,
        mode: directEndpoint === null ? 'relay' : 'direct',
        ...(directEndpoint === null ? {} : { directEndpoint }),
        ticketSecret: ticket.ticketSecret,
        targetMachineId
      });
      return this.#markCompleted(job, completed);
    } catch (error) {
      if (error instanceof TransferCancelledError || job.abort.signal.aborted) {
        throw this.#markCancelled(job);
      }
      if (error instanceof PeerTransferError) {
        this.#markFailed(job, error.code, error.message);
        throw error;
      }
      if (error instanceof TransferNetworkError) {
        this.invalidateRouteCache(targetMachineId);
        if (error.outcomeUnknown) {
          const outcomeError = transferOutcomeUnknownError();
          this.#markFailed(job, outcomeError.code, outcomeError.message);
          throw outcomeError;
        }
        this.#markFailed(job, 'transfer_failed', error.message);
        throw new PeerTransferError(502, 'transfer_failed', error.message);
      }
      this.#markFailed(
        job,
        'upload_failed',
        error instanceof Error ? error.message : 'Upload failed.'
      );
      throw new PeerTransferError(
        400,
        'upload_failed',
        error instanceof Error ? error.message : 'Upload failed.'
      );
    }
  }

  listJobs(): PeerTransferJobDto[] {
    return [...this.#jobs.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((job) => this.#toPublicJob(job));
  }

  getJob(jobId: string): PeerTransferJobDto | null {
    const job = this.#jobs.get(jobId);
    return job === undefined ? null : this.#toPublicJob(job);
  }

  cancelJob(jobId: string): PeerTransferJobDto {
    const job = this.#jobs.get(jobId);
    if (job === undefined) {
      throw new PeerTransferError(404, 'job_not_found', `Transfer job '${jobId}' was not found.`);
    }
    if (
      job.status === 'completed' ||
      job.status === 'failed' ||
      job.status === 'cancelled'
    ) {
      return this.#toPublicJob(job);
    }
    job.status = 'cancelled';
    job.error = 'Transfer was cancelled.';
    job.errorCode = 'transfer_cancelled';
    job.updatedAt = new Date().toISOString();
    this.#emit(job);
    if (!job.abort.signal.aborted) job.abort.abort();
    return this.#toPublicJob(job);
  }

  subscribe(listener: (job: PeerTransferJobDto) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const job of this.#jobs.values()) {
      if (job.status === 'preparing' || job.status === 'running') {
        job.status = 'cancelled';
        job.errorCode = 'server_closing';
        job.updatedAt = new Date().toISOString();
        try {
          job.abort.abort();
        } catch {
          // Ignore abort failure.
        }
      }
    }
    for (const ticket of this.#workspaceUploadTicketsById.values()) {
      if (!ticket.abort.signal.aborted) {
        try {
          ticket.abort.abort(new Error('server_closing'));
        } catch {
          // Ignore abort failure.
        }
      }
    }
    this.#listeners.clear();
    this.#ticketsByHash.clear();
    this.#workspaceUploadTicketsById.clear();
    this.#workspaceUploadTicketsByHash.clear();
    this.#routeCache.clear();
  }
}
