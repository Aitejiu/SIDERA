import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  createReadStream,
  createWriteStream,
  type WriteStream,
  existsSync,
  mkdirSync,
  openSync,
  unlinkSync
} from 'node:fs';
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, type Readable } from 'node:stream';

import type Database from 'better-sqlite3';
import type { FastifyReply, FastifyRequest } from 'fastify';

import {
  getRequestAccessContext,
  sha256Hex,
  trackRemoteDeviceStream
} from '../remote-access/index.js';
import {
  FEDERATION_PROTOCOL_VERSION,
  FEDERATION_UPGRADE_PROTOCOL,
  FederationFrameDecoder,
  writeFederationFrame,
  type FederatedAuthMode,
  type FederationFrame,
  type FederationMachineSnapshot,
  type PortableCatalogBundle
} from './protocol.js';
import {
  SqliteFederationStore,
  type FederationMachineRecord,
  type FederationOutboxItem,
  type FederationStore,
  type FederationTrafficMonthly,
  type FederationTransferRecord
} from './store.js';
import {
  DEFAULT_P2P_TICKET_TTL_MS,
  createEphemeralP2PKeyPair,
  sanitizePeerEndpointCandidates,
  signP2PTicket,
  verifyP2PTicket,
  type DirectTransferRoute,
  type EphemeralP2PSigningKeyPair,
  type P2PVerifyFailure,
  type P2PVerifyOutcome,
  type PeerEndpointCandidate,
  type TransferRouteUsed
} from './transport.js';
import {
  FederationUplink,
  collectMachineSnapshot,
  exportPortableCatalogBundle,
  finishWriteStream,
  importPortableCatalogBundle,
  injectLocalForward,
  isTraversalFilename,
  openAuthorizedSourceStream,
  prepareAuthorizedSourceFile,
  receiveInboxFileStream,
  sanitizeInboxSegment,
  writeStreamChunk,
  type FederationLocalDeps,
  type UplinkPublicStatus
} from './uplink.js';

export class FederationError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: Readonly<Record<string, unknown>>
  ) {
    super(message);
    this.name = 'FederationError';
    this.statusCode = statusCode;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export interface MachineSummaryDto {
  readonly machineId: string;
  readonly label: string;
  readonly hostname: string;
  readonly platform: string;
  readonly isSelf: boolean;
  readonly online: boolean;
  readonly hasSnapshot: boolean;
  readonly snapshotUpdatedAt: string | null;
  readonly lastSeenAt: string;
  readonly queuedOutboxCount: number;
  readonly endpoints: readonly PeerEndpointCandidate[];
}

export interface FederationStatusDto {
  readonly self: {
    readonly machineId: string;
    readonly label: string;
    readonly hostname: string;
    readonly platform: string;
    readonly online: true;
    readonly isSelf: true;
    readonly endpoints: readonly PeerEndpointCandidate[];
  };
  readonly uplink: UplinkPublicStatus;
  readonly machines: readonly MachineSummaryDto[];
  readonly traffic: FederationTrafficMonthly;
}

interface Deferred<T> {
  readonly resolve: (value: T) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface PendingTunnelHttpStream {
  readonly onHead: (frame: Extract<FederationFrame, { type: 'http_res_head' }>) => void;
  readonly onChunk: (chunk: Buffer) => void;
  readonly onEnd: (error?: string) => void;
}

interface ActiveTunnelSession {
  readonly machineId: string;
  readonly socket: Socket;
  readonly connectedAt: string;
  lastTouchSaveMs: number;
  readonly pendingRpcs: Map<string, Deferred<FederationFrame>>;
  readonly pendingStreams: Map<string, PendingTunnelHttpStream>;
}

const DEFAULT_ENROLLMENT_TTL_SECONDS = 600;
const MIN_ENROLLMENT_TTL_SECONDS = 60;
const MAX_ENROLLMENT_TTL_SECONDS = 86_400;
const ENROLLMENT_PRUNE_AGE_MS = 24 * 60 * 60 * 1000;
const LAST_SEEN_TOUCH_THROTTLE_MS = 30_000;
const TUNNEL_RPC_TIMEOUT_MS = 60_000;
const TUNNEL_HTTP_HEAD_TIMEOUT_MS = 30_000;

export const MACHINE_OFFLINE_READONLY_MESSAGE =
  '该机器当前处于离线状态，正在展示上次同步快照；你可以通过离线待办队列预留指令，机器上线后将自动执行。';

export const MONTHLY_RELAY_QUOTA_EXCEEDED_MESSAGE =
  '已触达本月枢纽公网流量安全上限，请开启 Tailscale 使用 P2P 零流量直传或在多机设置中上调额度。';

export const RELAY_CONFIRMATION_REQUIRED_MESSAGE =
  '当前未走通 P2P 直连，经枢纽服务器中转将消耗公网流量，请确认是否继续中转或开启 Tailscale 直传。';

function currentMonthKey(now: Date): string {
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

function sanitizeLabel(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function sanitizeTunnelHeaders(
  headers: IncomingMessage['headers']
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    const lower = k.toLowerCase();
    if (
      lower === 'host' ||
      lower === 'cookie' ||
      lower === 'origin' ||
      lower === 'connection' ||
      lower === 'upgrade' ||
      lower === 'content-length' ||
      lower === 'transfer-encoding' ||
      lower.startsWith('x-forwarded-') ||
      lower === 'x-real-ip' ||
      lower === 'forwarded' ||
      lower === 'cf-connecting-ip' ||
      lower.startsWith('x-sidera-federated-')
    ) {
      continue;
    }
    out[lower] = v;
  }
  return out;
}

function safeDecodeUriComponent(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export interface FederationCoordinatorOptions {
  readonly db: Database.Database;
  readonly store?: FederationStore;
  readonly localDeps: FederationLocalDeps;
  readonly allowLoopbackPeers?: boolean;
  readonly onSignal?: (frame: Extract<FederationFrame, { type: 'signal' }>) => void;
}

export class FederationCoordinator {
  readonly #store: FederationStore;
  readonly #localDeps: FederationLocalDeps;
  readonly #uplink: FederationUplink;
  readonly #p2pKeys: EphemeralP2PSigningKeyPair;
  readonly #allowLoopbackPeers: boolean;
  readonly #now: () => Date;
  readonly #sessions = new Map<string, ActiveTunnelSession>();
  readonly #outboxFlushing = new Set<string>();
  readonly #consumedTicketIds = new Map<string, number>();
  readonly #inFlightTicketIds = new Set<string>();
  readonly #onSignal?: (frame: Extract<FederationFrame, { type: 'signal' }>) => void;
  #closing = false;

  constructor(options: FederationCoordinatorOptions) {
    this.#store = options.store ?? new SqliteFederationStore(options.db);
    this.#localDeps = options.localDeps;
    this.#allowLoopbackPeers = options.allowLoopbackPeers === true;
    this.#now = options.localDeps.now ?? (() => new Date());
    this.#p2pKeys = createEphemeralP2PKeyPair();
    this.#onSignal = options.onSignal;
    this.#uplink = new FederationUplink(options.localDeps, {
      onSignal: (frame) => {
        this.#onSignal?.(frame);
      }
    });
  }

  get store(): FederationStore {
    return this.#store;
  }

  get uplink(): FederationUplink {
    return this.#uplink;
  }

  setListenPort(port: number): void {
    this.#uplink.setListenPort(port);
  }

  startUplinkIfConfigured(autoConnect?: {
    readonly hubUrl?: string;
    readonly enrollToken?: string;
  }): void {
    if (this.#closing) return;
    if (autoConnect?.hubUrl !== undefined && autoConnect.hubUrl.trim() !== '') {
      void this.#uplink.autoEnrollIfNeeded({
        hubUrl: autoConnect.hubUrl,
        ...(autoConnect.enrollToken === undefined ? {} : { enrollToken: autoConnect.enrollToken })
      });
      return;
    }
    this.#uplink.startIfConfigured();
  }

  registerUpgradeListener(): void {
    const server = this.#localDeps.app.server;
    server.on('upgrade', (request, socket, head) => {
      let pathname = '';
      try {
        pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
      } catch {
        return;
      }
      if (pathname !== '/api/federation/tunnel') {
        // Ignore non-federation upgrade requests cleanly.
        return;
      }
      this.#handleTunnelUpgrade(request, socket as Socket, head);
    });
  }

  #handleTunnelUpgrade(request: IncomingMessage, socket: Socket, head: Buffer): void {
    if (this.#closing) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return;
    }
    const upgradeHeader = String(request.headers.upgrade ?? '').toLowerCase();
    if (upgradeHeader !== FEDERATION_UPGRADE_PROTOCOL) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const authHeader = request.headers.authorization;
    const rawAuth = Array.isArray(authHeader) ? authHeader[0] : authHeader;
    const match = typeof rawAuth === 'string' ? /^Bearer\s+(.+)$/i.exec(rawAuth.trim()) : null;
    const token = match?.[1]?.trim();
    if (token === undefined || token === '') {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    const machine = this.#store.findActiveMachineByTokenHash(sha256Hex(token));
    if (machine === null || machine.revokedAt !== null) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: ${FEDERATION_UPGRADE_PROTOCOL}\r\nConnection: Upgrade\r\n\r\n`
    );
    socket.setNoDelay(true);

    const existing = this.#sessions.get(machine.machineId);
    if (existing !== undefined) {
      this.#closeSession(existing, 'Superseded by newer tunnel connection.');
    }

    const now = this.#now();
    const session: ActiveTunnelSession = {
      machineId: machine.machineId,
      socket,
      connectedAt: now.toISOString(),
      lastTouchSaveMs: now.getTime(),
      pendingRpcs: new Map(),
      pendingStreams: new Map()
    };
    this.#sessions.set(machine.machineId, session);
    this.#store.touchMachineLastSeen(machine.machineId, now.toISOString());

    const decoder = new FederationFrameDecoder(
      (frame, payload) => {
        void this.#onHubFrame(session, frame, payload);
      },
      () => {
        this.#closeSession(session, 'Federation frame decode error.');
      }
    );

    socket.allowHalfOpen = false;
    socket.on('data', (chunk: Buffer) => decoder.push(chunk));
    const closeHandler = (reason: string): void => {
      if (this.#sessions.get(machine.machineId) === session) {
        this.#closeSession(session, reason);
      }
    };
    socket.once('end', () => closeHandler('Machine tunnel ended.'));
    socket.once('close', () => closeHandler('Machine tunnel closed.'));
    socket.once('error', () => closeHandler('Machine tunnel socket error.'));

    if (head.byteLength > 0) {
      decoder.push(head);
    }
  }

  #closeSession(session: ActiveTunnelSession, reason: string): void {
    if (this.#sessions.get(session.machineId) === session) {
      this.#sessions.delete(session.machineId);
    }
    for (const [rpcId, deferred] of session.pendingRpcs) {
      clearTimeout(deferred.timer);
      deferred.reject(new FederationError(503, 'machine_offline_readonly', reason));
      session.pendingRpcs.delete(rpcId);
    }
    for (const [streamId, stream] of session.pendingStreams) {
      stream.onEnd(reason);
      session.pendingStreams.delete(streamId);
    }
    if (!session.socket.destroyed) {
      session.socket.destroy();
    }
  }

  async #onHubFrame(
    session: ActiveTunnelSession,
    frame: FederationFrame,
    payload?: Buffer
  ): Promise<void> {
    if (this.#sessions.get(session.machineId) !== session || this.#closing) return;

    const now = this.#now();
    if (now.getTime() - session.lastTouchSaveMs >= LAST_SEEN_TOUCH_THROTTLE_MS) {
      session.lastTouchSaveMs = now.getTime();
      this.#store.touchMachineLastSeen(session.machineId, now.toISOString());
    }

    switch (frame.type) {
      case 'hello': {
        if (frame.machineId !== session.machineId) {
          this.#closeSession(session, 'Machine ID mismatch in hello frame.');
          return;
        }
        const safeEndpoints = sanitizePeerEndpointCandidates(frame.endpoints, {
          allowLoopbackPeers: this.#allowLoopbackPeers
        });
        const cleanLabel = sanitizeLabel(frame.label);
        this.#store.updateMachinePresence({
          machineId: session.machineId,
          ...(cleanLabel !== '' ? { label: cleanLabel } : {}),
          hostname: frame.hostname.slice(0, 255),
          platform: frame.platform.slice(0, 64),
          endpoints: safeEndpoints,
          lastSeenAt: now.toISOString()
        });
        const selfSettings = this.#localDeps.remoteAccess.getSettings();
        writeFederationFrame(session.socket, {
          type: 'hello_ack',
          protocolVersion: FEDERATION_PROTOCOL_VERSION,
          hubMachineId: selfSettings.machineId,
          hubMachineLabel: selfSettings.machineLabel,
          p2pVerifyPublicKey: this.#p2pKeys.publicKeySpkiBase64Url
        });
        void this.flushOutboxForMachine(session.machineId);
        break;
      }
      case 'endpoints_update': {
        const safeEndpoints = sanitizePeerEndpointCandidates(frame.endpoints, {
          allowLoopbackPeers: this.#allowLoopbackPeers
        });
        this.#store.updateMachinePresence({
          machineId: session.machineId,
          endpoints: safeEndpoints,
          lastSeenAt: now.toISOString()
        });
        break;
      }
      case 'ping': {
        writeFederationFrame(session.socket, { type: 'pong', ts: frame.ts });
        break;
      }
      case 'snapshot_push': {
        const rawJson = JSON.stringify(frame.snapshot);
        const byteSize = Buffer.byteLength(rawJson, 'utf8');
        if (byteSize <= 2 * 1024 * 1024) {
          this.#store.saveSnapshot({
            machineId: session.machineId,
            snapshotJson: rawJson,
            byteSize,
            updatedAt: now.toISOString()
          });
        }
        break;
      }
      case 'http_res_head': {
        session.pendingStreams.get(frame.streamId)?.onHead(frame);
        break;
      }
      case 'http_res_chunk': {
        if (payload !== undefined) {
          session.pendingStreams.get(frame.streamId)?.onChunk(payload);
        }
        break;
      }
      case 'http_res_end': {
        const entry = session.pendingStreams.get(frame.streamId);
        if (entry !== undefined) {
          session.pendingStreams.delete(frame.streamId);
          entry.onEnd(frame.error);
        }
        break;
      }
      case 'transfer_prepare_res':
      case 'transfer_push_res':
      case 'catalog_export_res':
      case 'catalog_import_res': {
        const deferred = session.pendingRpcs.get(frame.rpcId);
        if (deferred !== undefined) {
          session.pendingRpcs.delete(frame.rpcId);
          clearTimeout(deferred.timer);
          deferred.resolve(frame);
        }
        break;
      }
      case 'signal': {
        if (frame.targetMachineId !== undefined) {
          const targetSession = this.#sessions.get(frame.targetMachineId);
          if (targetSession !== undefined) {
            writeFederationFrame(targetSession.socket, {
              ...frame,
              fromMachineId: session.machineId
            });
          } else if (frame.targetMachineId === this.#localDeps.remoteAccess.getSettings().machineId) {
            this.#onSignal?.({ ...frame, fromMachineId: session.machineId });
          }
        }
        break;
      }
      default:
        break;
    }
  }

  #sendRpc(
    machineId: string,
    buildFrame: (rpcId: string) => FederationFrame,
    timeoutMs: number = TUNNEL_RPC_TIMEOUT_MS
  ): Promise<FederationFrame> {
    const session = this.#sessions.get(machineId);
    if (session === undefined || session.socket.destroyed) {
      return Promise.reject(
        new FederationError(503, 'machine_offline_readonly', MACHINE_OFFLINE_READONLY_MESSAGE)
      );
    }
    const rpcId = randomUUID();
    return new Promise<FederationFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        session.pendingRpcs.delete(rpcId);
        reject(new FederationError(504, 'federation_rpc_timeout', 'Remote machine RPC timed out.'));
      }, timeoutMs);
      timer.unref?.();
      session.pendingRpcs.set(rpcId, { resolve, reject, timer });
      const ok = writeFederationFrame(session.socket, buildFrame(rpcId));
      if (!ok) {
        clearTimeout(timer);
        session.pendingRpcs.delete(rpcId);
        reject(
          new FederationError(503, 'machine_offline_readonly', MACHINE_OFFLINE_READONLY_MESSAGE)
        );
      }
    });
  }

  getTraffic(): FederationTrafficMonthly {
    const now = this.#now();
    return this.#store.getTrafficMonthly(currentMonthKey(now), now.toISOString());
  }

  updateTrafficLimits(patch: {
    readonly softSingleLimitBytes?: number;
    readonly hardMonthlyLimitBytes?: number;
  }): FederationTrafficMonthly {
    const now = this.#now();
    return this.#store.updateTrafficLimits({
      monthKey: currentMonthKey(now),
      nowIso: now.toISOString(),
      ...patch
    });
  }

  #recordTrafficBytes(delta: {
    readonly relayApiBytes?: number;
    readonly relayTransferBytes?: number;
    readonly p2pTransferBytes?: number;
  }): FederationTrafficMonthly {
    const now = this.#now();
    return this.#store.addTrafficBytes({
      monthKey: currentMonthKey(now),
      nowIso: now.toISOString(),
      ...delta
    });
  }

  getStatus(): FederationStatusDto {
    const settings = this.#localDeps.remoteAccess.getSettings();
    const selfEndpoints = this.#uplink.collectLocalEndpoints();
    const nowIso = this.#now().toISOString();
    const activeMachines = this.#store.listActiveMachines();
    const snapshotMeta = this.#store.listSnapshotMeta();
    const outboxCounts = this.#store.countQueuedOutboxByMachine();
    const selfSnapshot = snapshotMeta.get(settings.machineId);

    const machines: MachineSummaryDto[] = [
      {
        machineId: settings.machineId,
        label: settings.machineLabel,
        hostname: os.hostname(),
        platform: process.platform,
        isSelf: true,
        online: true,
        hasSnapshot: true,
        snapshotUpdatedAt: selfSnapshot?.updatedAt ?? nowIso,
        lastSeenAt: nowIso,
        queuedOutboxCount: outboxCounts.get(settings.machineId) ?? 0,
        endpoints: selfEndpoints
      }
    ];

    for (const m of activeMachines) {
      if (m.machineId === settings.machineId) continue;
      const meta = snapshotMeta.get(m.machineId);
      machines.push({
        machineId: m.machineId,
        label: m.label,
        hostname: m.hostname,
        platform: m.platform,
        isSelf: false,
        online: this.#sessions.has(m.machineId),
        hasSnapshot: meta !== undefined,
        snapshotUpdatedAt: meta?.updatedAt ?? null,
        lastSeenAt: m.lastSeenAt,
        queuedOutboxCount: outboxCounts.get(m.machineId) ?? 0,
        endpoints: m.endpoints
      });
    }

    return {
      self: {
        machineId: settings.machineId,
        label: settings.machineLabel,
        hostname: os.hostname(),
        platform: process.platform,
        online: true,
        isSelf: true,
        endpoints: selfEndpoints
      },
      uplink: this.#uplink.getStatus(),
      machines,
      traffic: this.getTraffic()
    };
  }

  createEnrollment(input: {
    readonly labelHint?: string;
    readonly ttlSeconds?: number;
  }): {
    readonly enrollmentId: string;
    readonly enrollmentToken: string;
    readonly expiresAt: string;
    readonly ttlSeconds: number;
  } {
    const ttlSeconds = input.ttlSeconds ?? DEFAULT_ENROLLMENT_TTL_SECONDS;
    if (
      !Number.isInteger(ttlSeconds) ||
      ttlSeconds < MIN_ENROLLMENT_TTL_SECONDS ||
      ttlSeconds > MAX_ENROLLMENT_TTL_SECONDS
    ) {
      throw new FederationError(
        400,
        'invalid_request',
        `'ttlSeconds' must be an integer between ${MIN_ENROLLMENT_TTL_SECONDS} and ${MAX_ENROLLMENT_TTL_SECONDS}.`
      );
    }
    const now = this.#now();
    const createdAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();
    const pruneExpiredBefore = new Date(now.getTime() - ENROLLMENT_PRUNE_AGE_MS).toISOString();
    const enrollmentId = `enr_${randomBytes(12).toString('hex')}`;
    const enrollmentToken = randomBytes(32).toString('base64url');
    const cleanHint = input.labelHint !== undefined ? sanitizeLabel(input.labelHint) : '';

    this.#store.createEnrollment({
      enrollmentId,
      tokenHash: sha256Hex(enrollmentToken),
      labelHint: cleanHint === '' ? null : cleanHint,
      expiresAt,
      createdAt,
      pruneExpiredBefore
    });

    return {
      enrollmentId,
      enrollmentToken,
      expiresAt,
      ttlSeconds
    };
  }

  claimEnrollment(input: {
    readonly enrollmentToken: string;
    readonly machineId: string;
    readonly label?: string;
    readonly hostname?: string;
    readonly platform?: string;
    readonly endpoints?: readonly unknown[];
  }): {
    readonly machineId: string;
    readonly label: string;
    readonly machineToken: string;
    readonly hubMachineId: string;
    readonly hubMachineLabel: string;
  } {
    const selfSettings = this.#localDeps.remoteAccess.getSettings();
    const machineId = input.machineId.trim();
    if (machineId === '' || machineId.length > 128 || /[\u0000-\u001f\u007f]/.test(machineId)) {
      throw new FederationError(400, 'invalid_request', "'machineId' is invalid.");
    }
    if (machineId === selfSettings.machineId) {
      throw new FederationError(409, 'cannot_enroll_self', 'A machine cannot enroll itself.');
    }

    const machineToken = randomBytes(32).toString('base64url');
    const safeEndpoints = sanitizePeerEndpointCandidates(input.endpoints ?? [], {
      allowLoopbackPeers: this.#allowLoopbackPeers
    });
    const cleanLabel = input.label !== undefined ? sanitizeLabel(input.label) : '';
    const hostname = (input.hostname ?? machineId).slice(0, 255);
    const platform = (input.platform ?? 'unknown').slice(0, 64);

    const record = this.#store.claimEnrollment({
      enrollmentToken: input.enrollmentToken,
      machineId,
      label: cleanLabel,
      hostname,
      platform,
      endpoints: safeEndpoints,
      machineTokenHash: sha256Hex(machineToken),
      nowIso: this.#now().toISOString()
    });
    if (record === null) {
      throw new FederationError(
        401,
        'enrollment_invalid',
        '机器接入码无效、已使用或已过期，请在枢纽重新生成。'
      );
    }

    return {
      machineId: record.machineId,
      label: record.label,
      machineToken,
      hubMachineId: selfSettings.machineId,
      hubMachineLabel: selfSettings.machineLabel
    };
  }

  async connectUplink(input: {
    readonly hubUrl: string;
    readonly enrollmentToken: string;
    readonly machineLabel?: string;
  }): Promise<FederationStatusDto> {
    await this.#uplink.enrollAndConnect(input);
    return this.getStatus();
  }

  disconnectUplink(): FederationStatusDto {
    this.#uplink.disconnect();
    return this.getStatus();
  }

  revokeMachine(machineId: string): boolean {
    const selfId = this.#localDeps.remoteAccess.getSettings().machineId;
    if (machineId === selfId) {
      throw new FederationError(400, 'cannot_revoke_self', 'Cannot revoke the local hub machine.');
    }
    const revoked = this.#store.revokeMachine(machineId, this.#now().toISOString());
    const session = this.#sessions.get(machineId);
    if (session !== undefined) {
      this.#closeSession(session, 'Machine registration revoked.');
    }
    for (const queued of this.#store.listQueuedOutbox(machineId)) {
      this.#store.markOutboxFailed(queued.itemId, 'machine_revoked');
    }
    return revoked;
  }

  enqueueOutbox(input:
    | {
        readonly machineId: string;
        readonly kind: 'chat_message';
        readonly chatId: string;
        readonly text: string;
      }
    | {
        readonly machineId: string;
        readonly kind: 'demand_create';
        readonly projectKey: string;
        readonly title: string;
        readonly summary: string;
      }
  ): FederationOutboxItem {
    const selfId = this.#localDeps.remoteAccess.getSettings().machineId;
    if (input.machineId !== selfId) {
      const m = this.#store.getMachine(input.machineId);
      if (m === null || m.revokedAt !== null) {
        throw new FederationError(404, 'machine_not_found', 'Target machine was not found.');
      }
    }

    const itemId = randomUUID();
    const payload =
      input.kind === 'chat_message'
        ? { kind: 'chat_message' as const, chatId: input.chatId, text: input.text }
        : {
            kind: 'demand_create' as const,
            projectKey: input.projectKey,
            title: input.title,
            summary: input.summary
          };

    const item = this.#store.enqueueOutbox({
      itemId,
      machineId: input.machineId,
      kind: input.kind,
      payloadJson: JSON.stringify(payload),
      createdAt: this.#now().toISOString()
    });

    if (input.machineId === selfId || this.#sessions.has(input.machineId)) {
      void this.flushOutboxForMachine(input.machineId);
    }
    return item;
  }

  listOutbox(machineId?: string): readonly FederationOutboxItem[] {
    return this.#store.listOutbox(machineId);
  }

  async flushOutboxForMachine(machineId: string): Promise<void> {
    if (this.#closing || this.#outboxFlushing.has(machineId)) return;
    const selfId = this.#localDeps.remoteAccess.getSettings().machineId;
    if (machineId !== selfId && !this.#sessions.has(machineId)) return;

    this.#outboxFlushing.add(machineId);
    try {
      const queued = this.#store.listQueuedOutbox(machineId);
      for (const item of queued) {
        if (this.#closing) break;
        if (machineId !== selfId && !this.#sessions.has(machineId)) break;

        const targetPath =
          item.payload.kind === 'chat_message'
            ? `/api/chats/${encodeURIComponent(item.payload.chatId)}/inputs`
            : `/api/task-space/demands`;
        const bodyObj =
          item.payload.kind === 'chat_message'
            ? {
                inputId: item.itemId,
                kind: 'message',
                text: item.payload.text
              }
            : {
                project: item.payload.projectKey,
                title: item.payload.title,
                ...(item.payload.summary.trim() === ''
                  ? {}
                  : { briefMarkdown: item.payload.summary }),
                operationId: item.itemId
              };

        const bodyBuf = Buffer.from(JSON.stringify(bodyObj), 'utf8');
        try {
          const result = await this.#dispatchInternalHttp(machineId, {
            method: 'POST',
            path: targetPath,
            headers: {
              'content-type': 'application/json'
            },
            body: bodyBuf,
            authMode: 'local_loopback'
          });
          if (result.statusCode >= 200 && result.statusCode < 300) {
            this.#store.markOutboxDelivered(item.itemId, this.#now().toISOString());
          } else {
            let reason = `HTTP ${result.statusCode}`;
            try {
              const parsed = JSON.parse(result.body.toString('utf8')) as {
                error?: unknown;
                message?: unknown;
              };
              const msg =
                typeof parsed.message === 'string'
                  ? parsed.message
                  : typeof parsed.error === 'string'
                    ? parsed.error
                    : reason;
              reason = `${result.statusCode}: ${msg}`;
            } catch {
              // Keep status code summary.
            }
            this.#store.markOutboxFailed(item.itemId, reason);
          }
        } catch (error) {
          if (error instanceof FederationError && error.code === 'machine_offline_readonly') {
            break;
          }
          this.#store.markOutboxFailed(
            item.itemId,
            error instanceof Error ? error.message : String(error)
          );
        }
      }
    } finally {
      this.#outboxFlushing.delete(machineId);
    }
  }

  async #dispatchInternalHttp(
    machineId: string,
    input: {
      readonly method: string;
      readonly path: string;
      readonly headers: Readonly<Record<string, string | string[]>>;
      readonly body?: Buffer;
      readonly authMode: FederatedAuthMode;
    }
  ): Promise<{ readonly statusCode: number; readonly body: Buffer }> {
    const selfId = this.#localDeps.remoteAccess.getSettings().machineId;
    if (machineId === selfId) {
      const res = await injectLocalForward(this.#localDeps, {
        method: input.method,
        path: input.path,
        headers: input.headers,
        authMode: input.authMode,
        ...(input.body !== undefined ? { payload: input.body } : {})
      });
      const chunks: Buffer[] = [];
      for await (const chunk of res.stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return { statusCode: res.statusCode, body: Buffer.concat(chunks) };
    }

    const session = this.#sessions.get(machineId);
    if (session === undefined || session.socket.destroyed) {
      throw new FederationError(503, 'machine_offline_readonly', MACHINE_OFFLINE_READONLY_MESSAGE);
    }

    const streamId = randomUUID();
    return new Promise((resolve, reject) => {
      let statusCode = 500;
      const chunks: Buffer[] = [];
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        session.pendingStreams.delete(streamId);
        writeFederationFrame(session.socket, { type: 'http_abort', streamId });
        reject(new FederationError(504, 'federation_http_timeout', 'Remote request timed out.'));
      }, TUNNEL_HTTP_HEAD_TIMEOUT_MS);
      timer.unref?.();

      session.pendingStreams.set(streamId, {
        onHead: (head) => {
          statusCode = head.statusCode;
        },
        onChunk: (chunk) => {
          chunks.push(chunk);
        },
        onEnd: (errorMsg) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (errorMsg !== undefined && chunks.length === 0 && statusCode === 500) {
            reject(new FederationError(503, 'machine_offline_readonly', errorMsg));
            return;
          }
          resolve({ statusCode, body: Buffer.concat(chunks) });
        }
      });

      const sent = writeFederationFrame(
        session.socket,
        {
          type: 'http_req',
          streamId,
          method: input.method,
          path: input.path,
          headers: input.headers,
          authMode: input.authMode,
          end: true
        },
        input.body
      );
      if (!sent) {
        clearTimeout(timer);
        session.pendingStreams.delete(streamId);
        settled = true;
        reject(
          new FederationError(503, 'machine_offline_readonly', MACHINE_OFFLINE_READONLY_MESSAGE)
        );
      }
    });
  }

  verifyIncomingP2PTicket(
    rawTicket: string | undefined,
    consume: boolean
  ): P2PVerifyOutcome | P2PVerifyFailure {
    const selfId = this.#localDeps.remoteAccess.getSettings().machineId;
    const nowMs = this.#now().getTime();

    // Prune expired anti-replay entries.
    for (const [id, exp] of this.#consumedTicketIds) {
      if (nowMs > exp) this.#consumedTicketIds.delete(id);
    }

    const candidateKeys = [
      this.#uplink.getHubVerifyPublicKey(),
      this.#p2pKeys.publicKey
    ].filter((k): k is NonNullable<typeof k> => k !== undefined);

    let lastFailure: P2PVerifyFailure = {
      ok: false,
      statusCode: 403,
      error: 'p2p_verify_key_unavailable',
      message: 'No P2P verification key is available.'
    };
    let verified: P2PVerifyOutcome | undefined;
    for (const key of candidateKeys) {
      const outcome = verifyP2PTicket(rawTicket, key, selfId, nowMs);
      if (outcome.ok) {
        verified = outcome;
        break;
      }
      lastFailure = outcome;
      if (
        outcome.error === 'missing_p2p_ticket' ||
        outcome.error === 'p2p_ticket_expired' ||
        outcome.error === 'p2p_ticket_machine_mismatch'
      ) {
        return outcome;
      }
    }

    if (verified === undefined) return lastFailure;
    if (consume) {
      if (
        this.#inFlightTicketIds.has(verified.payload.transferId) ||
        this.#consumedTicketIds.has(verified.payload.transferId)
      ) {
        return {
          ok: false,
          statusCode: 403,
          error: 'p2p_ticket_replayed',
          message: 'P2P ticket has already been consumed.'
        };
      }
      // Atomically claim the ticket before any async inbox write so concurrent PUTs
      // or failed payload-mismatch attempts cannot replay it within TTL.
      this.#consumedTicketIds.set(verified.payload.transferId, verified.payload.exp);
    }
    return verified;
  }

  async receiveP2PFile(input: {
    readonly ticket: P2PVerifyOutcome['payload'];
    readonly fromLabel?: string;
    readonly stream: AsyncIterable<Uint8Array>;
  }) {
    this.#inFlightTicketIds.add(input.ticket.transferId);
    try {
      return await receiveInboxFileStream(this.#localDeps, {
        fromLabel: input.fromLabel?.trim() || input.ticket.fromMachineId,
        fileName: input.ticket.fileName,
        expectedSizeBytes: input.ticket.sizeBytes,
        expectedSha256: input.ticket.sha256,
        stream: input.stream
      });
    } finally {
      this.#inFlightTicketIds.delete(input.ticket.transferId);
    }
  }

  #mintP2PTicket(input: {
    readonly transferId: string;
    readonly fromMachineId: string;
    readonly toMachineId: string;
    readonly fileName: string;
    readonly sizeBytes: number;
    readonly sha256: string;
  }): string {
    return signP2PTicket(
      {
        v: 1,
        transferId: input.transferId,
        fromMachineId: input.fromMachineId,
        toMachineId: input.toMachineId,
        fileName: input.fileName,
        sizeBytes: input.sizeBytes,
        sha256: input.sha256,
        exp: this.#now().getTime() + DEFAULT_P2P_TICKET_TTL_MS
      },
      this.#p2pKeys.privateKey
    );
  }

  async #resolveMachineInfo(machineId: string): Promise<{
    readonly machineId: string;
    readonly label: string;
    readonly isSelf: boolean;
    readonly online: boolean;
    readonly endpoints: readonly PeerEndpointCandidate[];
  }> {
    const selfSettings = this.#localDeps.remoteAccess.getSettings();
    if (machineId === selfSettings.machineId) {
      return {
        machineId: selfSettings.machineId,
        label: selfSettings.machineLabel,
        isSelf: true,
        online: true,
        endpoints: this.#uplink.collectLocalEndpoints()
      };
    }
    const record = this.#store.getMachine(machineId);
    if (record === null || record.revokedAt !== null) {
      throw new FederationError(404, 'machine_not_found', `Machine '${machineId}' was not found.`);
    }
    return {
      machineId: record.machineId,
      label: record.label,
      isSelf: false,
      online: this.#sessions.has(machineId),
      endpoints: record.endpoints
    };
  }

  #assertRelayQuotaAllows(sizeBytes: number, confirmRelay: boolean): void {
    const traffic = this.getTraffic();
    if (traffic.relayTotalBytes + sizeBytes > traffic.hardMonthlyLimitBytes) {
      throw new FederationError(
        429,
        'monthly_relay_quota_exceeded',
        MONTHLY_RELAY_QUOTA_EXCEEDED_MESSAGE,
        {
          sizeBytes,
          relayTotalBytes: traffic.relayTotalBytes,
          hardMonthlyLimitBytes: traffic.hardMonthlyLimitBytes
        }
      );
    }
    if (sizeBytes > traffic.softSingleLimitBytes && !confirmRelay) {
      throw new FederationError(
        409,
        'relay_confirmation_required',
        RELAY_CONFIRMATION_REQUIRED_MESSAGE,
        {
          sizeBytes,
          softSingleLimitBytes: traffic.softSingleLimitBytes,
          relayTotalBytes: traffic.relayTotalBytes,
          hardMonthlyLimitBytes: traffic.hardMonthlyLimitBytes
        }
      );
    }
  }

  async transferFromMachine(input: {
    readonly fromMachineId: string;
    readonly toMachineId: string;
    readonly sourceChatId?: string;
    readonly sourcePath: string;
    readonly confirmRelay?: boolean;
  }): Promise<FederationTransferRecord> {
    if (input.fromMachineId === input.toMachineId) {
      throw new FederationError(
        400,
        'invalid_request',
        'fromMachineId and toMachineId must refer to different machines.'
      );
    }

    const fromMachine = await this.#resolveMachineInfo(input.fromMachineId);
    const toMachine = await this.#resolveMachineInfo(input.toMachineId);
    if (!fromMachine.online || !toMachine.online) {
      throw new FederationError(503, 'machine_offline_readonly', MACHINE_OFFLINE_READONLY_MESSAGE);
    }

    let fileName: string;
    let sizeBytes: number;
    let sha256: string;
    if (fromMachine.isSelf) {
      const prepared = await prepareAuthorizedSourceFile(this.#localDeps, {
        ...(input.sourceChatId === undefined ? {} : { sourceChatId: input.sourceChatId }),
        sourcePath: input.sourcePath
      });
      if (!prepared.ok) {
        throw new FederationError(prepared.statusCode, prepared.error, prepared.message);
      }
      fileName = prepared.fileName;
      sizeBytes = prepared.sizeBytes;
      sha256 = prepared.sha256;
    } else {
      const rpcRes = await this.#sendRpc(fromMachine.machineId, (rpcId) => ({
        type: 'transfer_prepare',
        rpcId,
        ...(input.sourceChatId === undefined ? {} : { sourceChatId: input.sourceChatId }),
        sourcePath: input.sourcePath
      }));
      if (rpcRes.type !== 'transfer_prepare_res') {
        throw new FederationError(502, 'unexpected_rpc_response', 'Unexpected transfer_prepare response.');
      }
      if (!rpcRes.ok) {
        throw new FederationError(rpcRes.statusCode, rpcRes.error, rpcRes.message);
      }
      fileName = rpcRes.fileName;
      sizeBytes = rpcRes.sizeBytes;
      sha256 = rpcRes.sha256;
    }

    const transferId = `trf_${randomBytes(12).toString('hex')}`;
    const ticket = this.#mintP2PTicket({
      transferId,
      fromMachineId: fromMachine.machineId,
      toMachineId: toMachine.machineId,
      fileName,
      sizeBytes,
      sha256
    });

    // Step 1: Attempt direct P2P delivery if target has candidate endpoints.
    let directOutcome:
      | { readonly routeUsed: DirectTransferRoute; readonly savedPath: string | null }
      | undefined;

    if (toMachine.endpoints.length > 0) {
      if (fromMachine.isSelf) {
        const selected = await this.#localDeps.transportSelector.selectBestEndpoint(
          toMachine.endpoints,
          ticket
        );
        if (selected !== null) {
          const opened = await openAuthorizedSourceStream(this.#localDeps, {
            ...(input.sourceChatId === undefined ? {} : { sourceChatId: input.sourceChatId }),
            sourcePath: input.sourcePath
          });
          if (!opened.ok) {
            throw new FederationError(opened.statusCode, opened.error, opened.message);
          }
          const sendRes = await selected.adapter.sendFile({
            candidate: selected.candidate,
            ticket,
            fileName,
            sizeBytes,
            sha256,
            fromLabel: fromMachine.label,
            openStream: () => opened.stream
          });
          if (sendRes.ok) {
            directOutcome = { routeUsed: sendRes.routeUsed, savedPath: sendRes.savedPath };
          } else if (sendRes.statusCode !== undefined && sendRes.statusCode < 500) {
            throw new FederationError(
              sendRes.statusCode,
              sendRes.error ?? 'p2p_transfer_failed',
              sendRes.message ?? 'P2P transfer failed.'
            );
          }
        }
      } else {
        const pushRes = await this.#sendRpc(fromMachine.machineId, (rpcId) => ({
          type: 'transfer_push',
          rpcId,
          transferId,
          toMachineId: toMachine.machineId,
          ...(input.sourceChatId === undefined ? {} : { sourceChatId: input.sourceChatId }),
          sourcePath: input.sourcePath,
          ticket,
          candidates: toMachine.endpoints,
          expectedSizeBytes: sizeBytes,
          expectedSha256: sha256
        }));
        if (pushRes.type !== 'transfer_push_res') {
          throw new FederationError(502, 'unexpected_rpc_response', 'Unexpected transfer_push response.');
        }
        if (pushRes.ok) {
          directOutcome = { routeUsed: pushRes.routeUsed, savedPath: pushRes.savedPath };
        } else if (!pushRes.p2pUnreachable) {
          throw new FederationError(pushRes.statusCode, pushRes.error, pushRes.message);
        }
      }
    }

    if (directOutcome !== undefined) {
      this.#recordTrafficBytes({ p2pTransferBytes: sizeBytes });
      return this.#store.recordTransfer({
        transferId,
        fromMachineId: fromMachine.machineId,
        fromMachineLabel: fromMachine.label,
        toMachineId: toMachine.machineId,
        toMachineLabel: toMachine.label,
        fileName,
        sizeBytes,
        sha256,
        routeUsed: directOutcome.routeUsed,
        savedPath: directOutcome.savedPath,
        status: 'completed',
        createdAt: this.#now().toISOString()
      });
    }

    // Step 2: Fallback to hub_relay (strictly enforce 20GB & single soft limit BEFORE transferring bytes).
    this.#assertRelayQuotaAllows(sizeBytes, input.confirmRelay === true);

    // Mint a dedicated internal ticket for relay delivery so a partially attempted P2P probe/push
    // that consumed the P2P ticket cannot block legitimate relay fallback.
    const relayTicket = this.#mintP2PTicket({
      transferId: `${transferId}_relay`,
      fromMachineId: fromMachine.machineId,
      toMachineId: toMachine.machineId,
      fileName,
      sizeBytes,
      sha256
    });

    const source = await this.#openRelaySourceStream(fromMachine, {
      ...(input.sourceChatId === undefined ? {} : { sourceChatId: input.sourceChatId }),
      sourcePath: input.sourcePath,
      expectedSizeBytes: sizeBytes,
      expectedSha256: sha256
    });

    let savedPath: string | null;
    let relayCompleted = false;
    try {
      savedPath = await this.#deliverRelayStreamToTarget(toMachine, {
        ticket: relayTicket,
        fromLabel: fromMachine.label,
        fileName,
        sizeBytes,
        sha256,
        stream: source.stream
      });
      relayCompleted = true;
    } finally {
      if (!relayCompleted) {
        source.abort();
      }
    }

    this.#recordTrafficBytes({ relayTransferBytes: sizeBytes });
    return this.#store.recordTransfer({
      transferId,
      fromMachineId: fromMachine.machineId,
      fromMachineLabel: fromMachine.label,
      toMachineId: toMachine.machineId,
      toMachineLabel: toMachine.label,
      fileName,
      sizeBytes,
      sha256,
      routeUsed: 'hub_relay',
      savedPath,
      status: 'completed',
      createdAt: this.#now().toISOString()
    });
  }

  async #openRelaySourceStream(
    fromMachine: { readonly machineId: string; readonly isSelf: boolean },
    input: {
      readonly sourceChatId?: string;
      readonly sourcePath: string;
      readonly expectedSizeBytes: number;
      readonly expectedSha256: string;
    }
  ): Promise<{ readonly stream: Readable; readonly abort: () => void }> {
    if (fromMachine.isSelf) {
      const opened = await openAuthorizedSourceStream(this.#localDeps, {
        ...(input.sourceChatId === undefined ? {} : { sourceChatId: input.sourceChatId }),
        sourcePath: input.sourcePath
      });
      if (!opened.ok) {
        throw new FederationError(opened.statusCode, opened.error, opened.message);
      }
      return {
        stream: opened.stream,
        abort: () => {
          opened.stream.destroy();
        }
      };
    }

    const session = this.#sessions.get(fromMachine.machineId);
    if (session === undefined || session.socket.destroyed) {
      throw new FederationError(503, 'machine_offline_readonly', MACHINE_OFFLINE_READONLY_MESSAGE);
    }

    const streamId = randomUUID();
    const pass = new PassThrough();
    session.pendingStreams.set(streamId, {
      onHead: () => undefined,
      onChunk: (chunk) => {
        pass.write(chunk);
      },
      onEnd: (errorMsg) => {
        if (errorMsg !== undefined) {
          pass.destroy(new FederationError(502, 'relay_source_failed', errorMsg));
        } else {
          pass.end();
        }
      }
    });

    const sent = writeFederationFrame(session.socket, {
      type: 'transfer_relay_pull',
      streamId,
      ...(input.sourceChatId === undefined ? {} : { sourceChatId: input.sourceChatId }),
      sourcePath: input.sourcePath,
      expectedSizeBytes: input.expectedSizeBytes,
      expectedSha256: input.expectedSha256
    });
    if (!sent) {
      session.pendingStreams.delete(streamId);
      pass.destroy();
      throw new FederationError(503, 'machine_offline_readonly', MACHINE_OFFLINE_READONLY_MESSAGE);
    }
    return {
      stream: pass,
      abort: () => {
        session.pendingStreams.delete(streamId);
        if (!session.socket.destroyed) {
          writeFederationFrame(session.socket, { type: 'http_abort', streamId });
        }
        if (!pass.destroyed) {
          pass.destroy();
        }
      }
    };
  }

  async #deliverRelayStreamToTarget(
    toMachine: { readonly machineId: string; readonly isSelf: boolean },
    input: {
      readonly ticket: string;
      readonly fromLabel: string;
      readonly fileName: string;
      readonly sizeBytes: number;
      readonly sha256: string;
      readonly stream: AsyncIterable<Uint8Array>;
    }
  ): Promise<string | null> {
    if (toMachine.isSelf) {
      const verified = this.verifyIncomingP2PTicket(input.ticket, true);
      if (!verified.ok) {
        throw new FederationError(verified.statusCode, verified.error, verified.message);
      }
      const received = await this.receiveP2PFile({
        ticket: verified.payload,
        fromLabel: input.fromLabel,
        stream: input.stream
      });
      if (!received.ok) {
        throw new FederationError(received.statusCode, received.error, received.message);
      }
      return received.savedPath;
    }

    const session = this.#sessions.get(toMachine.machineId);
    if (session === undefined || session.socket.destroyed) {
      throw new FederationError(503, 'machine_offline_readonly', MACHINE_OFFLINE_READONLY_MESSAGE);
    }

    const streamId = randomUUID();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const cleanupPending = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      session.pendingStreams.delete(streamId);
    };

    const resPromise = new Promise<{ readonly statusCode: number; readonly body: Buffer }>(
      (resolve, reject) => {
        let statusCode = 500;
        const chunks: Buffer[] = [];
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanupPending();
          writeFederationFrame(session.socket, { type: 'http_abort', streamId });
          reject(new FederationError(504, 'relay_target_timeout', 'Relay target timed out.'));
        }, 120_000);
        timer.unref?.();

        session.pendingStreams.set(streamId, {
          onHead: (head) => {
            statusCode = head.statusCode;
          },
          onChunk: (chunk) => {
            chunks.push(chunk);
          },
          onEnd: (errorMsg) => {
            if (settled) return;
            settled = true;
            cleanupPending();
            if (errorMsg !== undefined && chunks.length === 0) {
              reject(new FederationError(502, 'relay_target_failed', errorMsg));
              return;
            }
            resolve({ statusCode, body: Buffer.concat(chunks) });
          }
        });
      }
    );
    // Attach silent handler so early exit throws never trigger UnhandledPromiseRejection.
    resPromise.catch(() => undefined);

    const started = writeFederationFrame(session.socket, {
      type: 'http_req',
      streamId,
      method: 'PUT',
      path: '/api/federation/p2p-receive',
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(input.sizeBytes),
        'x-sidera-p2p-ticket': input.ticket,
        'x-filename': encodeURIComponent(input.fileName),
        'x-from-label': encodeURIComponent(input.fromLabel)
      },
      authMode: 'local_loopback',
      end: false
    });
    if (!started) {
      settled = true;
      cleanupPending();
      throw new FederationError(503, 'machine_offline_readonly', MACHINE_OFFLINE_READONLY_MESSAGE);
    }

    try {
      for await (const rawChunk of input.stream) {
        const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        if (buf.byteLength === 0) continue;
        if (
          !writeFederationFrame(
            session.socket,
            {
              type: 'http_req_chunk',
              streamId,
              payloadLength: buf.byteLength
            },
            buf
          )
        ) {
          throw new FederationError(503, 'machine_offline_readonly', MACHINE_OFFLINE_READONLY_MESSAGE);
        }
      }
      writeFederationFrame(session.socket, { type: 'http_req_end', streamId });
    } catch (error) {
      settled = true;
      cleanupPending();
      if (!session.socket.destroyed) {
        writeFederationFrame(session.socket, {
          type: 'http_req_end',
          streamId,
          error: error instanceof Error ? error.message : String(error)
        });
      }
      throw error;
    }

    const res = await resPromise;
    let parsed: { ok?: boolean; error?: string; message?: string; data?: { savedPath?: string } } | undefined;
    try {
      parsed = JSON.parse(res.body.toString('utf8')) as typeof parsed;
    } catch {
      parsed = undefined;
    }
    if (res.statusCode < 200 || res.statusCode >= 300 || parsed?.ok !== true) {
      throw new FederationError(
        res.statusCode >= 400 ? res.statusCode : 502,
        parsed?.error ?? 'relay_receive_failed',
        parsed?.message ?? 'Target machine rejected relayed transfer.'
      );
    }
    return typeof parsed.data?.savedPath === 'string' ? parsed.data.savedPath : null;
  }

  async transferFromBrowserStream(input: {
    readonly toMachineId: string;
    readonly rawFilenameHeader: string;
    readonly confirmRelay: boolean;
    readonly contentLength?: number;
    readonly authMode: FederatedAuthMode;
    readonly senderLabel: string;
    readonly stream: AsyncIterable<Uint8Array>;
  }): Promise<FederationTransferRecord> {
    let decodedFilename: string;
    try {
      decodedFilename = decodeURIComponent(input.rawFilenameHeader.trim());
    } catch {
      throw new FederationError(400, 'invalid_filename', 'X-Filename must be valid percent-encoded UTF-8.');
    }
    if (decodedFilename === '' || isTraversalFilename(decodedFilename)) {
      throw new FederationError(400, 'invalid_filename', 'X-Filename contains invalid path characters.');
    }
    const safeFilename = sanitizeInboxSegment(decodedFilename, 'upload.bin');

    const selfSettings = this.#localDeps.remoteAccess.getSettings();
    const toMachine = await this.#resolveMachineInfo(input.toMachineId);
    if (!toMachine.online) {
      throw new FederationError(503, 'machine_offline_readonly', MACHINE_OFFLINE_READONLY_MESSAGE);
    }

    const countsAgainstRelay = !toMachine.isSelf || input.authMode === 'paired_device';
    if (countsAgainstRelay && input.contentLength !== undefined) {
      this.#assertRelayQuotaAllows(input.contentLength, input.confirmRelay);
    }

    const stagingDir = path.join(path.resolve(this.#localDeps.dataDir), 'inbox', '.staging');
    mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
    const tempPath = path.join(stagingDir, `${randomUUID()}.tmp`);
    let tempFd: number | undefined;
    let ws: WriteStream | undefined;
    let streamFinished = false;
    let readStream: Readable | undefined;
    let sizeBytes = 0;
    const hash = createHash('sha256');

    try {
      tempFd = openSync(
        tempPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
        0o600
      );
      ws = createWriteStream('', { fd: tempFd, autoClose: true });
      tempFd = undefined;
      const traffic = this.getTraffic();
      const maxAllowedBytes = countsAgainstRelay
        ? input.confirmRelay
          ? Math.max(0, traffic.hardMonthlyLimitBytes - traffic.relayTotalBytes)
          : Math.min(
              traffic.softSingleLimitBytes,
              Math.max(0, traffic.hardMonthlyLimitBytes - traffic.relayTotalBytes)
            )
        : Number.MAX_SAFE_INTEGER;

      for await (const rawChunk of input.stream) {
        const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        sizeBytes += buf.byteLength;
        if (countsAgainstRelay && sizeBytes > maxAllowedBytes) {
          this.#assertRelayQuotaAllows(sizeBytes, input.confirmRelay);
        }
        hash.update(buf);
        await writeStreamChunk(ws, buf);
      }
      await finishWriteStream(ws);
      streamFinished = true;

      const sha256 = hash.digest('hex');
      if (countsAgainstRelay) {
        this.#assertRelayQuotaAllows(sizeBytes, input.confirmRelay);
      }

      const transferId = `trf_${randomBytes(12).toString('hex')}`;
      const ticket = this.#mintP2PTicket({
        transferId,
        fromMachineId: selfSettings.machineId,
        toMachineId: toMachine.machineId,
        fileName: safeFilename,
        sizeBytes,
        sha256
      });

      readStream = createReadStream(tempPath, { highWaterMark: 64 * 1024 });
      const savedPath = await this.#deliverRelayStreamToTarget(toMachine, {
        ticket,
        fromLabel: input.senderLabel,
        fileName: safeFilename,
        sizeBytes,
        sha256,
        stream: readStream
      });

      const routeUsed: TransferRouteUsed = 'hub_relay';
      if (countsAgainstRelay) {
        this.#recordTrafficBytes({ relayTransferBytes: sizeBytes });
      }
      return this.#store.recordTransfer({
        transferId,
        fromMachineId: selfSettings.machineId,
        fromMachineLabel: input.senderLabel,
        toMachineId: toMachine.machineId,
        toMachineLabel: toMachine.label,
        fileName: safeFilename,
        sizeBytes,
        sha256,
        routeUsed,
        savedPath,
        status: 'completed',
        createdAt: this.#now().toISOString()
      });
    } finally {
      if (readStream !== undefined && !readStream.destroyed) {
        readStream.destroy();
      }
      if (ws !== undefined && !streamFinished && !ws.destroyed) {
        ws.destroy();
      }
      if (tempFd !== undefined) {
        try {
          closeSync(tempFd);
        } catch {
          // Ignore close failure.
        }
      }
      try {
        if (existsSync(tempPath)) unlinkSync(tempPath);
      } catch {
        // Ignore staging cleanup failure.
      }
    }
  }

  listTransfers(limit?: number): readonly FederationTransferRecord[] {
    return this.#store.listTransfers(limit);
  }

  async syncCatalog(input: {
    readonly fromMachineId: string;
    readonly toMachineId: string;
    readonly skillIds?: readonly string[];
    readonly roleIds?: readonly string[];
  }): Promise<{
    readonly syncedSkills: number;
    readonly syncedRoles: number;
    readonly warnings: readonly string[];
  }> {
    if (input.fromMachineId === input.toMachineId) {
      throw new FederationError(
        400,
        'invalid_request',
        'fromMachineId and toMachineId must be different.'
      );
    }
    const skillIds = input.skillIds ?? [];
    const roleIds = input.roleIds ?? [];
    if (skillIds.length === 0 && roleIds.length === 0) {
      throw new FederationError(
        400,
        'invalid_request',
        'Provide at least one skillId or roleId to synchronize.'
      );
    }

    const fromMachine = await this.#resolveMachineInfo(input.fromMachineId);
    const toMachine = await this.#resolveMachineInfo(input.toMachineId);
    if (!fromMachine.online || !toMachine.online) {
      throw new FederationError(503, 'machine_offline_readonly', MACHINE_OFFLINE_READONLY_MESSAGE);
    }

    let bundle: PortableCatalogBundle;
    if (fromMachine.isSelf) {
      const exported = await exportPortableCatalogBundle(this.#localDeps, { skillIds, roleIds });
      if (!exported.ok) {
        throw new FederationError(exported.statusCode, exported.error, exported.message);
      }
      bundle = exported.bundle;
    } else {
      const rpcRes = await this.#sendRpc(fromMachine.machineId, (rpcId) => ({
        type: 'catalog_export',
        rpcId,
        skillIds,
        roleIds
      }));
      if (rpcRes.type !== 'catalog_export_res') {
        throw new FederationError(502, 'unexpected_rpc_response', 'Unexpected catalog_export response.');
      }
      if (!rpcRes.ok) {
        throw new FederationError(rpcRes.statusCode, rpcRes.error, rpcRes.message);
      }
      bundle = rpcRes.bundle;
    }

    if (toMachine.isSelf) {
      const imported = await importPortableCatalogBundle(this.#localDeps, bundle);
      if (!imported.ok) {
        throw new FederationError(imported.statusCode, imported.error, imported.message);
      }
      return {
        syncedSkills: imported.syncedSkills,
        syncedRoles: imported.syncedRoles,
        warnings: imported.warnings
      };
    }

    const importRes = await this.#sendRpc(toMachine.machineId, (rpcId) => ({
      type: 'catalog_import',
      rpcId,
      bundle
    }));
    if (importRes.type !== 'catalog_import_res') {
      throw new FederationError(502, 'unexpected_rpc_response', 'Unexpected catalog_import response.');
    }
    if (!importRes.ok) {
      throw new FederationError(importRes.statusCode, importRes.error, importRes.message);
    }
    return {
      syncedSkills: importRes.syncedSkills,
      syncedRoles: importRes.syncedRoles,
      warnings: importRes.warnings
    };
  }

  async proxyMachineRequest(
    request: FastifyRequest,
    reply: FastifyReply,
    machineId: string,
    wildcardPath: string
  ): Promise<unknown> {
    const rawRequestPath = request.url.split('?', 1)[0] ?? '';
    const rawPathOnly = wildcardPath.split('?', 1)[0] ?? '';
    const cleanStar = rawPathOnly.replace(/^\/+/, '');
    const decodedSegments = [
      ...rawRequestPath.split('/').filter((s) => s !== ''),
      ...cleanStar.split('/').filter((s) => s !== '')
    ].map((seg) => safeDecodeUriComponent(seg));
    if (decodedSegments.some((seg) => seg === null || seg === '..' || seg === '.')) {
      return reply.code(400).send({
        error: 'invalid_request',
        message: 'Nested or invalid federation proxy path is disallowed.'
      });
    }

    const queryIdx = request.url.indexOf('?');
    const queryStr = queryIdx >= 0 ? request.url.slice(queryIdx) : '';
    const targetPath = `/api/${cleanStar}${queryStr}`;

    let parsedTarget: URL;
    try {
      parsedTarget = new URL(targetPath, 'http://127.0.0.1');
    } catch {
      return reply.code(400).send({ error: 'invalid_request', message: 'Invalid proxied path.' });
    }
    if (!parsedTarget.pathname.startsWith('/api/') || parsedTarget.pathname.startsWith('/api/m/')) {
      return reply.code(400).send({
        error: 'invalid_request',
        message: 'Nested or invalid federation proxy path is disallowed.'
      });
    }
    const canonicalTargetPath = `${parsedTarget.pathname}${parsedTarget.search}`;

    const selfSettings = this.#localDeps.remoteAccess.getSettings();
    const authCtx = getRequestAccessContext(request);
    const authMode: FederatedAuthMode =
      authCtx?.authMode === 'paired_device' ? 'paired_device' : 'local_loopback';

    if (machineId === selfSettings.machineId) {
      return this.#forwardToSelf(request, reply, canonicalTargetPath, authMode);
    }

    const machine = this.#store.getMachine(machineId);
    if (machine === null || machine.revokedAt !== null) {
      return reply.code(404).send({
        error: 'machine_not_found',
        message: `Machine '${machineId}' was not found.`
      });
    }

    const session = this.#sessions.get(machineId);
    if (session === undefined || session.socket.destroyed) {
      return this.#serveOfflineSnapshot(request, reply, machineId, parsedTarget);
    }

    // Check monthly relay API quota before forwarding.
    const traffic = this.getTraffic();
    if (traffic.relayTotalBytes >= traffic.hardMonthlyLimitBytes) {
      return reply.code(429).send({
        error: 'monthly_relay_quota_exceeded',
        message: MONTHLY_RELAY_QUOTA_EXCEEDED_MESSAGE
      });
    }

    return this.#forwardToTunnelSession(request, reply, session, canonicalTargetPath, authMode);
  }

  async #forwardToSelf(
    request: FastifyRequest,
    reply: FastifyReply,
    targetPath: string,
    authMode: FederatedAuthMode
  ): Promise<unknown> {
    const headers = sanitizeTunnelHeaders(request.headers);
    const payload = this.#serializeRequestPayload(request);
    const forwarded = await injectLocalForward(this.#localDeps, {
      method: request.method,
      path: targetPath,
      headers,
      authMode,
      ...(payload !== undefined ? { payload } : {})
    });

    if (forwarded.isSse) {
      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(forwarded.statusCode, {
        ...forwarded.headers,
        'cache-control': 'no-cache, no-store, no-transform',
        connection: 'keep-alive'
      });
      raw.flushHeaders?.();
      let closed = false;
      let untrackRemote: () => void = () => undefined;
      const cleanup = (): void => {
        if (closed) return;
        closed = true;
        untrackRemote();
        forwarded.abort();
        if (!raw.writableEnded) {
          raw.end();
        }
      };
      untrackRemote = trackRemoteDeviceStream(request, cleanup);
      reply.raw.once('close', cleanup);
      request.raw.once('aborted', cleanup);

      forwarded.stream.on('data', (chunk: Buffer | string) => {
        if (!closed && !raw.writableEnded) {
          raw.write(chunk);
        }
      });
      forwarded.stream.once('end', cleanup);
      forwarded.stream.once('error', cleanup);
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of forwarded.stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const bodyBuf = Buffer.concat(chunks);
    reply.code(forwarded.statusCode);
    for (const [k, v] of Object.entries(forwarded.headers)) {
      reply.header(k, v);
    }
    return reply.send(bodyBuf);
  }

  #serializeRequestPayload(request: FastifyRequest): Buffer | PassThrough | undefined {
    const body = request.body;
    if (body === undefined || request.method === 'GET' || request.method === 'HEAD') {
      return undefined;
    }
    if (Buffer.isBuffer(body)) return body;
    if (typeof (body as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function') {
      const pass = new PassThrough();
      void (async () => {
        try {
          for await (const chunk of body as AsyncIterable<Uint8Array>) {
            pass.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          pass.end();
        } catch (err) {
          pass.destroy(err instanceof Error ? err : new Error(String(err)));
        }
      })();
      return pass;
    }
    return Buffer.from(JSON.stringify(body), 'utf8');
  }

  async #forwardToTunnelSession(
    request: FastifyRequest,
    reply: FastifyReply,
    session: ActiveTunnelSession,
    targetPath: string,
    authMode: FederatedAuthMode
  ): Promise<unknown> {
    const headers = sanitizeTunnelHeaders(request.headers);
    const payloadOrStream = this.#serializeRequestPayload(request);
    const isStreamPayload =
      payloadOrStream !== undefined && !Buffer.isBuffer(payloadOrStream);
    const initialBuffer = Buffer.isBuffer(payloadOrStream) ? payloadOrStream : undefined;
    if (initialBuffer !== undefined) {
      this.#recordTrafficBytes({ relayApiBytes: initialBuffer.byteLength });
    }

    const streamId = randomUUID();

    return new Promise<unknown>((resolve) => {
      let hijacked = false;
      let resolved = false;
      let sseDoneResolve: (() => void) | undefined;
      let untrackRemote: () => void = () => undefined;
      const responseChunks: Buffer[] = [];
      let headMeta: Extract<FederationFrame, { type: 'http_res_head' }> | undefined;
      let abortedByClient = false;

      const onReplyClose = (): void => {
        if (!reply.raw.writableFinished && (headMeta?.isSse || !resolved)) {
          cleanupSse();
        }
      };

      const finishNonSse = (status: number, hdrs: Record<string, string | string[]>, buf: Buffer): void => {
        if (resolved) return;
        resolved = true;
        clearTimeout(headTimer);
        reply.raw.off('close', onReplyClose);
        request.raw.off('aborted', cleanupSse);
        reply.code(status);
        for (const [k, v] of Object.entries(hdrs)) {
          reply.header(k, v);
        }
        resolve(reply.send(buf));
      };

      const cleanupSse = (): void => {
        if (abortedByClient) return;
        abortedByClient = true;
        untrackRemote();
        reply.raw.off('close', onReplyClose);
        request.raw.off('aborted', cleanupSse);
        session.pendingStreams.delete(streamId);
        writeFederationFrame(session.socket, { type: 'http_abort', streamId });
        if (hijacked && !reply.raw.writableEnded) {
          reply.raw.end();
        }
        sseDoneResolve?.();
        if (!resolved) {
          resolved = true;
          resolve(undefined);
        }
      };

      const headTimer = setTimeout(() => {
        if (headMeta === undefined && !abortedByClient) {
          session.pendingStreams.delete(streamId);
          writeFederationFrame(session.socket, { type: 'http_abort', streamId });
          finishNonSse(
            504,
            { 'content-type': 'application/json' },
            Buffer.from(
              JSON.stringify({
                error: 'federation_gateway_timeout',
                message: 'Remote machine response timed out.'
              }),
              'utf8'
            )
          );
        }
      }, TUNNEL_HTTP_HEAD_TIMEOUT_MS);
      headTimer.unref?.();

      reply.raw.on('close', onReplyClose);
      request.raw.on('aborted', cleanupSse);

      session.pendingStreams.set(streamId, {
        onHead: (head) => {
          clearTimeout(headTimer);
          headMeta = head;
          if (abortedByClient) {
            writeFederationFrame(session.socket, { type: 'http_abort', streamId });
            session.pendingStreams.delete(streamId);
            return;
          }
          if (head.isSse) {
            hijacked = true;
            reply.hijack();
            const raw = reply.raw;
            raw.writeHead(head.statusCode, {
              ...head.headers,
              'cache-control': 'no-cache, no-store, no-transform',
              connection: 'keep-alive'
            });
            raw.flushHeaders?.();
            untrackRemote = trackRemoteDeviceStream(request, cleanupSse);
            const sseDone = new Promise<void>((resSse) => {
              sseDoneResolve = resSse;
            });
            if (!resolved) {
              resolved = true;
              resolve(sseDone);
            }
          }
        },
        onChunk: (chunk) => {
          if (abortedByClient) return;
          this.#recordTrafficBytes({ relayApiBytes: chunk.byteLength });
          if (hijacked) {
            if (!reply.raw.writableEnded) {
              reply.raw.write(chunk);
            }
            return;
          }
          responseChunks.push(chunk);
        },
        onEnd: (errorMsg) => {
          clearTimeout(headTimer);
          if (hijacked) {
            untrackRemote();
            if (!reply.raw.writableEnded) {
              reply.raw.end();
            }
            sseDoneResolve?.();
            return;
          }
          if (headMeta === undefined) {
            finishNonSse(
              503,
              { 'content-type': 'application/json' },
              Buffer.from(
                JSON.stringify({
                  error: 'machine_offline_readonly',
                  message: errorMsg ?? MACHINE_OFFLINE_READONLY_MESSAGE
                }),
                'utf8'
              )
            );
            return;
          }
          finishNonSse(headMeta.statusCode, headMeta.headers, Buffer.concat(responseChunks));
        }
      });

      const sent = writeFederationFrame(
        session.socket,
        {
          type: 'http_req',
          streamId,
          method: request.method,
          path: targetPath,
          headers,
          authMode,
          end: !isStreamPayload
        },
        initialBuffer
      );
      if (!sent) {
        clearTimeout(headTimer);
        session.pendingStreams.delete(streamId);
        finishNonSse(
          503,
          { 'content-type': 'application/json' },
          Buffer.from(
            JSON.stringify({
              error: 'machine_offline_readonly',
              message: MACHINE_OFFLINE_READONLY_MESSAGE
            }),
            'utf8'
          )
        );
        return;
      }

      if (isStreamPayload && payloadOrStream !== undefined) {
        void (async () => {
          try {
            for await (const chunk of payloadOrStream as AsyncIterable<Uint8Array>) {
              if (abortedByClient) break;
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              if (buf.byteLength === 0) continue;
              this.#recordTrafficBytes({ relayApiBytes: buf.byteLength });
              if (
                !writeFederationFrame(
                  session.socket,
                  {
                    type: 'http_req_chunk',
                    streamId,
                    payloadLength: buf.byteLength
                  },
                  buf
                )
              ) {
                break;
              }
            }
            writeFederationFrame(session.socket, { type: 'http_req_end', streamId });
          } catch (error) {
            writeFederationFrame(session.socket, {
              type: 'http_req_end',
              streamId,
              error: error instanceof Error ? error.message : String(error)
            });
          }
        })();
      }
    });
  }

  async #serveOfflineSnapshot(
    request: FastifyRequest,
    reply: FastifyReply,
    machineId: string,
    parsedTarget: URL
  ): Promise<unknown> {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return reply.code(503).send({
        error: 'machine_offline_readonly',
        message: MACHINE_OFFLINE_READONLY_MESSAGE
      });
    }

    const snapRecord = this.#store.getSnapshot(machineId);
    if (snapRecord === null) {
      return reply.code(503).send({
        error: 'machine_offline_readonly',
        message: MACHINE_OFFLINE_READONLY_MESSAGE
      });
    }

    const payload = this.#projectSnapshotRoute(snapRecord.snapshot, parsedTarget);
    if (payload === null) {
      return reply.code(503).send({
        error: 'machine_offline_readonly',
        message: MACHINE_OFFLINE_READONLY_MESSAGE
      });
    }
    if ('badRequest' in payload) {
      return reply.code(400).send({
        error: payload.error,
        message: payload.message
      });
    }
    if ('notFound' in payload) {
      return reply.code(404).send({
        error: payload.error,
        message: payload.message
      });
    }

    reply.header('X-Sidera-Machine-Offline', 'snapshot');
    reply.header('X-Sidera-Snapshot-At', snapRecord.updatedAt);
    reply.header('Cache-Control', 'no-store');
    return payload.body;
  }

  #resolveSnapshotChat(
    snapshot: FederationMachineSnapshot,
    rawEncodedChatId: string
  ):
    | { readonly chat: { readonly chatId: string; readonly directory?: string } }
    | { readonly badRequest: true; readonly error: string; readonly message: string }
    | { readonly notFound: true; readonly error: string; readonly message: string } {
    const chatId = safeDecodeUriComponent(rawEncodedChatId);
    if (chatId === null) {
      return {
        badRequest: true,
        error: 'invalid_request',
        message: 'Invalid percent-encoded chatId in path.'
      };
    }
    const found = snapshot.chats.find((c) => (c as { chatId?: string }).chatId === chatId) as
      | { readonly chatId: string; readonly directory?: string }
      | undefined;
    if (found === undefined) {
      return { notFound: true, error: 'chat_not_found', message: 'Chat not found in snapshot.' };
    }
    return { chat: found };
  }

  #projectSnapshotRoute(
    snapshot: FederationMachineSnapshot,
    url: URL
  ):
    | { readonly body: unknown }
    | { readonly badRequest: true; readonly error: string; readonly message: string }
    | { readonly notFound: true; readonly error: string; readonly message: string }
    | null {
    const pathname = url.pathname;
    const includeArchived =
      url.searchParams.get('includeArchived') === '1' ||
      url.searchParams.get('includeArchived') === 'true';

    if (pathname === '/api/chats') {
      const items = includeArchived
        ? snapshot.chats
        : snapshot.chats.filter((c) => (c as { status?: string }).status !== 'archived');
      return { body: { data: items } };
    }

    const chatSingleMatch = /^\/api\/chats\/([^/]+)$/.exec(pathname);
    if (chatSingleMatch !== null) {
      const resolved = this.#resolveSnapshotChat(snapshot, chatSingleMatch[1]!);
      if (!('chat' in resolved)) return resolved;
      return { body: { data: resolved.chat } };
    }

    const chatRecordsMatch = /^\/api\/chats\/([^/]+)\/records$/.exec(pathname);
    if (chatRecordsMatch !== null) {
      const resolved = this.#resolveSnapshotChat(snapshot, chatRecordsMatch[1]!);
      if (!('chat' in resolved)) return resolved;
      const chatId = resolved.chat.chatId;
      const after = Number(url.searchParams.get('after') ?? '0') || 0;
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? '200') || 200, 1), 500);
      const allRecords = (snapshot.recordsByChatId[chatId] ?? []) as Array<{ sequence: number }>;
      const filtered = allRecords.filter((r) => typeof r.sequence === 'number' && r.sequence > after);
      const sliced = filtered.slice(0, limit);
      const nextSequence = sliced.length > 0 ? sliced[sliced.length - 1]!.sequence : after;
      return {
        body: {
          data: {
            records: sliced,
            nextSequence,
            hasMore: filtered.length > limit
          }
        }
      };
    }

    const chatEmptyListMatch = /^\/api\/chats\/([^/]+)\/(inputs|attachments)$/.exec(pathname);
    if (chatEmptyListMatch !== null) {
      const resolved = this.#resolveSnapshotChat(snapshot, chatEmptyListMatch[1]!);
      if (!('chat' in resolved)) return resolved;
      return { body: { data: [] } };
    }

    const chatWorkspaceMatch = /^\/api\/chats\/([^/]+)\/workspace$/.exec(pathname);
    if (chatWorkspaceMatch !== null) {
      const resolved = this.#resolveSnapshotChat(snapshot, chatWorkspaceMatch[1]!);
      if (!('chat' in resolved)) return resolved;
      const found = resolved.chat;
      const cached = snapshot.workspacesByChatId?.[found.chatId];
      return {
        body: {
          data: cached ?? {
            chatId: found.chatId,
            status: found.directory ? 'ready' : 'no_directory',
            workspaceDirectory: found.directory ?? null,
            directoryName: found.directory ? path.basename(found.directory) : null,
            projectContextAuthorized: false,
            isGitRepo: false,
            git: null
          }
        }
      };
    }

    const chatContextMatch = /^\/api\/chats\/([^/]+)\/project-context$/.exec(pathname);
    if (chatContextMatch !== null) {
      const resolved = this.#resolveSnapshotChat(snapshot, chatContextMatch[1]!);
      if (!('chat' in resolved)) return resolved;
      const found = resolved.chat;
      return {
        body: {
          data: {
            chatId: found.chatId,
            authorized: false,
            ...(found.directory === undefined ? {} : { directory: found.directory })
          }
        }
      };
    }

    if (pathname === '/api/roles') {
      const items = includeArchived
        ? snapshot.roles
        : snapshot.roles.filter((r) => !(r as { archived?: boolean }).archived);
      return { body: { data: items } };
    }
    if (pathname === '/api/runtime-configs') {
      const items = includeArchived
        ? snapshot.configs
        : snapshot.configs.filter((c) => !(c as { archived?: boolean }).archived);
      return { body: { data: items } };
    }
    if (pathname === '/api/runtimes') {
      return {
        body: {
          data: snapshot.runtimes.data,
          preferences: snapshot.runtimes.preferences
        }
      };
    }
    if (pathname === '/api/resources') {
      const items = includeArchived
        ? snapshot.resources
        : snapshot.resources.filter((r) => !(r as { archived?: boolean }).archived);
      return { body: { data: items } };
    }
    if (pathname === '/api/credentials') {
      return { body: { data: [] } };
    }
    if (pathname === '/api/memory-connections') {
      return { body: { data: snapshot.memoryConnections ?? [] } };
    }
    if (pathname === '/api/local-apps') {
      return { body: { data: { apps: [] } } };
    }
    if (pathname === '/api/task-space/summaries') {
      return { body: { ok: true, data: snapshot.taskSpaceSummaries } };
    }
    if (pathname === '/api/task-space/board') {
      const requestedProject = url.searchParams.get('project');
      const boardKey =
        requestedProject ?? Object.keys(snapshot.taskSpaceBoards)[0] ?? undefined;
      if (boardKey === undefined || snapshot.taskSpaceBoards[boardKey] === undefined) {
        return {
          notFound: true,
          error: 'task_space_not_found',
          message: 'Task space board not found in snapshot.'
        };
      }
      return { body: { ok: true, data: snapshot.taskSpaceBoards[boardKey] } };
    }
    if (pathname === '/api/cli/worktrees/peer-bindings') {
      return { body: { ok: true, data: { bindings: snapshot.peerBindings } } };
    }
    if (pathname === '/api/cli/orchestration/inbox') {
      const chatId = url.searchParams.get('chatId') ?? '';
      return {
        body: {
          ok: true,
          data: {
            chatId,
            pendingCount: 0,
            entries: [],
            humanPresence: { active: false, expiresAt: null }
          }
        }
      };
    }

    return null;
  }

  async pushSelfSnapshot(): Promise<void> {
    if (this.#closing) return;
    const snapshot = await collectMachineSnapshot(this.#localDeps);
    const selfId = this.#localDeps.remoteAccess.getSettings().machineId;
    const raw = JSON.stringify(snapshot);
    this.#store.saveSnapshot({
      machineId: selfId,
      snapshotJson: raw,
      byteSize: Buffer.byteLength(raw, 'utf8'),
      updatedAt: this.#now().toISOString()
    });
  }

  close(): void {
    this.#closing = true;
    this.#uplink.close();
    for (const session of [...this.#sessions.values()]) {
      this.#closeSession(session, 'Server shutting down.');
    }
    this.#consumedTicketIds.clear();
    this.#inFlightTicketIds.clear();
  }
}
