import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import os from 'node:os';

import type Database from 'better-sqlite3';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  isLoopbackHost,
  isLoopbackPeer,
  localRequestBoundaryError,
  normalizePeerAddress
} from '../config.js';
import {
  RemoteAccessStore,
  type RemoteDeviceRecord,
  type RemoteSettingsRecord
} from './store.js';

export const DEVICE_SESSION_COOKIE_NAME = 'sidera_device_session';
export const DEVICE_SESSION_TTL_SECONDS = 2_592_000;
export const DEFAULT_PAIRING_TTL_SECONDS = 300;
export const MIN_PAIRING_TTL_SECONDS = 60;
export const MAX_PAIRING_TTL_SECONDS = 900;
export const PAIRING_RATE_WINDOW_MS = 60_000;
export const PAIRING_RATE_LIMIT_PER_CLIENT = 5;
export const PAIRING_RATE_LIMIT_GLOBAL = 20;
export const PAIRING_MAX_CODE_FAILURES = 5;
export const LAST_SEEN_THROTTLE_MS = 30_000;
const PAIRING_PRUNE_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_LABEL_LENGTH = 80;
const MAX_SESSION_COOKIE_LENGTH = 256;

export const FORWARDED_PROXY_HEADERS = [
  'x-forwarded-for',
  'x-real-ip',
  'forwarded',
  'x-forwarded-host',
  'x-forwarded-proto',
  'cf-connecting-ip'
] as const;

export const REMOTE_ALLOWED_CLI_ROUTES: ReadonlySet<string> = new Set([
  'GET /api/cli/worktrees/peer-bindings',
  'GET /api/cli/worktrees/peers',
  'POST /api/cli/worktrees/archive-branch',
  'POST /api/cli/worktrees/recall-branch',
  'GET /api/cli/orchestration/inbox',
  'POST /api/cli/orchestration/presence',
  'POST /api/cli/orchestration/inbox/flush'
]);

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const CHAT_ATTACHMENT_PATH = /^\/api\/chats\/[0-9a-f-]{36}\/attachments$/i;
const FEDERATED_CHAT_ATTACHMENT_PATH = /^\/api\/m\/[^/]+\/chats\/[0-9a-f-]{36}\/attachments$/i;
const WORKSPACE_UPLOAD_PATH = /^\/api\/chats\/[^/]+\/workspace-uploads$/i;
const FEDERATED_WORKSPACE_UPLOAD_PATH = /^\/api\/m\/[^/]+\/chats\/[^/]+\/workspace-uploads$/i;
const FEDERATED_RELAY_STREAM_PATH = /^\/api\/m\/[^/]+\/peer-transfer\/relay-stream$/i;
const FEDERATED_P2P_WORKSPACE_UPLOAD_PATH =
  /^\/api\/m\/[^/]+\/peer-transfer\/p2p-workspace-upload$/i;
const FEDERATED_INTERNAL_PAIR_DEVICE_ID = '__federated_paired_device__';

export const REMOTE_AUTH_REQUIRED_ERROR = {
  error: 'remote_auth_required',
  message: '需要完成设备扫码配对后才能远程访问工作台。'
} as const;

export const REMOTE_ACCESS_DISABLED_ERROR = {
  error: 'remote_access_disabled',
  message: '宿主机尚未开启远程访问。'
} as const;

export const LOCAL_OWNER_REQUIRED_ERROR = {
  error: 'local_owner_required',
  message: '仅限在宿主机本机管理远程开关与配对设备。'
} as const;

export const HOST_GUI_LOCAL_ONLY_ERROR = {
  error: 'host_gui_action_local_only',
  message: '该操作会调起宿主机桌面窗口，仅限在 Mac 本机执行；请直接从目录列表选择或手动输入路径。'
} as const;

export const CLI_ENDPOINT_LOCAL_ONLY_MESSAGE =
  'Internal CLI endpoints are restricted to local loopback.';

export type RemoteAuthMode = 'local_loopback' | 'paired_device' | 'unauthenticated';

export interface RequestAccessContext {
  readonly authMode: RemoteAuthMode;
  readonly isProxied: boolean;
  readonly remoteEnabled: boolean;
  readonly deviceId: string | null;
  readonly deviceLabel: string | null;
}

export interface RequestBoundaryFailure {
  readonly statusCode: 401 | 403;
  readonly code:
    | 'forbidden_peer'
    | 'forbidden_host'
    | 'forbidden_origin'
    | 'remote_access_disabled'
    | 'remote_auth_required';
  readonly message: string;
}

export interface RemoteAccessAddress {
  readonly kind: 'tailscale' | 'lan' | 'loopback';
  readonly interface: string;
  readonly address: string;
  readonly url: string;
  readonly recommended: boolean;
}

export interface UnauthenticatedRemoteStatus {
  readonly authenticated: false;
  readonly authMode: 'unauthenticated';
  readonly remoteEnabled: boolean;
  readonly machineId: string;
  readonly machineLabel: string;
}

export interface AuthenticatedRemoteStatus {
  readonly authenticated: true;
  readonly authMode: 'local_loopback' | 'paired_device';
  readonly remoteEnabled: boolean;
  readonly keepAwakeEnabled: boolean;
  readonly keepAwakeActive: boolean;
  readonly keepAwakeSupported: boolean;
  readonly machineId: string;
  readonly machineLabel: string;
  readonly currentDeviceId: string | null;
  readonly listenHost: string;
  readonly listenPort: number;
  readonly addresses: readonly RemoteAccessAddress[];
  readonly pairedDevicesCount: number;
}

export type RemoteStatusData = UnauthenticatedRemoteStatus | AuthenticatedRemoteStatus;

export interface CreatedPairingResult {
  readonly pairingId: string;
  readonly pairingToken: string;
  readonly pairingCode: string;
  readonly expiresAt: string;
  readonly ttlSeconds: number;
  readonly remoteEnabled: true;
}

export type ClaimPairingResult =
  | {
      readonly ok: true;
      readonly device: RemoteDeviceRecord;
      readonly sessionToken: string;
      readonly machineId: string;
      readonly machineLabel: string;
    }
  | {
      readonly ok: false;
      readonly statusCode: 401 | 403 | 429;
      readonly error: 'remote_access_disabled' | 'pairing_rate_limited' | 'pairing_invalid';
      readonly message: string;
    };

export interface KeepAwakeChildProcess {
  readonly pid?: number | undefined;
  readonly killed?: boolean | undefined;
  readonly exitCode?: number | null | undefined;
  kill(signal?: NodeJS.Signals | number): boolean;
  unref?(): unknown;
  once(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void
  ): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
}

export type KeepAwakeSpawner = (
  command: string,
  args: readonly string[],
  options: { readonly stdio: 'ignore'; readonly shell: false }
) => KeepAwakeChildProcess;

export interface KeepAwakeControllerOptions {
  readonly platform?: NodeJS.Platform;
  readonly spawner?: KeepAwakeSpawner;
}

const defaultKeepAwakeSpawner: KeepAwakeSpawner = (command, args, options) =>
  spawn(command, args, options);

export class KeepAwakeController {
  readonly #supported: boolean;
  readonly #spawner: KeepAwakeSpawner;
  #child: KeepAwakeChildProcess | null = null;
  #closed = false;

  constructor(options: KeepAwakeControllerOptions = {}) {
    this.#supported =
      options.platform !== undefined
        ? options.platform === 'darwin'
        : process.platform === 'darwin' || options.spawner !== undefined;
    this.#spawner = options.spawner ?? defaultKeepAwakeSpawner;
  }

  isSupported(): boolean {
    return this.#supported;
  }

  isActive(): boolean {
    return this.#child !== null;
  }

  setEnabled(enabled: boolean): boolean {
    if (!enabled) {
      this.stop();
      return false;
    }
    if (this.#child !== null) return true;
    if (!this.#supported || this.#closed) return false;
    try {
      const child = this.#spawner('/usr/bin/caffeinate', ['-i'], {
        stdio: 'ignore',
        shell: false
      });
      this.#child = child;
      const clear = (): void => {
        if (this.#child === child) {
          this.#child = null;
        }
      };
      child.once('exit', clear);
      child.once('error', clear);
      child.unref?.();
      return this.#child === child;
    } catch {
      this.#child = null;
      return false;
    }
  }

  stop(): void {
    const child = this.#child;
    if (child === null) return;
    this.#child = null;
    try {
      child.kill('SIGTERM');
    } catch {
      // Child already exited.
    }
  }

  close(): void {
    this.#closed = true;
    this.stop();
  }
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function normalizePairingCode(raw: string): string {
  return raw.replace(/[\s-]+/g, '');
}

export function normalizeWildcardToLoopback(address: string): string {
  const trimmed = address.trim();
  const stripped =
    trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  if (stripped === '0.0.0.0') return '127.0.0.1';
  if (stripped === '::' || stripped === '0:0:0:0:0:0:0:0') return '::1';
  return stripped;
}

export function sanitizeLabel(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_LABEL_LENGTH);
}

export function summarizeUserAgent(raw: string | undefined): string {
  if (typeof raw !== 'string' || raw.trim() === '') return '移动设备';
  const ua = raw.slice(0, 512);
  let platform = '';
  if (/Android/i.test(ua)) platform = 'Android';
  else if (/iPhone/i.test(ua)) platform = 'iPhone';
  else if (/iPad/i.test(ua)) platform = 'iPad';
  else if (/Macintosh|Mac OS X/i.test(ua)) platform = 'macOS';
  else if (/Windows/i.test(ua)) platform = 'Windows';
  else if (/CrOS/i.test(ua)) platform = 'ChromeOS';
  else if (/Linux/i.test(ua)) platform = 'Linux';

  let browser = '';
  if (/Edg(?:A|iOS)?\//i.test(ua)) browser = 'Edge';
  else if (/OPR\/|Opera/i.test(ua)) browser = 'Opera';
  else if (/SamsungBrowser\//i.test(ua)) browser = 'Samsung Internet';
  else if (/Firefox\/|FxiOS\//i.test(ua)) browser = 'Firefox';
  else if (/CriOS\/|Chrome\//i.test(ua)) browser = 'Chrome';
  else if (/Safari\//i.test(ua)) browser = 'Safari';

  const combined = `${platform} ${browser}`.trim();
  return combined === '' ? '移动设备' : combined.slice(0, MAX_LABEL_LENGTH);
}

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return undefined;
  const first = raw.split(',', 1)[0]!.trim();
  return first === '' ? undefined : first;
}

export function hasForwardedProxyHeaders(headers: IncomingHttpHeaders): boolean {
  for (const name of FORWARDED_PROXY_HEADERS) {
    const value = headers[name];
    if (typeof value === 'string' && value.trim() !== '') return true;
    if (Array.isArray(value) && value.some((entry) => entry.trim() !== '')) return true;
  }
  return false;
}

export function isHttpsRequest(request: FastifyRequest): boolean {
  if (request.protocol === 'https') return true;
  const rawProto = request.headers['x-forwarded-proto'];
  const proto = (Array.isArray(rawProto) ? rawProto[0] : rawProto) ?? '';
  return proto.split(',')[0]!.trim().toLowerCase() === 'https';
}

export function buildSessionCookie(
  token: string,
  maxAgeSeconds: number,
  secure: boolean
): string {
  return `${DEVICE_SESSION_COOKIE_NAME}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAgeSeconds}${
    secure ? '; Secure' : ''
  }`;
}

function extractCookieValue(
  header: string | string[] | undefined,
  name: string
): string | undefined {
  const entries = Array.isArray(header) ? header : typeof header === 'string' ? [header] : [];
  for (const entry of entries) {
    for (const part of entry.split(';')) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      if (part.slice(0, eq).trim() !== name) continue;
      const value = part.slice(eq + 1).trim();
      if (value !== '' && value.length <= MAX_SESSION_COOKIE_LENGTH) {
        return value;
      }
      return undefined;
    }
  }
  return undefined;
}

function isOptionalOriginLoopback(origin: string | undefined): boolean {
  if (origin === undefined) return true;
  try {
    return isLoopbackHost(new URL(origin).hostname);
  } catch {
    return false;
  }
}

export function isSameOriginForRemote(request: FastifyRequest): boolean {
  const rawOrigin = request.headers.origin;
  if (typeof rawOrigin !== 'string' || rawOrigin.trim() === '') return false;
  let originUrl: URL;
  try {
    originUrl = new URL(rawOrigin);
  } catch {
    return false;
  }
  if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') {
    return false;
  }
  if (isLoopbackHost(originUrl.hostname)) {
    return true;
  }
  const forwardedHost = firstHeaderValue(request.headers['x-forwarded-host']);
  const rawHost =
    forwardedHost ?? (typeof request.headers.host === 'string' ? request.headers.host.trim() : '');
  if (rawHost === '' || /[\s/@\\]/.test(rawHost)) return false;
  try {
    const effectiveUrl = new URL(`${originUrl.protocol}//${rawHost}`);
    return originUrl.host.toLowerCase() === effectiveUrl.host.toLowerCase();
  } catch {
    return false;
  }
}

function extractRawPathname(rawUrl: string): string {
  const queryIndex = rawUrl.indexOf('?');
  return queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl;
}

function matchesPrefixPath(rawUrl: string, prefix: string): boolean {
  const rawPath = extractRawPathname(rawUrl);
  let normalized = rawPath;
  try {
    normalized = new URL(rawUrl, 'http://127.0.0.1').pathname;
  } catch {
    return true;
  }
  const check = (candidate: string): boolean => {
    const collapsed = candidate.toLowerCase().replace(/^\/+/, '/');
    return collapsed === prefix || collapsed.startsWith(`${prefix}/`);
  };
  if (check(rawPath) || check(normalized)) return true;
  try {
    return check(decodeURIComponent(normalized));
  } catch {
    return true;
  }
}

export function isAllowedRemoteCliRoute(method: string, rawUrl: string): boolean {
  const rawPath = extractRawPathname(rawUrl);
  return REMOTE_ALLOWED_CLI_ROUTES.has(`${method.toUpperCase()} ${rawPath}`);
}

export function detectAccessAddresses(
  listenPort: number,
  interfacesProvider: () => NodeJS.Dict<os.NetworkInterfaceInfo[]> = () => os.networkInterfaces()
): readonly RemoteAccessAddress[] {
  const interfaces = interfacesProvider();
  const seen = new Set<string>();
  const collected: Array<Omit<RemoteAccessAddress, 'recommended'>> = [];

  for (const [ifaceName, entries] of Object.entries(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      const family = String(entry.family);
      if (family !== 'IPv4' && family !== '4') continue;
      const address = entry.address.trim();
      if (seen.has(address)) continue;
      const octets = address.split('.');
      if (octets.length !== 4 || !octets.every((part) => /^\d{1,3}$/.test(part))) continue;
      const a = Number(octets[0]);
      const b = Number(octets[1]);
      const c = Number(octets[2]);
      const d = Number(octets[3]);
      if (a > 255 || b > 255 || c > 255 || d > 255) continue;

      let kind: RemoteAccessAddress['kind'] | undefined;
      if (a === 100 && b >= 64 && b <= 127) {
        kind = 'tailscale';
      } else if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
        kind = 'lan';
      } else if (address === '127.0.0.1') {
        kind = 'loopback';
      }
      if (kind === undefined) continue;

      seen.add(address);
      collected.push({
        kind,
        interface: ifaceName,
        address,
        url: `http://${address}:${listenPort}`
      });
    }
  }

  const order: Readonly<Record<RemoteAccessAddress['kind'], number>> = {
    tailscale: 0,
    lan: 1,
    loopback: 2
  };
  collected.sort(
    (left, right) =>
      order[left.kind] - order[right.kind] ||
      left.interface.localeCompare(right.interface) ||
      left.address.localeCompare(right.address)
  );

  const hasTailscale = collected.some((item) => item.kind === 'tailscale');
  let recommendedAssigned = false;
  return collected.map((item) => {
    const shouldRecommend =
      !recommendedAssigned &&
      (hasTailscale ? item.kind === 'tailscale' : item.kind === 'lan');
    if (shouldRecommend) recommendedAssigned = true;
    return { ...item, recommended: shouldRecommend };
  });
}

const requestContextMap = new WeakMap<FastifyRequest, RequestAccessContext>();
const requestManagerMap = new WeakMap<FastifyRequest, RemoteAccessManager>();
const federatedAuthorizedRequests = new WeakSet<FastifyRequest>();
const federatedForwardedRequests = new WeakSet<FastifyRequest>();

export function isFederatedInternalForwardRequest(request: FastifyRequest): boolean {
  return federatedForwardedRequests.has(request);
}

function timingSafeStringEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

export function getRequestAccessContext(
  request: FastifyRequest
): RequestAccessContext | undefined {
  return requestContextMap.get(request);
}

export function isRequestDeviceAuthorized(request: FastifyRequest): boolean {
  if (federatedAuthorizedRequests.has(request)) return true;
  const ctx = requestContextMap.get(request);
  if (ctx?.authMode !== 'paired_device' || ctx.deviceId === null) return false;
  const manager = requestManagerMap.get(request);
  return manager !== undefined && manager.isDeviceAuthorized(ctx.deviceId);
}

export function trackRemoteDeviceStream(
  request: FastifyRequest,
  close: () => void
): () => void {
  if (federatedAuthorizedRequests.has(request)) {
    return () => undefined;
  }
  const ctx = requestContextMap.get(request);
  const manager = requestManagerMap.get(request);
  if (ctx?.authMode === 'paired_device' && ctx.deviceId !== null && manager !== undefined) {
    return manager.registerDeviceStream(ctx.deviceId, close);
  }
  return () => undefined;
}

export function remoteOrLocalBoundaryError(
  request: FastifyRequest,
  options: { readonly requireHostHeader?: boolean } = {}
): RequestBoundaryFailure | null {
  const rawHost = request.headers.host;
  const hasHost = typeof rawHost === 'string' && rawHost.trim() !== '';
  if (options.requireHostHeader === true && !hasHost) {
    return {
      statusCode: 403,
      code: 'forbidden_host',
      message: 'Requests require a valid Host header.'
    };
  }

  const ctx = requestContextMap.get(request);
  if (ctx?.authMode === 'local_loopback') {
    return null;
  }
  if (ctx?.authMode === 'paired_device') {
    if (request.headers.origin !== undefined && !isSameOriginForRemote(request)) {
      return {
        statusCode: 403,
        code: 'forbidden_origin',
        message: 'Cross-site requests are rejected.'
      };
    }
    return null;
  }
  if (ctx?.remoteEnabled === true) {
    if (request.headers.origin !== undefined && !isSameOriginForRemote(request)) {
      return {
        statusCode: 403,
        code: 'forbidden_origin',
        message: 'Cross-site requests are rejected.'
      };
    }
    return {
      statusCode: 401,
      code: REMOTE_AUTH_REQUIRED_ERROR.error,
      message: REMOTE_AUTH_REQUIRED_ERROR.message
    };
  }
  if (hasForwardedProxyHeaders(request.headers)) {
    return {
      statusCode: 403,
      code: REMOTE_ACCESS_DISABLED_ERROR.error,
      message: REMOTE_ACCESS_DISABLED_ERROR.message
    };
  }

  const boundary = localRequestBoundaryError({
    hostname: request.hostname,
    origin: request.headers.origin,
    remoteAddress: request.raw.socket.remoteAddress
  });
  if (boundary !== null) {
    return { statusCode: 403, code: boundary.code, message: boundary.message };
  }
  if (!isLoopbackPeer(request.ip)) {
    return {
      statusCode: 403,
      code: 'forbidden_peer',
      message: 'Requests are limited to a loopback client address.'
    };
  }
  return null;
}

export interface RemoteAccessManagerOptions {
  readonly db: Database.Database;
  readonly forceRemoteEnabled?: boolean;
  readonly listenHost?: string;
  readonly listenPort?: number;
  readonly keepAwakeSpawner?: KeepAwakeSpawner;
  readonly platform?: NodeJS.Platform;
  readonly defaultMachineLabel?: string;
  readonly now?: () => Date;
  readonly networkInterfaces?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  readonly federatedInternalSecret?: string;
}

export class RemoteAccessManager {
  readonly #store: RemoteAccessStore;
  readonly #keepAwake: KeepAwakeController;
  readonly #now: () => Date;
  readonly #networkInterfaces: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  readonly #federatedInternalSecret: string;
  readonly #deviceStreams = new Map<string, Set<() => void>>();
  readonly #lastSeenUpdatedMs = new Map<string, number>();
  readonly #clientFailures = new Map<string, number[]>();
  #globalFailures: number[] = [];
  #settings: RemoteSettingsRecord;
  #listenHost: string;
  #listenPort: number;
  #closed = false;

  constructor(options: RemoteAccessManagerOptions) {
    this.#store = new RemoteAccessStore(options.db);
    this.#keepAwake = new KeepAwakeController({
      ...(options.platform === undefined ? {} : { platform: options.platform }),
      ...(options.keepAwakeSpawner === undefined ? {} : { spawner: options.keepAwakeSpawner })
    });
    this.#now = options.now ?? (() => new Date());
    this.#networkInterfaces = options.networkInterfaces ?? (() => os.networkInterfaces());
    this.#federatedInternalSecret =
      options.federatedInternalSecret ?? randomBytes(32).toString('base64url');
    this.#listenHost = options.listenHost ?? DEFAULT_HOST;
    this.#listenPort = options.listenPort ?? DEFAULT_PORT;

    const rawHostname = options.defaultMachineLabel ?? os.hostname();
    const defaultLabel = sanitizeLabel(rawHostname) || 'SIDERA Mac';
    this.#settings = this.#store.ensureSettings({
      defaultMachineLabel: defaultLabel,
      forceRemoteEnabled: options.forceRemoteEnabled === true,
      nowIso: this.#now().toISOString()
    });
    if (this.#settings.keepAwakeEnabled) {
      this.#keepAwake.setEnabled(true);
    }
  }

  isRemoteEnabled(): boolean {
    return this.#settings.remoteEnabled;
  }

  getSettings(): RemoteSettingsRecord {
    return this.#settings;
  }

  setListenEndpoint(host: string, port: number): void {
    this.#listenHost = host;
    this.#listenPort = port;
  }

  classifyRequest(request: FastifyRequest): RequestAccessContext {
    const cached = requestContextMap.get(request);
    if (cached !== undefined) return cached;

    const rawFedSecret = firstHeaderValue(request.headers['x-sidera-federated-internal']);
    const rawFedAuthMode = firstHeaderValue(request.headers['x-sidera-federated-auth-mode']);
    delete request.headers['x-sidera-federated-internal'];
    delete request.headers['x-sidera-federated-auth-mode'];

    const isProxied = hasForwardedProxyHeaders(request.headers);
    const remoteEnabled = this.#settings.remoteEnabled;
    const rawHost = request.headers.host;
    const hasHost = typeof rawHost === 'string' && rawHost.trim() !== '';

    const hasValidFederatedSecret =
      rawFedSecret !== undefined &&
      timingSafeStringEqual(rawFedSecret, this.#federatedInternalSecret);
    const isTrustedFederatedPairedDevice =
      !this.#closed &&
      !isProxied &&
      hasHost &&
      hasValidFederatedSecret &&
      rawFedAuthMode === 'paired_device' &&
      isLoopbackPeer(request.raw.socket.remoteAddress) &&
      isLoopbackPeer(request.ip) &&
      isLoopbackHost(request.hostname);
    if (hasValidFederatedSecret) {
      federatedForwardedRequests.add(request);
    }

    let ctx: RequestAccessContext;
    if (isTrustedFederatedPairedDevice) {
      federatedAuthorizedRequests.add(request);
      ctx = {
        authMode: 'paired_device',
        isProxied: false,
        remoteEnabled: true,
        deviceId: FEDERATED_INTERNAL_PAIR_DEVICE_ID,
        deviceLabel: 'Federated Remote Device'
      };
    } else if (
      !isProxied &&
      hasHost &&
      isLoopbackPeer(request.raw.socket.remoteAddress) &&
      isLoopbackPeer(request.ip) &&
      isLoopbackHost(request.hostname) &&
      isOptionalOriginLoopback(request.headers.origin)
    ) {
      ctx = {
        authMode: 'local_loopback',
        isProxied: false,
        remoteEnabled,
        deviceId: null,
        deviceLabel: null
      };
    } else if (remoteEnabled && !this.#closed) {
      const token = extractCookieValue(request.headers.cookie, DEVICE_SESSION_COOKIE_NAME);
      if (token !== undefined) {
        const now = this.#now();
        const nowIso = now.toISOString();
        const device = this.#store.findActiveDeviceByTokenHash(sha256Hex(token), nowIso);
        if (device !== null) {
          this.#touchLastSeenThrottled(device, now.getTime(), nowIso);
          ctx = {
            authMode: 'paired_device',
            isProxied,
            remoteEnabled: true,
            deviceId: device.deviceId,
            deviceLabel: device.label
          };
        } else {
          ctx = {
            authMode: 'unauthenticated',
            isProxied,
            remoteEnabled: true,
            deviceId: null,
            deviceLabel: null
          };
        }
      } else {
        ctx = {
          authMode: 'unauthenticated',
          isProxied,
          remoteEnabled: true,
          deviceId: null,
          deviceLabel: null
        };
      }
    } else {
      ctx = {
        authMode: 'unauthenticated',
        isProxied,
        remoteEnabled,
        deviceId: null,
        deviceLabel: null
      };
    }

    requestContextMap.set(request, ctx);
    requestManagerMap.set(request, this);
    return ctx;
  }

  #touchLastSeenThrottled(device: RemoteDeviceRecord, nowMs: number, nowIso: string): void {
    const previousMs = this.#lastSeenUpdatedMs.get(device.deviceId) ?? Date.parse(device.lastSeenAt);
    if (Number.isFinite(previousMs) && nowMs - previousMs < LAST_SEEN_THROTTLE_MS) {
      return;
    }
    this.#lastSeenUpdatedMs.set(device.deviceId, nowMs);
    this.#store.touchDeviceLastSeen(device.deviceId, nowIso);
  }

  getStatusData(ctx: RequestAccessContext): RemoteStatusData {
    const settings = this.#settings;
    if (ctx.authMode === 'unauthenticated') {
      return {
        authenticated: false,
        authMode: 'unauthenticated',
        remoteEnabled: settings.remoteEnabled,
        machineId: settings.machineId,
        machineLabel: settings.machineLabel
      };
    }
    const nowIso = this.#now().toISOString();
    return {
      authenticated: true,
      authMode: ctx.authMode,
      remoteEnabled: settings.remoteEnabled,
      keepAwakeEnabled: settings.keepAwakeEnabled,
      keepAwakeActive: this.#keepAwake.isActive(),
      keepAwakeSupported: this.#keepAwake.isSupported(),
      machineId: settings.machineId,
      machineLabel: settings.machineLabel,
      currentDeviceId: ctx.authMode === 'paired_device' ? ctx.deviceId : null,
      listenHost: this.#listenHost,
      listenPort: this.#listenPort,
      addresses:
        ctx.authMode === 'local_loopback'
          ? detectAccessAddresses(this.#listenPort, this.#networkInterfaces)
          : [],
      pairedDevicesCount: this.#store.countActiveDevices(nowIso)
    };
  }

  updateSettings(patch: {
    readonly remoteEnabled?: boolean;
    readonly keepAwakeEnabled?: boolean;
    readonly machineLabel?: string;
  }): RemoteSettingsRecord {
    const updated = this.#store.updateSettings(patch, this.#now().toISOString());
    this.#settings = updated;
    if (patch.remoteEnabled === false) {
      this.disconnectAllDeviceStreams();
    }
    if (patch.keepAwakeEnabled !== undefined) {
      this.#keepAwake.setEnabled(updated.keepAwakeEnabled);
    }
    return updated;
  }

  createPairing(input: {
    readonly label?: string;
    readonly ttlSeconds?: number;
  }): CreatedPairingResult {
    const ttlSeconds = input.ttlSeconds ?? DEFAULT_PAIRING_TTL_SECONDS;
    const now = this.#now();
    const createdAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();
    const pruneExpiredBefore = new Date(now.getTime() - PAIRING_PRUNE_AGE_MS).toISOString();

    const pairingId = `pair_${randomBytes(12).toString('hex')}`;
    const pairingToken = randomBytes(32).toString('base64url');
    const pairingCode = randomInt(0, 1_000_000).toString().padStart(6, '0');
    const sanitizedLabel = input.label !== undefined ? sanitizeLabel(input.label) : '';
    const label = sanitizedLabel === '' ? null : sanitizedLabel;

    const result = this.#store.createPairing({
      pairingId,
      tokenHash: sha256Hex(pairingToken),
      codeHash: sha256Hex(normalizePairingCode(pairingCode)),
      label,
      expiresAt,
      createdAt,
      enableRemoteIfDisabled: true,
      pruneExpiredBefore
    });
    this.#settings = result.settings;

    return {
      pairingId: result.pairing.pairingId,
      pairingToken,
      pairingCode,
      expiresAt: result.pairing.expiresAt,
      ttlSeconds,
      remoteEnabled: true
    };
  }

  #clientRateKey(request: FastifyRequest): string {
    const peer = normalizePeerAddress(request.raw.socket.remoteAddress);
    const forwarded = firstHeaderValue(request.headers['x-forwarded-for'])?.toLowerCase() ?? '';
    return `${peer}|${forwarded}`;
  }

  #pruneFailures(nowMs: number): void {
    const cutoff = nowMs - PAIRING_RATE_WINDOW_MS;
    this.#globalFailures = this.#globalFailures.filter((ts) => ts > cutoff);
    for (const [key, timestamps] of this.#clientFailures) {
      const kept = timestamps.filter((ts) => ts > cutoff);
      if (kept.length === 0) {
        this.#clientFailures.delete(key);
      } else {
        this.#clientFailures.set(key, kept);
      }
    }
  }

  #recordFailure(clientKey: string, nowMs: number): void {
    this.#globalFailures.push(nowMs);
    const list = this.#clientFailures.get(clientKey);
    if (list === undefined) {
      this.#clientFailures.set(clientKey, [nowMs]);
    } else {
      list.push(nowMs);
    }
  }

  isPairingRateLimited(request: FastifyRequest): boolean {
    const nowMs = this.#now().getTime();
    this.#pruneFailures(nowMs);
    if (this.#globalFailures.length >= PAIRING_RATE_LIMIT_GLOBAL) return true;
    const key = this.#clientRateKey(request);
    return (this.#clientFailures.get(key)?.length ?? 0) >= PAIRING_RATE_LIMIT_PER_CLIENT;
  }

  claimPairing(
    request: FastifyRequest,
    input: {
      readonly token?: string;
      readonly code?: string;
      readonly deviceLabel?: string;
    }
  ): ClaimPairingResult {
    if (!this.#settings.remoteEnabled) {
      return {
        ok: false,
        statusCode: 403,
        error: REMOTE_ACCESS_DISABLED_ERROR.error,
        message: REMOTE_ACCESS_DISABLED_ERROR.message
      };
    }

    const now = this.#now();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    this.#pruneFailures(nowMs);

    const clientKey = this.#clientRateKey(request);
    if (
      this.#globalFailures.length >= PAIRING_RATE_LIMIT_GLOBAL ||
      (this.#clientFailures.get(clientKey)?.length ?? 0) >= PAIRING_RATE_LIMIT_PER_CLIENT
    ) {
      return {
        ok: false,
        statusCode: 429,
        error: 'pairing_rate_limited',
        message: '配对尝试过于频繁，请稍后再试。'
      };
    }

    const mode: 'token' | 'code' = input.token !== undefined ? 'token' : 'code';
    const expectedHash =
      mode === 'token'
        ? sha256Hex(input.token!.trim())
        : sha256Hex(normalizePairingCode(input.code!));

    const sessionToken = randomBytes(32).toString('base64url');
    const deviceId = `dev_${randomBytes(12).toString('hex')}`;
    const expiresAt = new Date(nowMs + DEVICE_SESSION_TTL_SECONDS * 1000).toISOString();
    const userAgentSummary = summarizeUserAgent(
      typeof request.headers['user-agent'] === 'string'
        ? request.headers['user-agent']
        : undefined
    );
    const cleanedLabel = input.deviceLabel !== undefined ? sanitizeLabel(input.deviceLabel) : '';
    const explicitDeviceLabel = cleanedLabel === '' ? null : cleanedLabel;

    const device = this.#store.claimPairing({
      mode,
      expectedHash,
      nowIso,
      deviceId,
      explicitDeviceLabel,
      userAgentSummary,
      sessionTokenHash: sha256Hex(sessionToken),
      expiresAt
    });

    if (device === null) {
      this.#recordFailure(clientKey, nowMs);
      if (mode === 'code') {
        this.#store.recordFailedCodeAttemptOnActivePairings(nowIso, PAIRING_MAX_CODE_FAILURES);
      }
      return {
        ok: false,
        statusCode: 401,
        error: 'pairing_invalid',
        message: '配对码无效、已使用或已过期，请在宿主机重新生成。'
      };
    }

    this.#lastSeenUpdatedMs.set(device.deviceId, nowMs);
    return {
      ok: true,
      device,
      sessionToken,
      machineId: this.#settings.machineId,
      machineLabel: this.#settings.machineLabel
    };
  }

  listDevices(): readonly RemoteDeviceRecord[] {
    return this.#store.listActiveDevices(this.#now().toISOString());
  }

  revokeDevice(deviceId: string): boolean {
    const found = this.#store.revokeDevice(deviceId, this.#now().toISOString());
    this.#lastSeenUpdatedMs.delete(deviceId);
    this.disconnectDeviceStreams(deviceId);
    return found;
  }

  isDeviceAuthorized(deviceId: string): boolean {
    if (this.#closed || !this.#settings.remoteEnabled) return false;
    const device = this.#store.getDevice(deviceId);
    if (device === null || device.revokedAt !== null) return false;
    return device.expiresAt > this.#now().toISOString();
  }

  registerDeviceStream(deviceId: string, close: () => void): () => void {
    if (!this.isDeviceAuthorized(deviceId)) {
      try {
        close();
      } catch {
        // Ignore closer errors.
      }
      return () => undefined;
    }
    let set = this.#deviceStreams.get(deviceId);
    if (set === undefined) {
      set = new Set();
      this.#deviceStreams.set(deviceId, set);
    }
    set.add(close);
    return () => {
      const current = this.#deviceStreams.get(deviceId);
      if (current === undefined) return;
      current.delete(close);
      if (current.size === 0) {
        this.#deviceStreams.delete(deviceId);
      }
    };
  }

  disconnectDeviceStreams(deviceId: string): void {
    const set = this.#deviceStreams.get(deviceId);
    if (set === undefined) return;
    this.#deviceStreams.delete(deviceId);
    for (const close of [...set]) {
      try {
        close();
      } catch {
        // Ignore closer errors during revocation.
      }
    }
  }

  disconnectAllDeviceStreams(): void {
    const all = [...this.#deviceStreams.values()].flatMap((set) => [...set]);
    this.#deviceStreams.clear();
    for (const close of all) {
      try {
        close();
      } catch {
        // Ignore closer errors during shutdown/disable.
      }
    }
  }

  close(): void {
    this.#closed = true;
    this.disconnectAllDeviceStreams();
    this.#keepAwake.close();
  }
}

function enforceJsonContentType(
  request: FastifyRequest,
  reply: FastifyReply,
  method: string
): FastifyReply | undefined {
  if (method === 'DELETE') return undefined;
  const contentType = String(request.headers['content-type'] ?? '')
    .toLowerCase()
    .split(';', 1)[0]!
    .trim();
  const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
  const octetUpload =
    contentType === 'application/octet-stream' &&
    ((method === 'POST' &&
      (CHAT_ATTACHMENT_PATH.test(pathname) ||
        FEDERATED_CHAT_ATTACHMENT_PATH.test(pathname) ||
        pathname === '/api/federation/transfers')) ||
      (method === 'PUT' && pathname === '/api/federation/p2p-receive'));
  const streamUpload =
    contentType === 'application/x-sidera-stream' &&
    ((method === 'POST' &&
      (WORKSPACE_UPLOAD_PATH.test(pathname) ||
        FEDERATED_WORKSPACE_UPLOAD_PATH.test(pathname) ||
        pathname === '/api/peer-transfer/upload-to-machine')) ||
      (method === 'PUT' &&
        (pathname === '/api/peer-transfer/p2p-stream' ||
          pathname === '/api/peer-transfer/p2p-workspace-upload' ||
          pathname === '/api/peer-transfer/relay-stream' ||
          FEDERATED_RELAY_STREAM_PATH.test(pathname) ||
          FEDERATED_P2P_WORKSPACE_UPLOAD_PATH.test(pathname))));
  if (!octetUpload && !streamUpload && !contentType.includes('application/json')) {
    return reply.code(415).send({
      error: 'json_required',
      message: 'Writes must use application/json.'
    });
  }
  return undefined;
}

function normalizedPathname(rawUrl: string): string {
  try {
    return new URL(rawUrl, 'http://127.0.0.1').pathname.replace(/\/+/g, '/');
  } catch {
    return extractRawPathname(rawUrl).replace(/\/+/g, '/');
  }
}

export function registerRequestAccessGuard(
  app: FastifyInstance,
  manager: RemoteAccessManager
): void {
  app.addHook('onRequest', async (request, reply) => {
    const ctx = manager.classifyRequest(request);
    const method = request.method.toUpperCase();
    const isMutating = MUTATING_METHODS.has(method);
    const rawPath = extractRawPathname(request.url);
    const normPath = normalizedPathname(request.url);
    const apiRequest = matchesPrefixPath(request.url, '/api');
    const cliRequest = apiRequest && matchesPrefixPath(request.url, '/api/cli');

    // Self-authenticated federation endpoints:
    // 1. Enrollment claim uses one-time enrollmentToken in body.
    // 2. Tunnel endpoint uses Bearer machineToken on HTTP Upgrade.
    // 3. P2P ping/receive use Hub-signed short-lived X-Sidera-P2P-Ticket.
    if (method === 'POST' && normPath === '/api/federation/enrollments/claim') {
      if (request.headers.origin !== undefined && !isSameOriginForRemote(request)) {
        return reply
          .code(403)
          .send({ error: 'forbidden_origin', message: 'Cross-site requests are rejected.' });
      }
      return enforceJsonContentType(request, reply, method);
    }
    if (method === 'GET' && normPath === '/api/federation/tunnel') {
      return;
    }
    if (method === 'GET' && normPath === '/api/federation/p2p-ping') {
      return;
    }
    if (method === 'PUT' && normPath === '/api/federation/p2p-receive') {
      return;
    }
    if (
      method === 'PUT' &&
      (normPath === '/api/peer-transfer/p2p-stream' ||
        normPath === '/api/peer-transfer/p2p-workspace-upload')
    ) {
      if (request.headers.origin !== undefined && !isSameOriginForRemote(request)) {
        return reply
          .code(403)
          .send({ error: 'forbidden_origin', message: 'Cross-site requests are rejected.' });
      }
      return;
    }

    if (ctx.authMode === 'local_loopback') {
      if (isMutating) {
        return enforceJsonContentType(request, reply, method);
      }
      return;
    }

    if (!ctx.remoteEnabled) {
      if ((method === 'GET' || method === 'HEAD') && rawPath === '/api/health') {
        return;
      }
      if (method === 'GET' && rawPath === '/api/remote/status') {
        return;
      }
      if (method === 'POST' && rawPath === '/api/remote/pairings/claim') {
        if (request.headers.origin !== undefined && !isSameOriginForRemote(request)) {
          return reply
            .code(403)
            .send({ error: 'forbidden_origin', message: 'Cross-site requests are rejected.' });
        }
        return reply.code(403).send(REMOTE_ACCESS_DISABLED_ERROR);
      }
      if (ctx.isProxied) {
        if (apiRequest || isMutating) {
          if (cliRequest && !isAllowedRemoteCliRoute(method, request.url)) {
            return reply.code(403).send({
              ok: false,
              error: {
                code: 'cli_endpoint_local_only',
                message: CLI_ENDPOINT_LOCAL_ONLY_MESSAGE
              }
            });
          }
          return reply.code(403).send(REMOTE_ACCESS_DISABLED_ERROR);
        }
        return;
      }
      if (isMutating) {
        const boundary = localRequestBoundaryError({
          hostname: request.hostname,
          origin: request.headers.origin,
          remoteAddress: request.raw.socket.remoteAddress
        });
        if (boundary !== null) {
          return reply.code(403).send({ error: boundary.code, message: boundary.message });
        }
        if (!isLoopbackPeer(request.ip)) {
          return reply.code(403).send({
            error: 'forbidden_peer',
            message: 'Requests are limited to a loopback socket peer.'
          });
        }
        return enforceJsonContentType(request, reply, method);
      }
      if (apiRequest && (!isLoopbackPeer(request.raw.socket.remoteAddress) || !isLoopbackPeer(request.ip))) {
        return reply.code(403).send({
          error: 'forbidden_peer',
          message: 'Requests are limited to a loopback socket peer.'
        });
      }
      return;
    }

    // remoteEnabled === true
    if (isMutating && request.headers.origin !== undefined && !isSameOriginForRemote(request)) {
      return reply
        .code(403)
        .send({ error: 'forbidden_origin', message: 'Cross-site requests are rejected.' });
    }

    if (ctx.authMode === 'paired_device') {
      if (cliRequest && !isAllowedRemoteCliRoute(method, request.url)) {
        return reply.code(403).send({
          ok: false,
          error: {
            code: 'cli_endpoint_local_only',
            message: CLI_ENDPOINT_LOCAL_ONLY_MESSAGE
          }
        });
      }
      if (isMutating) {
        return enforceJsonContentType(request, reply, method);
      }
      return;
    }

    // unauthenticated with remoteEnabled === true
    if (!apiRequest && (method === 'GET' || method === 'HEAD')) {
      return;
    }
    if ((method === 'GET' || method === 'HEAD') && rawPath === '/api/health') {
      return;
    }
    if (method === 'GET' && rawPath === '/api/remote/status') {
      return;
    }
    if (method === 'POST' && rawPath === '/api/remote/pairings/claim') {
      return enforceJsonContentType(request, reply, method);
    }

    return reply.code(401).send(REMOTE_AUTH_REQUIRED_ERROR);
  });
}
