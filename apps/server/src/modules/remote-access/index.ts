import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { readJsonFile, writeJsonAtomic0600 } from '../../shared/atomic-json.js';
import { isUiClientRequest, wrapUiData } from '../../shared/ui-events.js';
import {
  badRequest,
  forbidden,
  notFound,
  tooManyRequests,
  unauthorized,
  optionalRecord
} from '../../shared/http-errors.js';

export type RemoteAuthMode = 'local_loopback' | 'remote_device' | 'unauthenticated';

export interface RemoteDeviceSummary {
  readonly deviceId: string;
  readonly label: string;
  readonly userAgentSummary: string;
  readonly createdAt: string;
  readonly lastSeenAt: string;
  readonly revokedAt?: string;
}

export interface RequestAccessContext {
  readonly authMode: RemoteAuthMode;
  readonly deviceId?: string;
  readonly device?: RemoteDeviceSummary;
}

export interface RemoteAddressEntry {
  readonly host: string;
  readonly kind: 'lan' | 'tailscale';
  readonly label: string;
}

export interface RemoteStatusPayload {
  readonly authMode: RemoteAuthMode;
  readonly remoteEnabled: boolean;
  readonly machineLabel: string;
  readonly addresses: readonly RemoteAddressEntry[];
  readonly currentDevice?: RemoteDeviceSummary;
  readonly devices: readonly RemoteDeviceSummary[];
}

export interface RemoteAccessModule {
  readonly name: 'remote-access';
  classifyRequest(request: FastifyRequest): RequestAccessContext;
  getRemoteEnabled(): boolean;
  setRemoteEnabled(enabled: boolean): void;
  register(app: FastifyInstance): void;
  dispose(): void;
}

export interface KeepAwakeRunner {
  readonly supported: boolean;
  start(): boolean;
  stop(): void;
  isActive(): boolean;
}

export interface RemoteAccessModuleOptions {
  readonly dataDir: string;
  readonly networkInterfacesProvider?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  readonly getMachineId?: () => string;
  readonly getListenPort?: () => number;
  readonly getListenHost?: () => string;
  readonly keepAwakeRunner?: KeepAwakeRunner;
  readonly disableKeepAwakeSpawn?: boolean;
}

interface PersistedPairing {
  readonly pairingId: string;
  readonly tokenHash: string;
  readonly codeHash: string;
  readonly label: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  failedAttempts: number;
}

interface PersistedDevice {
  readonly deviceId: string;
  readonly label: string;
  readonly sessionTokenHash: string;
  readonly userAgentSummary: string;
  readonly createdAt: string;
  lastSeenAt: string;
  revokedAt?: string;
}

interface RemoteAccessFile {
  readonly version: 1;
  readonly settings: {
    readonly remoteEnabled: boolean;
    readonly machineLabel: string;
    readonly keepAwakeEnabled?: boolean;
  };
  readonly pairings: PersistedPairing[];
  readonly devices: PersistedDevice[];
}

declare module 'fastify' {
  interface FastifyRequest {
    accessContext?: RequestAccessContext;
  }
}

const PROXY_HEADERS = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'cf-connecting-ip',
  'true-client-ip'
] as const;

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const SESSION_COOKIE = 'sidera_remote_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_ATTEMPTS = 8;
const PAIRING_MAX_FAILED_ATTEMPTS = 5;
const LAST_SEEN_THROTTLE_MS = 60_000;

function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function sha256Hex(value: string): string {
  return sha256Buffer(value).toString('hex');
}

function hashHexEquals(hexHash: string, digest: Buffer): boolean {
  if (typeof hexHash !== 'string' || !/^[0-9a-f]{64}$/iu.test(hexHash)) return false;
  const stored = Buffer.from(hexHash, 'hex');
  if (stored.length !== digest.length) return false;
  return timingSafeEqual(stored, digest);
}

function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    const rawValue = part.slice(index + 1).trim();
    if (name.length === 0) continue;
    try {
      result[name] = decodeURIComponent(rawValue);
    } catch {
      result[name] = rawValue;
    }
  }
  return result;
}

function summarizeUserAgent(value: unknown): string {
  if (typeof value !== 'string') return '';
  const collapsed = value.replace(/\s+/g, ' ').trim();
  return collapsed.length > 160 ? `${collapsed.slice(0, 157)}...` : collapsed;
}

function isHttps(request: FastifyRequest): boolean {
  const socket = request.raw.socket as { encrypted?: boolean };
  if (socket?.encrypted === true) return true;
  return request.protocol === 'https';
}

function toDeviceSummary(device: PersistedDevice): RemoteDeviceSummary {
  return {
    deviceId: device.deviceId,
    label: device.label,
    userAgentSummary: device.userAgentSummary,
    createdAt: device.createdAt,
    lastSeenAt: device.lastSeenAt,
    ...(device.revokedAt !== undefined ? { revokedAt: device.revokedAt } : {})
  };
}

function isDeviceActive(device: PersistedDevice, now: number): boolean {
  if (device.revokedAt !== undefined) return false;
  const createdAt = Date.parse(device.createdAt);
  if (!Number.isFinite(createdAt)) return false;
  return now - createdAt < SESSION_TTL_MS;
}

function parseIpv4(host: string): readonly [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    nums.push(value);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function classifyAddress(host: string): 'lan' | 'tailscale' | null {
  const ip = parseIpv4(host);
  if (!ip) return null;
  const [first, second] = ip;
  if (first === 100 && second >= 64 && second <= 127) return 'tailscale';
  if (
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  ) {
    return 'lan';
  }
  return null;
}

function generatePairingCode(): string {
  let code = '';
  for (let index = 0; index < 6; index += 1) {
    code += CODE_ALPHABET[randomInt(0, CODE_ALPHABET.length)];
  }
  return code;
}

function createDefaultState(): {
  readonly version: 1;
  readonly settings: {
    readonly remoteEnabled: boolean;
    readonly machineLabel: string;
    readonly keepAwakeEnabled: boolean;
  };
  readonly pairings: PersistedPairing[];
  readonly devices: PersistedDevice[];
} {
  return {
    version: 1,
    settings: {
      remoteEnabled: false,
      machineLabel: os.hostname(),
      keepAwakeEnabled: false
    },
    pairings: [],
    devices: []
  };
}

function createDefaultKeepAwakeRunner(disableSpawn: boolean): KeepAwakeRunner {
  const supported =
    !disableSpawn &&
    process.platform === 'darwin' &&
    fs.existsSync('/usr/bin/caffeinate');
  let child: ReturnType<typeof spawn> | null = null;
  const isActive = (): boolean =>
    Boolean(child && child.exitCode === null && !child.killed);
  return {
    supported,
    start(): boolean {
      if (!supported) return false;
      if (isActive()) return true;
      try {
        const next = spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], {
          stdio: 'ignore'
        });
        next.unref();
        next.once('exit', () => {
          if (child === next) child = null;
        });
        next.once('error', () => {
          if (child === next) child = null;
        });
        child = next;
        return isActive();
      } catch {
        child = null;
        return false;
      }
    },
    stop(): void {
      const current = child;
      child = null;
      if (!current) return;
      try {
        current.kill();
      } catch {
        // Ignore child kill failures.
      }
    },
    isActive
  };
}

export function createRemoteAccessModule(options: RemoteAccessModuleOptions): RemoteAccessModule {
  const filePath = path.join(path.resolve(options.dataDir), 'l4', 'remote-access.json');
  const loaded = readJsonFile<Partial<RemoteAccessFile> | null>(filePath, null);
  const state: {
    version: 1;
    settings: { remoteEnabled: boolean; machineLabel: string; keepAwakeEnabled: boolean };
    pairings: PersistedPairing[];
    devices: PersistedDevice[];
  } =
    loaded && typeof loaded === 'object'
      ? {
          version: 1,
          settings: {
            remoteEnabled: loaded.settings?.remoteEnabled === true,
            machineLabel:
              typeof loaded.settings?.machineLabel === 'string' &&
              loaded.settings.machineLabel.trim().length > 0
                ? loaded.settings.machineLabel
                : os.hostname(),
            keepAwakeEnabled: loaded.settings?.keepAwakeEnabled === true
          },
          pairings: Array.isArray(loaded.pairings)
            ? loaded.pairings.map((pairing) => ({
                pairingId: String(pairing.pairingId),
                tokenHash: String(pairing.tokenHash),
                codeHash: String(pairing.codeHash),
                label: String(pairing.label ?? 'Remote device'),
                createdAt: String(pairing.createdAt ?? new Date().toISOString()),
                expiresAt: String(pairing.expiresAt ?? new Date(0).toISOString()),
                failedAttempts:
                  typeof pairing.failedAttempts === 'number' ? pairing.failedAttempts : 0
              }))
            : [],
          devices: Array.isArray(loaded.devices)
            ? loaded.devices.map((device) => ({
                deviceId: String(device.deviceId),
                label: String(device.label ?? 'Remote device'),
                sessionTokenHash: String(device.sessionTokenHash),
                userAgentSummary: String(device.userAgentSummary ?? ''),
                createdAt: String(device.createdAt ?? new Date().toISOString()),
                lastSeenAt: String(device.lastSeenAt ?? new Date().toISOString()),
                ...(typeof device.revokedAt === 'string' ? { revokedAt: device.revokedAt } : {})
              }))
            : []
        }
      : createDefaultState();

  const rateLimitByIp = new Map<string, number[]>();
  let disposed = false;
  const keepAwakeRunner: KeepAwakeRunner =
    options.keepAwakeRunner ??
    createDefaultKeepAwakeRunner(options.disableKeepAwakeSpawn === true);

  const reconcileKeepAwake = (): void => {
    if (disposed) {
      if (keepAwakeRunner.isActive()) keepAwakeRunner.stop();
      return;
    }
    const shouldRun = state.settings.keepAwakeEnabled && state.settings.remoteEnabled;
    if (shouldRun) {
      if (keepAwakeRunner.supported && !keepAwakeRunner.isActive()) {
        keepAwakeRunner.start();
      }
    } else if (keepAwakeRunner.isActive()) {
      keepAwakeRunner.stop();
    }
  };
  reconcileKeepAwake();

  const persist = (): void => {
    writeJsonAtomic0600(filePath, {
      version: 1,
      settings: state.settings,
      pairings: state.pairings,
      devices: state.devices
    });
  };

  const pruneExpiredPairings = (now: number): boolean => {
    const before = state.pairings.length;
    const kept = state.pairings.filter((pairing) => {
      const expires = Date.parse(pairing.expiresAt);
      return Number.isFinite(expires) && expires > now;
    });
    if (kept.length !== before) {
      state.pairings = kept;
      return true;
    }
    return false;
  };

  const discoverAddresses = (): readonly RemoteAddressEntry[] => {
    const provider = options.networkInterfacesProvider ?? os.networkInterfaces;
    let interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
    try {
      interfaces = provider();
    } catch {
      return [];
    }
    const seen = new Set<string>();
    const addresses: RemoteAddressEntry[] = [];
    for (const [ifaceName, infos] of Object.entries(interfaces)) {
      if (!Array.isArray(infos)) continue;
      for (const info of infos) {
        if (!info || info.internal) continue;
        const family = String(info.family);
        if (family !== 'IPv4' && family !== '4') continue;
        const kind = classifyAddress(info.address);
        if (!kind) continue;
        const dedupeKey = `${kind}:${info.address}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        addresses.push({
          host: info.address,
          kind,
          label: ifaceName
        });
      }
    }
    return addresses.sort(
      (a, b) => a.kind.localeCompare(b.kind) || a.host.localeCompare(b.host) || a.label.localeCompare(b.label)
    );
  };

  const classifyRequest = (request: FastifyRequest): RequestAccessContext => {
    const remoteAddress = request.socket?.remoteAddress ?? '';
    const hasProxyHeader = PROXY_HEADERS.some((name) => request.headers[name] !== undefined);
    if (LOOPBACK_ADDRESSES.has(remoteAddress) && !hasProxyHeader) {
      return { authMode: 'local_loopback' };
    }

    if (!state.settings.remoteEnabled) {
      return { authMode: 'unauthenticated' };
    }

    const cookieHeader = request.headers.cookie;
    const cookies = parseCookies(typeof cookieHeader === 'string' ? cookieHeader : undefined);
    const rawToken = cookies[SESSION_COOKIE];
    if (!rawToken) return { authMode: 'unauthenticated' };

    const digest = sha256Buffer(rawToken);
    const now = Date.now();
    const device = state.devices.find(
      (candidate) =>
        candidate.revokedAt === undefined &&
        isDeviceActive(candidate, now) &&
        hashHexEquals(candidate.sessionTokenHash, digest)
    );
    if (!device) return { authMode: 'unauthenticated' };

    const lastSeenMs = Date.parse(device.lastSeenAt);
    if (!Number.isFinite(lastSeenMs) || now - lastSeenMs >= LAST_SEEN_THROTTLE_MS) {
      device.lastSeenAt = new Date(now).toISOString();
      try {
        persist();
      } catch {
        // Best-effort lastSeenAt persistence.
      }
    }

    return {
      authMode: 'remote_device',
      deviceId: device.deviceId,
      device: toDeviceSummary(device)
    };
  };

  const buildStatus = (context: RequestAccessContext): RemoteStatusPayload => {
    const now = Date.now();
    return {
      authMode: context.authMode,
      remoteEnabled: state.settings.remoteEnabled,
      machineLabel: state.settings.machineLabel,
      addresses: discoverAddresses(),
      ...(context.device !== undefined ? { currentDevice: context.device } : {}),
      devices:
        context.authMode === 'local_loopback'
          ? state.devices
              .filter((device) => isDeviceActive(device, now))
              .map(toDeviceSummary)
          : []
    };
  };

  const contextOf = (request: FastifyRequest): RequestAccessContext =>
    request.accessContext ?? classifyRequest(request);
  const buildUiStatus = (context: RequestAccessContext): Record<string, unknown> => {
    const now = Date.now();
    const activeDevices = state.devices.filter((device) => isDeviceActive(device, now));
    const listenPort = options.getListenPort?.() ?? 4520;
    const listenHost = options.getListenHost?.() ?? '127.0.0.1';
    return wrapUiData({
      authenticated: context.authMode !== 'unauthenticated',
      authMode: context.authMode === 'remote_device' ? 'paired_device' : context.authMode,
      remoteEnabled: state.settings.remoteEnabled,
      machineId: options.getMachineId?.() ?? '',
      machineLabel: state.settings.machineLabel,
      keepAwakeEnabled: state.settings.keepAwakeEnabled,
      keepAwakeActive: keepAwakeRunner.isActive(),
      keepAwakeSupported: keepAwakeRunner.supported,
      currentDeviceId: context.deviceId ?? null,
      listenHost,
      listenPort,
      addresses: discoverAddresses().map((address) => ({
        kind: address.kind,
        interface: address.label,
        address: address.host,
        url: `http://${address.host}:${listenPort}`,
        recommended: address.kind === 'tailscale'
      })),
      pairedDevicesCount: activeDevices.length
    });
  };

  const requireRateLimit = (ip: string): void => {
    const now = Date.now();
    const cutoff = now - RATE_LIMIT_WINDOW_MS;
    const previous = rateLimitByIp.get(ip) ?? [];
    const recent = previous.filter((timestamp) => timestamp > cutoff);
    if (recent.length >= RATE_LIMIT_MAX_ATTEMPTS) {
      rateLimitByIp.set(ip, recent);
      throw tooManyRequests('Too many pairing attempts; try again later', 'rate_limited');
    }
    recent.push(now);
    rateLimitByIp.set(ip, recent);
  };

  return {
    name: 'remote-access',

    classifyRequest,

    getRemoteEnabled(): boolean {
      return state.settings.remoteEnabled;
    },

    setRemoteEnabled(enabled: boolean): void {
      state.settings = {
        ...state.settings,
        remoteEnabled: enabled
      };
      persist();
      reconcileKeepAwake();
    },

    register(app: FastifyInstance): void {
      app.get('/api/remote/status', async (request) => {
        const context = contextOf(request);
        return isUiClientRequest(request) ? buildUiStatus(context) : buildStatus(context);
      });

      app.patch('/api/remote/settings', async (request) => {
        const body = optionalRecord(request.body);
        if (body.remoteEnabled !== undefined && typeof body.remoteEnabled !== 'boolean') {
          throw badRequest('remoteEnabled must be a boolean');
        }
        if (body.keepAwakeEnabled !== undefined && typeof body.keepAwakeEnabled !== 'boolean') {
          throw badRequest('keepAwakeEnabled must be a boolean');
        }
        if (body.keepAwakeEnabled === true && !keepAwakeRunner.supported) {
          throw badRequest(
            'Keep awake is not supported on this host',
            'keep_awake_unsupported'
          );
        }
        if (body.machineLabel !== undefined) {
          if (typeof body.machineLabel !== 'string' || body.machineLabel.trim().length === 0) {
            throw badRequest('machineLabel must be a non-empty string');
          }
          if (body.machineLabel.length > 120) {
            throw badRequest('machineLabel must be at most 120 characters');
          }
        }
        state.settings = {
          remoteEnabled:
            typeof body.remoteEnabled === 'boolean'
              ? body.remoteEnabled
              : state.settings.remoteEnabled,
          machineLabel:
            typeof body.machineLabel === 'string'
              ? body.machineLabel.trim()
              : state.settings.machineLabel,
          keepAwakeEnabled:
            typeof body.keepAwakeEnabled === 'boolean'
              ? body.keepAwakeEnabled
              : state.settings.keepAwakeEnabled
        };
        persist();
        reconcileKeepAwake();
        const context = classifyRequest(request);
        return isUiClientRequest(request) ? buildUiStatus(context) : buildStatus(context);
      });

      app.post('/api/remote/pairings', async (request, reply) => {
        const body = optionalRecord(request.body);
        if (body.label !== undefined) {
          if (typeof body.label !== 'string') throw badRequest('label must be a string');
          if (body.label.length > 120) throw badRequest('label must be at most 120 characters');
        }
        let ttlSeconds = 300;
        if (body.ttlSeconds !== undefined) {
          if (
            typeof body.ttlSeconds !== 'number' ||
            !Number.isInteger(body.ttlSeconds) ||
            body.ttlSeconds < 60 ||
            body.ttlSeconds > 900
          ) {
            throw badRequest('ttlSeconds must be an integer between 60 and 900');
          }
          ttlSeconds = body.ttlSeconds;
        }

        const now = Date.now();
        pruneExpiredPairings(now);
        const token = randomBytes(32).toString('base64url');
        const code = generatePairingCode();
        const pairingId = `pairing-${randomUUID()}`;
        const createdAt = new Date(now).toISOString();
        const expiresAt = new Date(now + ttlSeconds * 1000).toISOString();
        const label =
          typeof body.label === 'string' && body.label.trim().length > 0
            ? body.label.trim()
            : 'Remote device';
        state.pairings.push({
          pairingId,
          tokenHash: sha256Hex(token),
          codeHash: sha256Hex(code),
          label,
          createdAt,
          expiresAt,
          failedAttempts: 0
        });
        persist();
        if (isUiClientRequest(request)) {
          reply.code(201).send(
            wrapUiData({
              pairingId,
              pairingToken: token,
              pairingCode: code,
              expiresAt,
              ttlSeconds,
              remoteEnabled: state.settings.remoteEnabled
            })
          );
          return;
        }
        reply.code(201).send({ pairingId, token, code, expiresAt });
      });

      app.post('/api/remote/pairings/claim', async (request, reply) => {
        const ip = request.socket?.remoteAddress ?? 'unknown';
        requireRateLimit(ip);
        const body = optionalRecord(request.body);

        if (!state.settings.remoteEnabled) {
          throw forbidden('Remote access is disabled', 'remote_access_disabled');
        }

        const rawToken =
          typeof body.pairingToken === 'string'
            ? body.pairingToken
            : typeof body.token === 'string'
              ? body.token
              : undefined;
        const token =
          rawToken !== undefined && rawToken.trim().length > 0 ? rawToken.trim() : undefined;
        const rawCode =
          typeof body.pairingCode === 'string'
            ? body.pairingCode
            : typeof body.code === 'string'
              ? body.code
              : undefined;
        const normalizedCode =
          rawCode !== undefined ? rawCode.replace(/[\s-]+/g, '').toUpperCase() : '';
        const code = normalizedCode.length > 0 ? normalizedCode : undefined;
        if (!token && !code) {
          throw badRequest('Provide a pairing token or 6-character code');
        }
        if (body.deviceLabel !== undefined) {
          if (typeof body.deviceLabel !== 'string') throw badRequest('deviceLabel must be a string');
          if (body.deviceLabel.length > 120) {
            throw badRequest('deviceLabel must be at most 120 characters');
          }
        }

        const now = Date.now();
        if (pruneExpiredPairings(now)) persist();

        let pairing: PersistedPairing | undefined;
        if (token) {
          const tokenDigest = sha256Buffer(token);
          pairing = state.pairings.find((entry) => hashHexEquals(entry.tokenHash, tokenDigest));
          if (!pairing) {
            throw unauthorized('Invalid or expired pairing', 'invalid_pairing');
          }
          if (code) {
            const codeDigest = sha256Buffer(code);
            if (!hashHexEquals(pairing.codeHash, codeDigest)) {
              pairing.failedAttempts += 1;
              if (pairing.failedAttempts >= PAIRING_MAX_FAILED_ATTEMPTS) {
                state.pairings = state.pairings.filter(
                  (entry) => entry.pairingId !== pairing!.pairingId
                );
                persist();
                throw tooManyRequests(
                  'Pairing invalidated after too many failed code attempts',
                  'pairing_invalidated'
                );
              }
              persist();
              throw unauthorized('Invalid pairing code', 'invalid_pairing_code');
            }
          }
        } else if (code) {
          const codeDigest = sha256Buffer(code);
          pairing = state.pairings.find((entry) => hashHexEquals(entry.codeHash, codeDigest));
          if (!pairing) {
            if (state.pairings.length > 0) {
              let invalidated = false;
              for (const entry of state.pairings) {
                entry.failedAttempts += 1;
                if (entry.failedAttempts >= PAIRING_MAX_FAILED_ATTEMPTS) invalidated = true;
              }
              if (invalidated) {
                state.pairings = state.pairings.filter(
                  (entry) => entry.failedAttempts < PAIRING_MAX_FAILED_ATTEMPTS
                );
                persist();
                throw tooManyRequests(
                  'Pairing invalidated after too many failed code attempts',
                  'pairing_invalidated'
                );
              }
              persist();
            }
            throw unauthorized('Invalid or expired pairing code', 'invalid_pairing');
          }
        }

        if (!pairing) {
          throw unauthorized('Invalid or expired pairing', 'invalid_pairing');
        }

        const rawSessionToken = randomBytes(32).toString('base64url');
        const deviceId = `device-${randomUUID()}`;
        const createdAt = new Date(now).toISOString();
        const label =
          typeof body.deviceLabel === 'string' && body.deviceLabel.trim().length > 0
            ? body.deviceLabel.trim()
            : pairing.label;
        const device: PersistedDevice = {
          deviceId,
          label,
          sessionTokenHash: sha256Hex(rawSessionToken),
          userAgentSummary: summarizeUserAgent(request.headers['user-agent']),
          createdAt,
          lastSeenAt: createdAt
        };
        state.devices.push(device);
        state.pairings = state.pairings.filter((entry) => entry.pairingId !== pairing!.pairingId);
        persist();

        const secure = isHttps(request) ? '; Secure' : '';
        reply.header(
          'Set-Cookie',
          `${SESSION_COOKIE}=${rawSessionToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MAX_AGE_SECONDS}${secure}`
        );
        const expiresAt = new Date(now + SESSION_TTL_MS).toISOString();
        if (isUiClientRequest(request)) {
          reply.code(200).send(
            wrapUiData({
              deviceId,
              label,
              expiresAt,
              machineId: options.getMachineId?.() ?? '',
              machineLabel: state.settings.machineLabel
            })
          );
          return;
        }
        reply.code(200).send({
          deviceId,
          label,
          expiresAt
        });
      });

      app.get('/api/remote/devices', async (request) => {
        const context = contextOf(request);
        const now = Date.now();
        const items = state.devices
          .filter((device) => isDeviceActive(device, now))
          .map((device) => ({
            deviceId: device.deviceId,
            label: device.label,
            userAgentSummary: device.userAgentSummary,
            createdAt: device.createdAt,
            lastSeenAt: device.lastSeenAt,
            expiresAt: new Date(Date.parse(device.createdAt) + SESSION_TTL_MS).toISOString(),
            current: device.deviceId === context.deviceId
          }));
        return wrapUiData({ items });
      });

      app.delete('/api/remote/devices/:deviceId', async (request) => {
        const params = (request.params ?? {}) as { deviceId?: string };
        const deviceId = typeof params.deviceId === 'string' ? params.deviceId.trim() : '';
        if (deviceId.length === 0) throw badRequest('deviceId is required');
        const device = state.devices.find((entry) => entry.deviceId === deviceId);
        if (!device) throw notFound(`Remote device not found: ${deviceId}`);
        if (device.revokedAt === undefined) {
          device.revokedAt = new Date().toISOString();
          persist();
        }
        return isUiClientRequest(request)
          ? wrapUiData({ revoked: true, deviceId })
          : { revoked: true, deviceId };
      });

      app.post('/api/remote/logout', async (request, reply) => {
        const context = contextOf(request);
        if (context.authMode === 'remote_device' && context.deviceId) {
          const device = state.devices.find((entry) => entry.deviceId === context.deviceId);
          if (device && device.revokedAt === undefined) {
            device.revokedAt = new Date().toISOString();
            persist();
          }
        }
        const secure = isHttps(request) ? '; Secure' : '';
        reply.header(
          'Set-Cookie',
          `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${secure}`
        );
        return isUiClientRequest(request) ? wrapUiData({ ok: true }) : { ok: true };
      });
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      keepAwakeRunner.stop();
      rateLimitByIp.clear();
    }
  };
}
