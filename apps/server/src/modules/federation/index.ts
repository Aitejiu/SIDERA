import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { readJsonFile, writeJsonAtomic0600 } from '../../shared/atomic-json.js';
import {
  asRecord,
  badRequest,
  conflict,
  forbidden,
  HttpError,
  notFound,
  optionalRecord
} from '../../shared/http-errors.js';
import {
  computeFederationAssetHash,
  isFederationHostActionPath,
  isFederationProxyForbiddenPath,
  normalizeFederationEndpoints,
  type FederationBridgePort,
  type FederationCatalogAsset,
  type FederationCatalogMatrix,
  type FederationCatalogMatrixEntry,
  type FederationCatalogPort,
  type FederationChatSummary,
  type FederationDistributeItemResult,
  type FederationDistributeResponse,
  type FederationDistributeTargetResult,
  type FederationEndpoint,
  type FederationEndpointKind,
  type FederationMachineIdentity,
  type FederationMachineSnapshot,
  type FederationMachineStatus,
  type FederationMachineSummary,
  type FederationPanoramaMachine,
  type FederationPanoramaResponse,
  type FederationPeerAccess,
  type FederationProxyRequest,
  type FederationProxyResponse,
  type FederationRegisterPeerInput,
  type FederationRuntimeInfo,
  type FederationStatusResponse
} from '../../shared/federation-ports.js';
import { requestBaseUrl, TunnelConnection } from './tunnel.js';
import { isUiClientRequest, wrapUiData } from '../../shared/ui-events.js';
import type { TransferChatLookupPort } from '../../shared/peer-transfer-ports.js';
import type { AllowedWorkspaceRootsPort } from '../../shared/allowed-roots.js';

export interface FederationModuleOptions {
  readonly dataDir: string;
  readonly catalogPort: FederationCatalogPort;
  readonly getBaseUrl: () => string;
  readonly getListenHost?: () => string;
  readonly networkInterfacesProvider?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  readonly machineLabel?: string;
  readonly chatLookup?: TransferChatLookupPort;
  readonly allowedRoots?: AllowedWorkspaceRootsPort;
}

export interface FederationModule extends FederationBridgePort {
  readonly name: 'federation';
  register(app: FastifyInstance): void;
  attachUpgrade(server: import('node:http').Server): void;
  authenticatePeerRequest(request: FastifyRequest): string | null;
  getPanorama(): Promise<FederationPanoramaResponse>;
  dispose(): void;
}

interface PersistedPeer {
  machineId: string;
  label: string;
  alias?: string;
  hostname: string;
  platform: string;
  endpoints: readonly FederationEndpoint[];
  peerToken: string;
  lastSeenAt?: string;
  latencyMs?: number | null;
  lastSnapshot?: FederationMachineSnapshot;
  source?: string;
}

interface FederationUplinkState {
  readonly configured: boolean;
  readonly enabled: boolean;
  readonly connected: boolean;
  readonly hubUrl: string | null;
  readonly hubMachineId: string | null;
  readonly hubMachineLabel: string | null;
  readonly lastConnectedAt: string | null;
  readonly lastError: string | null;
}

interface FederationOutboxItem {
  readonly itemId: string;
  readonly machineId: string;
  readonly kind: 'chat_message' | 'demand_create';
  readonly payload: Record<string, unknown>;
  readonly status: 'queued' | 'delivered' | 'failed';
  readonly errorMessage?: string | null;
  readonly createdAt: string;
  readonly deliveredAt?: string | null;
}

interface FederationTransferRecord {
  readonly transferId: string;
  readonly fromMachineId: string;
  readonly fromMachineLabel: string;
  readonly toMachineId: string;
  readonly toMachineLabel: string;
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly routeUsed: string;
  readonly savedPath?: string | null;
  readonly status: string;
  readonly createdAt: string;
}

interface FederationEnrollmentRecord {
  readonly enrollmentId: string;
  readonly enrollmentToken: string;
  readonly expiresAt: string;
  readonly ttlSeconds: number;
}

interface PersistedFederationFile {
  readonly version: 1;
  readonly self: {
    readonly machineId: string;
    readonly label: string;
    readonly alias?: string;
    readonly hostname: string;
    readonly platform: string;
  };
  readonly peers: PersistedPeer[];
  readonly uplink?: FederationUplinkState;
  readonly traffic?: {
    readonly monthKey: string;
    readonly relayApiBytes: number;
    readonly relayTransferBytes: number;
    readonly p2pTransferBytes: number;
  };
  readonly trafficLimits?: {
    readonly softSingleLimitBytes: number;
    readonly hardMonthlyLimitBytes: number;
  };
  readonly outbox?: FederationOutboxItem[];
  readonly transfers?: FederationTransferRecord[];
  readonly enrollments?: FederationEnrollmentRecord[];
}

interface RuntimePeer extends PersistedPeer {
  online: boolean;
  connectionKind: 'direct' | 'tunnel' | 'snapshot' | 'offline';
}

const MAX_SUMMARY_BYTES = 12 * 1024 * 1024;
const PEER_SUMMARY_TIMEOUT_MS = 1100;
const TUNNEL_CONNECT_TIMEOUT_MS = 900;
const TUNNEL_KEEPALIVE_MS = 15_000;
const TUNNEL_RECONNECT_INTERVAL_MS = 15_000;
const DIRECT_PROBE_CAP_MS = 2500;

function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function tokenMatches(storedToken: string, candidateToken: string): boolean {
  const stored = sha256Buffer(storedToken);
  const candidate = sha256Buffer(candidateToken);
  return stored.length === candidate.length && timingSafeEqual(stored, candidate);
}

function sanitizeMachineId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!/^[A-Za-z0-9_.:-]{3,128}$/.test(trimmed)) return '';
  return trimmed;
}

function sanitizePeerToken(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (trimmed.length < 16 || trimmed.length > 512) return '';
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) return '';
  return trimmed;
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function classifyIpv4(host: string): FederationEndpointKind {
  const parts = host.split('.').map((part) => Number(part));
  if (
    parts.length === 4 &&
    parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)
  ) {
    if (parts[0] === 100 && (parts[1] ?? 0) >= 64 && (parts[1] ?? 0) <= 127) {
      return 'overlay_ip';
    }
    if (
      parts[0] === 10 ||
      (parts[0] === 172 && (parts[1] ?? 0) >= 16 && (parts[1] ?? 0) <= 31) ||
      (parts[0] === 192 && parts[1] === 168)
    ) {
      return 'lan';
    }
    if (parts[0] === 127) return 'loopback';
    return 'public';
  }
  return 'lan';
}

function parseUrlPort(baseUrl: string): number {
  try {
    const parsed = new URL(baseUrl);
    if (parsed.port) {
      const port = Number(parsed.port);
      if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
    }
    if (parsed.protocol === 'https:') return 443;
    if (parsed.protocol === 'http:') return 80;
  } catch {
    // Fall through to default port.
  }
  return 4520;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1' || lower === '[::1]';
}

function readStreamText(stream: Readable, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    stream.on('data', (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > maxBytes) {
        stream.destroy();
        reject(new Error('Peer summary response exceeded size limit'));
        return;
      }
      chunks.push(buffer);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', reject);
  });
}

function normalizeChatArray(raw: unknown): FederationChatSummary[] {
  if (!Array.isArray(raw)) return [];
  const result: FederationChatSummary[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const id = typeof record.id === 'string' ? record.id : typeof record.sessionId === 'string' ? record.sessionId : '';
    if (id.length === 0) continue;
    result.push({
      id,
      sessionId: typeof record.sessionId === 'string' ? record.sessionId : id,
      title: typeof record.title === 'string' ? record.title : '未命名对话',
      pinned: record.pinned === true,
      archived: record.archived === true,
      createdAt: typeof record.createdAt === 'string' ? record.createdAt : new Date(0).toISOString(),
      updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : new Date(0).toISOString(),
      runtimeId: typeof record.runtimeId === 'string' ? record.runtimeId : 'claude',
      cwd: typeof record.cwd === 'string' ? record.cwd : null,
      workspaceCwd: typeof record.workspaceCwd === 'string' ? record.workspaceCwd : typeof record.cwd === 'string' ? record.cwd : null,
      ...(typeof record.profileId === 'string' ? { profileId: record.profileId } : {}),
      ...(typeof record.baseProfileId === 'string' || record.baseProfileId === null
        ? { baseProfileId: record.baseProfileId as string | null }
        : {}),
      ...(typeof record.permissionMode === 'string' || record.permissionMode === null
        ? { permissionMode: record.permissionMode as string | null }
        : {}),
      model: typeof record.model === 'string' ? record.model : null,
      effort: typeof record.effort === 'string' ? record.effort : null,
      turnCount: typeof record.turnCount === 'number' ? record.turnCount : 0,
      running: record.running === true,
      status: record.running === true || record.status === 'running' ? 'running' : 'idle',
      parentChatId: typeof record.parentChatId === 'string' ? record.parentChatId : null,
      spaceId: typeof record.spaceId === 'string' ? record.spaceId : null,
      demandId: typeof record.demandId === 'string' ? record.demandId : null,
      subtopicId: typeof record.subtopicId === 'string' ? record.subtopicId : null,
      subtopic: typeof record.subtopic === 'string' ? record.subtopic : null,
      branch: typeof record.branch === 'string' ? record.branch : null,
      worktreePath: typeof record.worktreePath === 'string' ? record.worktreePath : null,
      repoRoot: typeof record.repoRoot === 'string' ? record.repoRoot : null,
      isWorktree: record.isWorktree === true,
      roleKind: typeof record.roleKind === 'string' ? record.roleKind : null,
      unbound: record.unbound === true
    });
  }
  return result;
}

function normalizeRuntimeArray(raw: unknown): FederationRuntimeInfo[] {
  if (!Array.isArray(raw)) return [];
  const result: FederationRuntimeInfo[] = [];
  for (const entry of raw) {
    if (typeof entry === 'string') {
      result.push({ id: entry, installed: true });
      continue;
    }
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.id !== 'string' || record.id.length === 0) continue;
    result.push({
      id: record.id,
      ...(typeof record.label === 'string' ? { label: record.label } : {}),
      installed: record.installed !== false,
      ...(typeof record.version === 'string' ? { version: record.version } : {}),
      ...(typeof record.healthy === 'boolean' ? { healthy: record.healthy } : {}),
      ...(record.issueReason === null || typeof record.issueReason === 'string'
        ? { issueReason: record.issueReason }
        : {})
    });
  }
  return result;
}

function normalizeAsset(raw: unknown, expectedKind?: 'role' | 'skill'): FederationCatalogAsset | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const kind = record.kind === 'role' || record.kind === 'skill' ? record.kind : expectedKind;
  if (!kind) return null;
  const id = typeof record.id === 'string' ? record.id.trim() : '';
  if (id.length === 0) return null;
  if (kind === 'role') {
    const roleRaw = record.role;
    if (typeof roleRaw !== 'object' || roleRaw === null || Array.isArray(roleRaw)) return null;
    const roleRecord = roleRaw as Record<string, unknown>;
    const roleId = typeof roleRecord.id === 'string' ? roleRecord.id : id;
    const role = {
      ...roleRecord,
      id: roleId,
      name: typeof roleRecord.name === 'string' ? roleRecord.name : roleId,
      description: typeof roleRecord.description === 'string' ? roleRecord.description : '',
      skillSlugs: Array.isArray(roleRecord.skillSlugs)
        ? roleRecord.skillSlugs.filter((entry): entry is string => typeof entry === 'string')
        : [],
      mcpServerNames: Array.isArray(roleRecord.mcpServerNames)
        ? roleRecord.mcpServerNames.filter((entry): entry is string => typeof entry === 'string')
        : []
    } as unknown as FederationCatalogAsset['role'];
    const hash = computeFederationAssetHash('role', role!);
    return {
      kind: 'role',
      id,
      hash,
      archived: record.archived === true,
      role
    };
  }
  const skillRaw = record.skill;
  if (typeof skillRaw !== 'object' || skillRaw === null || Array.isArray(skillRaw)) return null;
  const skillRecord = skillRaw as Record<string, unknown>;
  if (typeof skillRecord.content !== 'string') return null;
  const skill = {
    slug: typeof skillRecord.slug === 'string' ? skillRecord.slug : id,
    content: skillRecord.content,
    ...(typeof skillRecord.name === 'string' ? { name: skillRecord.name } : {}),
    ...(typeof skillRecord.description === 'string'
      ? { description: skillRecord.description }
      : {}),
    ...(skillRecord.extraFiles &&
    typeof skillRecord.extraFiles === 'object' &&
    !Array.isArray(skillRecord.extraFiles)
      ? {
          extraFiles: Object.fromEntries(
            Object.entries(skillRecord.extraFiles as Record<string, unknown>).filter(
              (entry): entry is [string, string] => typeof entry[1] === 'string'
            )
          )
        }
      : {})
  };
  const hash = computeFederationAssetHash('skill', skill);
  return { kind: 'skill', id, hash, archived: record.archived === true, skill };
}

function normalizeCatalog(raw: unknown): { roles: FederationCatalogAsset[]; skills: FederationCatalogAsset[] } {
  const record = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const roles: FederationCatalogAsset[] = [];
  const skills: FederationCatalogAsset[] = [];
  if (Array.isArray(record.roles)) {
    for (const item of record.roles) {
      const asset = normalizeAsset(item, 'role');
      if (asset) roles.push(asset);
    }
  }
  if (Array.isArray(record.skills)) {
    for (const item of record.skills) {
      const asset = normalizeAsset(item, 'skill');
      if (asset) skills.push(asset);
    }
  }
  return { roles, skills };
}

function normalizeSnapshot(raw: unknown): FederationMachineSnapshot {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { chats: [], runtimes: [], catalog: { roles: [], skills: [] } };
  }
  const record = raw as Record<string, unknown>;
  return {
    chats: normalizeChatArray(record.chats),
    runtimes: normalizeRuntimeArray(record.runtimes),
    catalog: normalizeCatalog(record.catalog)
  };
}

function emptySnapshot(): FederationMachineSnapshot {
  return { chats: [], runtimes: [], catalog: { roles: [], skills: [] } };
}

export function createFederationModule(options: FederationModuleOptions): FederationModule {
  const resolvedDataDir = path.resolve(options.dataDir);
  const statePath = path.join(resolvedDataDir, 'l4', 'federation.json');
  const realDataDir = (() => {
    try {
      return fs.realpathSync(resolvedDataDir);
    } catch {
      return resolvedDataDir;
    }
  })();
  const protectedInternalRoots = [
    path.join(resolvedDataDir, 'l4'),
    path.join(resolvedDataDir, 'agent'),
    path.join(realDataDir, 'l4'),
    path.join(realDataDir, 'agent')
  ];
  const isProtectedInternalPath = (targetPath: string): boolean => {
    const resolved = path.resolve(targetPath);
    return protectedInternalRoots.some(
      (root) => resolved === root || resolved.startsWith(`${root}${path.sep}`)
    );
  };
  const loadState = (): PersistedFederationFile => {
    const raw = readJsonFile<Partial<PersistedFederationFile> | null>(statePath, null);
    const rawSelf = raw?.self;
    const machineId =
      sanitizeMachineId(rawSelf?.machineId) || `mch_${randomBytes(8).toString('hex')}`;
    const label =
      typeof rawSelf?.label === 'string' && rawSelf.label.trim().length > 0
        ? rawSelf.label.trim()
        : (options.machineLabel?.trim() || os.hostname() || 'Sidera Machine');
    const alias =
      typeof rawSelf?.alias === 'string' && rawSelf.alias.trim().length > 0
        ? rawSelf.alias.trim()
        : undefined;
    const peers: PersistedPeer[] = [];
    if (Array.isArray(raw?.peers)) {
      for (const item of raw.peers) {
        if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
        const peer = item as Partial<PersistedPeer>;
        const peerId = sanitizeMachineId(peer.machineId);
        const peerToken = sanitizePeerToken(peer.peerToken);
        if (peerId.length === 0 || peerId === machineId || peerToken.length === 0) continue;
        const peerLabel =
          typeof peer.label === 'string' && peer.label.trim().length > 0
            ? peer.label.trim()
            : peerId;
        peers.push({
          machineId: peerId,
          label: peerLabel,
          ...(typeof peer.alias === 'string' && peer.alias.trim().length > 0
            ? { alias: peer.alias.trim() }
            : {}),
          hostname: typeof peer.hostname === 'string' ? peer.hostname : peerId,
          platform: typeof peer.platform === 'string' ? peer.platform : 'unknown',
          endpoints: normalizeFederationEndpoints(peer.endpoints),
          peerToken,
          ...(typeof peer.lastSeenAt === 'string' ? { lastSeenAt: peer.lastSeenAt } : {}),
          ...(typeof peer.latencyMs === 'number' || peer.latencyMs === null
            ? { latencyMs: peer.latencyMs }
            : {}),
          ...(peer.lastSnapshot ? { lastSnapshot: normalizeSnapshot(peer.lastSnapshot) } : {}),
          ...(typeof peer.source === 'string' ? { source: peer.source } : {})
        });
      }
    }
    const monthKey = new Date().toISOString().slice(0, 7);
    const rawUplink = raw?.uplink;
    const uplink: FederationUplinkState = {
      configured: rawUplink?.configured === true,
      enabled: rawUplink?.enabled === true,
      connected: rawUplink?.connected === true,
      hubUrl: typeof rawUplink?.hubUrl === 'string' ? rawUplink.hubUrl : null,
      hubMachineId: typeof rawUplink?.hubMachineId === 'string' ? rawUplink.hubMachineId : null,
      hubMachineLabel: typeof rawUplink?.hubMachineLabel === 'string' ? rawUplink.hubMachineLabel : null,
      lastConnectedAt: typeof rawUplink?.lastConnectedAt === 'string' ? rawUplink.lastConnectedAt : null,
      lastError: typeof rawUplink?.lastError === 'string' ? rawUplink.lastError : null
    };
    const rawTraffic = raw?.traffic;
    const traffic = {
      monthKey:
        rawTraffic?.monthKey === monthKey && typeof rawTraffic.monthKey === 'string'
          ? rawTraffic.monthKey
          : monthKey,
      relayApiBytes:
        rawTraffic?.monthKey === monthKey && typeof rawTraffic.relayApiBytes === 'number'
          ? Math.max(0, rawTraffic.relayApiBytes)
          : 0,
      relayTransferBytes:
        rawTraffic?.monthKey === monthKey && typeof rawTraffic.relayTransferBytes === 'number'
          ? Math.max(0, rawTraffic.relayTransferBytes)
          : 0,
      p2pTransferBytes:
        rawTraffic?.monthKey === monthKey && typeof rawTraffic.p2pTransferBytes === 'number'
          ? Math.max(0, rawTraffic.p2pTransferBytes)
          : 0
    };
    const trafficLimits = {
      softSingleLimitBytes:
        typeof raw?.trafficLimits?.softSingleLimitBytes === 'number' &&
        raw.trafficLimits.softSingleLimitBytes >= 0
          ? Math.floor(raw.trafficLimits.softSingleLimitBytes)
          : 20 * 1024 * 1024,
      hardMonthlyLimitBytes:
        typeof raw?.trafficLimits?.hardMonthlyLimitBytes === 'number' &&
        raw.trafficLimits.hardMonthlyLimitBytes >= 0
          ? Math.floor(raw.trafficLimits.hardMonthlyLimitBytes)
          : 18 * 1024 * 1024 * 1024
    };
    const outbox: FederationOutboxItem[] = Array.isArray(raw?.outbox)
      ? raw.outbox
          .filter(
            (item): item is FederationOutboxItem =>
              typeof item === 'object' &&
              item !== null &&
              typeof (item as FederationOutboxItem).itemId === 'string' &&
              typeof (item as FederationOutboxItem).machineId === 'string'
          )
          .map((item) => ({
            ...item,
            kind: item.kind === 'demand_create' ? 'demand_create' : 'chat_message',
            status:
              item.status === 'delivered' || item.status === 'failed' ? item.status : 'queued',
            payload:
              typeof item.payload === 'object' && item.payload !== null
                ? { ...(item.payload as Record<string, unknown>) }
                : {}
          }))
      : [];
    const transfers: FederationTransferRecord[] = Array.isArray(raw?.transfers)
      ? raw.transfers.filter(
          (entry): entry is FederationTransferRecord =>
            typeof entry === 'object' &&
            entry !== null &&
            typeof (entry as FederationTransferRecord).transferId === 'string'
        )
      : [];
    const enrollments: FederationEnrollmentRecord[] = Array.isArray(raw?.enrollments)
      ? raw.enrollments.filter(
          (entry): entry is FederationEnrollmentRecord =>
            typeof entry === 'object' &&
            entry !== null &&
            typeof (entry as FederationEnrollmentRecord).enrollmentId === 'string'
        )
      : [];
    return {
      version: 1,
      self: {
        machineId,
        label,
        ...(alias ? { alias } : {}),
        hostname: os.hostname() || 'localhost',
        platform: process.platform
      },
      peers,
      uplink,
      traffic,
      trafficLimits,
      outbox,
      transfers,
      enrollments
    };
  };

  let persisted = loadState();
  let uplinkState: FederationUplinkState = persisted.uplink ?? {
    configured: false,
    enabled: false,
    connected: false,
    hubUrl: null,
    hubMachineId: null,
    hubMachineLabel: null,
    lastConnectedAt: null,
    lastError: null
  };
  let trafficState = persisted.traffic ?? {
    monthKey: new Date().toISOString().slice(0, 7),
    relayApiBytes: 0,
    relayTransferBytes: 0,
    p2pTransferBytes: 0
  };
  let trafficLimits = persisted.trafficLimits ?? {
    softSingleLimitBytes: 20 * 1024 * 1024,
    hardMonthlyLimitBytes: 18 * 1024 * 1024 * 1024
  };
  let outboxItems: FederationOutboxItem[] = [...(persisted.outbox ?? [])];
  const transferRecords: FederationTransferRecord[] = [...(persisted.transfers ?? [])];
  const enrollmentRecords: FederationEnrollmentRecord[] = [...(persisted.enrollments ?? [])];
  const peers = new Map<string, RuntimePeer>();
  for (const record of persisted.peers) {
    peers.set(record.machineId, {
      ...record,
      online: false,
      connectionKind: record.lastSnapshot ? 'snapshot' : 'offline'
    });
  }
  const tunnels = new Map<string, TunnelConnection>();
  const directEndpointCache = new Map<string, { readonly url: string; readonly expiresAt: number }>();
  const upgradeListeners: Array<{ readonly server: import('node:http').Server; readonly listener: (request: import('node:http').IncomingMessage, socket: Duplex, head: Buffer) => void }> = [];
  let disposed = false;
  let lastPersistAt = 0;
  let startupTunnelTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectTimer: ReturnType<typeof setInterval> | null = null;

  const saveState = (force = false): void => {
    if (disposed) return;
    const now = Date.now();
    if (!force && now - lastPersistAt < 150) return;
    lastPersistAt = now;
    const currentMonth = new Date().toISOString().slice(0, 7);
    if (trafficState.monthKey !== currentMonth) {
      trafficState = {
        monthKey: currentMonth,
        relayApiBytes: 0,
        relayTransferBytes: 0,
        p2pTransferBytes: 0
      };
    }
    persisted = {
      version: 1,
      self: { ...persisted.self },
      peers: [...peers.values()].map((peer) => ({
        machineId: peer.machineId,
        label: peer.label,
        ...(peer.alias ? { alias: peer.alias } : {}),
        hostname: peer.hostname,
        platform: peer.platform,
        endpoints: peer.endpoints,
        peerToken: peer.peerToken,
        ...(peer.lastSeenAt ? { lastSeenAt: peer.lastSeenAt } : {}),
        ...(peer.latencyMs !== undefined ? { latencyMs: peer.latencyMs } : {}),
        ...(peer.lastSnapshot ? { lastSnapshot: peer.lastSnapshot } : {}),
        ...(peer.source ? { source: peer.source } : {})
      })),
      uplink: uplinkState,
      traffic: trafficState,
      trafficLimits,
      outbox: outboxItems,
      transfers: transferRecords,
      enrollments: enrollmentRecords
    };
    try {
      writeJsonAtomic0600(statePath, persisted);
    } catch {
      // Persistence failures must not crash request handling.
    }
  };
  saveState(true);

  const buildSelfEndpoints = (): FederationEndpoint[] => {
    const baseUrlRaw = options.getBaseUrl() || 'http://127.0.0.1:4520';
    let baseUrl = baseUrlRaw.trim().replace(/\/+$/, '');
    let baseIsLoopback = true;
    try {
      const parsed = new URL(baseUrl);
      baseUrl = `${parsed.protocol}//${parsed.host}`;
      baseIsLoopback = isLoopbackHost(parsed.hostname);
    } catch {
      baseUrl = 'http://127.0.0.1:4520';
      baseIsLoopback = true;
    }
    const port = parseUrlPort(baseUrl);
    const endpoints: FederationEndpoint[] = [];
    const seen = new Set<string>();
    const push = (kind: FederationEndpointKind, url: string, label?: string): void => {
      if (seen.has(url)) return;
      seen.add(url);
      endpoints.push({ kind, url, ...(label ? { label } : {}) });
    };
    const rawListenHost = options.getListenHost?.()?.trim() ?? '';
    const listenIsLoopbackOnly = rawListenHost ? isLoopbackHost(rawListenHost) : baseIsLoopback;
    if (!listenIsLoopbackOnly || options.networkInterfacesProvider !== undefined) {
      const interfaces = (options.networkInterfacesProvider ?? os.networkInterfaces)();
      for (const [name, addresses] of Object.entries(interfaces ?? {})) {
        if (!Array.isArray(addresses)) continue;
        for (const address of addresses) {
          if (!address || (address.family !== 'IPv4' && (address.family as unknown) !== 4) || address.internal) continue;
          const host = address.address;
          if (host.startsWith('169.254.')) continue;
          const kind = classifyIpv4(host);
          push(kind, `http://${host}:${port}`, name);
        }
      }
    }
    let baseKind: FederationEndpointKind = 'lan';
    try {
      const parsed = new URL(baseUrl);
      if (isLoopbackHost(parsed.hostname)) baseKind = 'loopback';
    } catch {
      baseKind = 'loopback';
    }
    push(baseKind, baseUrl, 'self');
    push('loopback', `http://127.0.0.1:${port}`, 'loopback');
    return endpoints;
  };

  const ownBaseOrigin = (): string | null => {
    try {
      const parsed = new URL(options.getBaseUrl() || 'http://127.0.0.1:4520');
      return `${parsed.protocol}//${parsed.host}`;
    } catch {
      return null;
    }
  };

  const filterPeerEndpoints = (peer: RuntimePeer): FederationEndpoint[] => {
    const ownOrigin = ownBaseOrigin();
    const selfHostname = persisted.self.hostname.trim();
    const peerHostname = peer.hostname.trim();
    const hostnamesDiffer = Boolean(
      peerHostname && selfHostname && peerHostname !== selfHostname
    );
    const usable: FederationEndpoint[] = [];
    for (const endpoint of peer.endpoints) {
      let parsed: URL;
      try {
        parsed = new URL(endpoint.url);
      } catch {
        continue;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      if (ownOrigin && `${parsed.protocol}//${parsed.host}` === ownOrigin) continue;
      if (
        hostnamesDiffer &&
        (endpoint.kind === 'loopback' || isLoopbackHost(parsed.hostname))
      ) {
        continue;
      }
      usable.push(endpoint);
    }
    return usable;
  };

  const getSelfIdentity = (): FederationMachineIdentity => ({
    machineId: persisted.self.machineId,
    label: persisted.self.label,
    ...(persisted.self.alias ? { alias: persisted.self.alias } : {}),
    hostname: persisted.self.hostname,
    platform: persisted.self.platform,
    endpoints: buildSelfEndpoints()
  });

  const getPeerToken = (machineId: string): string | null =>
    peers.get(machineId)?.peerToken ?? null;

  const authenticatePeerToken = (token: string | undefined): string | null => {
    if (typeof token !== 'string' || token.length < 16) return null;
    for (const peer of peers.values()) {
      if (tokenMatches(peer.peerToken, token)) return peer.machineId;
    }
    return null;
  };

  const authenticatePeerRequest = (request: FastifyRequest): string | null => {
    const rawToken = firstHeader(request.headers['x-sidera-peer-token']);
    const token = rawToken ?? (() => {
      const auth = firstHeader(request.headers.authorization);
      if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
        return auth.slice('bearer '.length).trim();
      }
      return undefined;
    })();
    const machineId = authenticatePeerToken(token);
    if (!machineId) return null;
    const claimed = firstHeader(request.headers['x-sidera-peer-machine']);
    if (typeof claimed === 'string' && claimed.trim().length > 0 && claimed.trim() !== machineId) {
      return null;
    }
    return machineId;
  };

  const updatePeerOnline = (
    peer: RuntimePeer,
    kind: RuntimePeer['connectionKind'],
    latencyMs: number | null
  ): void => {
    const changed =
      peer.online !== true || peer.connectionKind !== kind || peer.latencyMs !== latencyMs;
    peer.online = true;
    peer.connectionKind = kind;
    peer.latencyMs = latencyMs;
    peer.lastSeenAt = new Date().toISOString();
    if (changed) saveState();
    else saveState();
  };

  const fetchPeerSummary = async (
    peer: RuntimePeer,
    forceTunnel = false
  ): Promise<{ readonly snapshot: FederationMachineSnapshot; readonly latencyMs: number; readonly viaTunnel: boolean }> => {
    const headers: Record<string, string> = {
      accept: 'application/json',
      'x-sidera-peer-token': peer.peerToken,
      'x-sidera-peer-machine': persisted.self.machineId
    };
    const endpoints = filterPeerEndpoints(peer);
    const cached = directEndpointCache.get(peer.machineId);
    if (cached && cached.expiresAt > Date.now()) {
      const idx = endpoints.findIndex((entry) => entry.url === cached.url);
      if (idx > 0) {
        const [entry] = endpoints.splice(idx, 1);
        if (entry) endpoints.unshift(entry);
      }
    }
    const directAttempts = forceTunnel
      ? []
      : endpoints.map(async (endpoint) => {
          const start = Date.now();
          const response = await requestBaseUrl(endpoint.url, '/api/federation/peer/summary', {
            method: 'GET',
            headers,
            timeoutMs: PEER_SUMMARY_TIMEOUT_MS
          });
          if (response.statusCode !== 200) {
            response.body.resume();
            throw new Error(`Peer summary HTTP ${response.statusCode}`);
          }
          const text = await readStreamText(response.body, MAX_SUMMARY_BYTES);
          const parsed = JSON.parse(text) as unknown;
          return {
            snapshot: normalizeSnapshot(parsed),
            latencyMs: Date.now() - start,
            endpointUrl: endpoint.url
          };
        });
    if (directAttempts.length > 0) {
      try {
        const winner = await Promise.any(directAttempts);
        directEndpointCache.set(peer.machineId, {
          url: winner.endpointUrl,
          expiresAt: Date.now() + 5 * 60 * 1000
        });
        return { snapshot: winner.snapshot, latencyMs: winner.latencyMs, viaTunnel: false };
      } catch {
        // Fall through to reverse tunnel.
      }
    }
    const tunnel = tunnels.get(peer.machineId);
    if (tunnel && !tunnel.isClosed) {
      const start = Date.now();
      const response = await tunnel.sendRequest({
        path: '/api/federation/peer/summary',
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(PEER_SUMMARY_TIMEOUT_MS)
      });
      if (response.statusCode !== 200) {
        response.body.resume();
        throw new Error(`Peer tunnel summary HTTP ${response.statusCode}`);
      }
      const text = await readStreamText(response.body, MAX_SUMMARY_BYTES);
      return {
        snapshot: normalizeSnapshot(JSON.parse(text) as unknown),
        latencyMs: Date.now() - start,
        viaTunnel: true
      };
    }
    throw new Error('Peer unreachable');
  };

  const refreshPeer = async (peer: RuntimePeer): Promise<void> => {
    try {
      const summary = await fetchPeerSummary(peer);
      peer.lastSnapshot = summary.snapshot;
      updatePeerOnline(peer, summary.viaTunnel ? 'tunnel' : 'direct', summary.latencyMs);
      saveState(true);
      await deliverQueuedOutboxForPeer(peer);
    } catch {
      let tunnel = tunnels.get(peer.machineId);
      if ((!tunnel || tunnel.isClosed) && !disposed) {
        try {
          const opened = await openTunnel(peer);
          if (opened) {
            tunnel = opened;
            try {
              const summary = await fetchPeerSummary(peer, true);
              peer.lastSnapshot = summary.snapshot;
              updatePeerOnline(peer, 'tunnel', summary.latencyMs);
              saveState(true);
              await deliverQueuedOutboxForPeer(peer);
              return;
            } catch {
              // Tunnel stays registered; mark online below with the last snapshot.
            }
          }
        } catch {
          // Reconnect attempt is best-effort.
        }
      }
      tunnel = tunnels.get(peer.machineId);
      if (tunnel && !tunnel.isClosed) {
        peer.online = true;
        peer.connectionKind = 'tunnel';
      } else {
        peer.online = false;
        peer.connectionKind = peer.lastSnapshot ? 'snapshot' : 'offline';
        peer.latencyMs = null;
      }
      saveState(true);
    }
  };

  const statusOfPeer = (peer: RuntimePeer): FederationMachineStatus => ({
    machineId: peer.machineId,
    label: peer.label,
    ...(peer.alias ? { alias: peer.alias } : {}),
    isSelf: false,
    online: peer.online,
    isSnapshot: !peer.online && peer.lastSnapshot !== undefined,
    hostname: peer.hostname,
    platform: peer.platform,
    endpoints: peer.endpoints,
    latencyMs: peer.latencyMs ?? null,
    lastSeenAt: peer.lastSeenAt ?? null,
    connectionKind: peer.online ? peer.connectionKind === 'tunnel' ? 'tunnel' : 'direct' : peer.lastSnapshot ? 'snapshot' : 'offline'
  });

  const statusOfSelf = (): FederationMachineStatus => {
    const self = getSelfIdentity();
    return {
      machineId: self.machineId,
      label: self.label,
      ...(self.alias ? { alias: self.alias } : {}),
      isSelf: true,
      online: true,
      isSnapshot: false,
      hostname: self.hostname,
      platform: self.platform,
      endpoints: self.endpoints,
      latencyMs: 0,
      lastSeenAt: new Date().toISOString(),
      connectionKind: 'self'
    };
  };

  const buildStatus = async (): Promise<FederationStatusResponse> => {
    const peerList = [...peers.values()];
    await Promise.all(peerList.map((peer) => refreshPeer(peer)));
    const selfStatus = statusOfSelf();
    const machines: FederationMachineStatus[] = [selfStatus, ...peerList.map(statusOfPeer)];
    return {
      selfMachineId: persisted.self.machineId,
      selfLabel: persisted.self.label,
      isFederated: machines.length > 1,
      machines
    };
  };

  const buildMatrix = (
    machineIds: readonly string[],
    snapshots: ReadonlyMap<string, FederationMachineSnapshot>
  ): FederationCatalogMatrix => {
    const firstHash = new Map<string, string>();
    const present = new Map<string, Map<string, string>>();
    const archivedByMachine = new Map<string, Map<string, boolean>>();
    const detailMap = new Map<string, { readonly description: string; readonly avatar?: string }>();
    const nameMap = new Map<string, string>();
    const kinds: Array<{ kind: 'role' | 'skill'; id: string; asset: FederationCatalogAsset }> = [];
    for (const machineId of machineIds) {
      const snapshot = snapshots.get(machineId) ?? emptySnapshot();
      for (const asset of snapshot.catalog.roles) {
        const key = `role:${asset.id}`;
        let perMachine = present.get(key);
        if (!perMachine) {
          perMachine = new Map<string, string>();
          present.set(key, perMachine);
          kinds.push({ kind: 'role', id: asset.id, asset });
        }
        perMachine.set(machineId, asset.hash);
        let perArchived = archivedByMachine.get(key);
        if (!perArchived) {
          perArchived = new Map<string, boolean>();
          archivedByMachine.set(key, perArchived);
        }
        perArchived.set(machineId, asset.archived === true);
        if (!firstHash.has(key)) firstHash.set(key, asset.hash);
        if (!detailMap.has(key)) {
          detailMap.set(key, {
            description: asset.role?.description ?? '',
            ...(asset.role?.avatar ? { avatar: asset.role.avatar } : {})
          });
        }
        if (asset.role?.name && !nameMap.has(key)) {
          nameMap.set(key, asset.role.name);
        }
      }
      for (const asset of snapshot.catalog.skills) {
        const key = `skill:${asset.id}`;
        let perMachine = present.get(key);
        if (!perMachine) {
          perMachine = new Map<string, string>();
          present.set(key, perMachine);
          kinds.push({ kind: 'skill', id: asset.id, asset });
        }
        perMachine.set(machineId, asset.hash);
        let perArchived = archivedByMachine.get(key);
        if (!perArchived) {
          perArchived = new Map<string, boolean>();
          archivedByMachine.set(key, perArchived);
        }
        perArchived.set(machineId, asset.archived === true);
        if (!firstHash.has(key)) firstHash.set(key, asset.hash);
        if (!detailMap.has(key)) {
          detailMap.set(key, { description: asset.skill?.description ?? '' });
        }
        if ((asset.skill?.name ?? asset.skill?.slug) && !nameMap.has(key)) {
          nameMap.set(key, asset.skill?.name ?? asset.skill?.slug ?? asset.id);
        }
      }
    }
    // Ensure entries that exist only in later snapshots are also discovered from primary pass order.
    for (const machineId of machineIds) {
      const snapshot = snapshots.get(machineId) ?? emptySnapshot();
      for (const asset of [...snapshot.catalog.roles, ...snapshot.catalog.skills]) {
        const key = `${asset.kind}:${asset.id}`;
        if (!present.has(key)) {
          present.set(key, new Map());
          kinds.push({ kind: asset.kind, id: asset.id, asset });
        }
      }
    }
    const built: FederationCatalogMatrixEntry[] = [];
    const seenEntries = new Set<string>();
    for (const item of kinds) {
      const key = `${item.kind}:${item.id}`;
      if (seenEntries.has(key)) continue;
      seenEntries.add(key);
      const perMachine = present.get(key) ?? new Map<string, string>();
      const canonical = firstHash.get(key);
      const hashes: Record<string, string | null> = {};
      const states: Record<string, 'present' | 'missing' | 'diverged'> = {};
      const machines: Record<string, 'present' | 'missing' | 'diverged'> = {};
      const instances: FederationCatalogMatrixEntry['instances'] = {};
      const instanceRecord: Record<
        string,
        {
          readonly present: boolean;
          readonly hash: string | null;
          readonly state: 'present' | 'missing' | 'diverged';
          readonly archived: boolean;
        }
      > = {};
      for (const machineId of machineIds) {
        const hash = perMachine.get(machineId) ?? null;
        const state: 'present' | 'missing' | 'diverged' =
          hash === null ? 'missing' : canonical === undefined || hash === canonical ? 'present' : 'diverged';
        hashes[machineId] = hash;
        states[machineId] = state;
        machines[machineId] = state;
        instanceRecord[machineId] = {
          present: hash !== null,
          hash,
          state,
          archived: archivedByMachine.get(key)?.get(machineId) === true
        };
      }
      for (const [machineId, value] of Object.entries(instanceRecord)) {
        (instances as Record<string, FederationCatalogMatrixEntry['instances'][string]>)[machineId] = value;
      }
      const detail = detailMap.get(key);
      built.push({
        kind: item.kind,
        id: item.id,
        slug: item.id,
        ...(nameMap.has(key) ? { name: `${nameMap.get(key)}` } : {}),
        ...(detail
          ? {
              description: detail.description,
              ...(detail.avatar ? { avatar: detail.avatar } : {})
            }
          : {}),
        ...(canonical ? { hash: canonical } : {}),
        hashes,
        states,
        machines,
        instances
      });
    }
    return {
      roles: built.filter((entry) => entry.kind === 'role'),
      skills: built.filter((entry) => entry.kind === 'skill')
    };
  };

  const buildPanorama = async (): Promise<FederationPanoramaResponse> => {
    const peerList = [...peers.values()];
    await Promise.all(peerList.map((peer) => refreshPeer(peer)));
    const localSnapshot = await options.catalogPort.buildLocalSnapshot();
    const snapshots = new Map<string, FederationMachineSnapshot>();
    snapshots.set(persisted.self.machineId, localSnapshot);
    for (const peer of peerList) {
      snapshots.set(peer.machineId, peer.lastSnapshot ?? emptySnapshot());
    }
    const self = getSelfIdentity();
    const allMachines: FederationPanoramaMachine[] = [];
    const chatsByMachine: Record<string, readonly FederationChatSummary[]> = {};
    const makePanoramaMachine = (
      identity: FederationMachineIdentity,
      snapshot: FederationMachineSnapshot,
      meta: {
        readonly isSelf: boolean;
        readonly online: boolean;
        readonly isSnapshot: boolean;
        readonly latencyMs: number | null;
        readonly lastSeenAt: string | null;
        readonly connectionKind: FederationPanoramaMachine['connectionKind'];
      }
    ): FederationPanoramaMachine => {
      const activeRunningCount = snapshot.chats.filter((chat) => chat.running).length;
      const installedRuntimes = snapshot.runtimes.filter(
        (runtime) => runtime.installed !== false && runtime.healthy !== false
      );
      chatsByMachine[identity.machineId] = snapshot.chats;
      return {
        machineId: identity.machineId,
        label: identity.label,
        ...(identity.alias ? { alias: identity.alias } : {}),
        isSelf: meta.isSelf,
        online: meta.online,
        isSnapshot: meta.isSnapshot,
        hostname: identity.hostname,
        platform: identity.platform,
        endpoints: identity.endpoints,
        latencyMs: meta.latencyMs,
        lastSeenAt: meta.lastSeenAt,
        chatsCount: snapshot.chats.length,
        chatCount: snapshot.chats.length,
        activeRunningCount,
        runningCount: activeRunningCount,
        runtimes: installedRuntimes.map((runtime) => runtime.id),
        runtimeDetails: snapshot.runtimes,
        connectionKind: meta.connectionKind
      };
    };
    allMachines.push(
      makePanoramaMachine(self, localSnapshot, {
        isSelf: true,
        online: true,
        isSnapshot: false,
        latencyMs: 0,
        lastSeenAt: new Date().toISOString(),
        connectionKind: 'self'
      })
    );
    for (const peer of peerList) {
      const snapshot = snapshots.get(peer.machineId) ?? emptySnapshot();
      allMachines.push(
        makePanoramaMachine(
          {
            machineId: peer.machineId,
            label: peer.label,
            ...(peer.alias ? { alias: peer.alias } : {}),
            hostname: peer.hostname,
            platform: peer.platform,
            endpoints: peer.endpoints
          },
          snapshot,
          {
            isSelf: false,
            online: peer.online,
            isSnapshot: !peer.online && peer.lastSnapshot !== undefined,
            latencyMs: peer.latencyMs ?? null,
            lastSeenAt: peer.lastSeenAt ?? null,
            connectionKind: peer.online
              ? peer.connectionKind === 'tunnel'
                ? 'tunnel'
                : 'direct'
              : peer.lastSnapshot
                ? 'snapshot'
                : 'offline'
          }
        )
      );
    }
    const machineIds = allMachines.map((machine) => machine.machineId);
    return {
      generatedAt: new Date().toISOString(),
      selfMachineId: persisted.self.machineId,
      isFederated: machineIds.length > 1,
      machines: allMachines,
      chatsByMachine,
      catalogMatrix: buildMatrix(machineIds, snapshots)
    };
  };

  const countQueuedOutbox = (machineId: string): number =>
    outboxItems.filter((item) => item.machineId === machineId && item.status === 'queued').length;

  const currentTraffic = (): {
    readonly monthKey: string;
    readonly relayApiBytes: number;
    readonly relayTransferBytes: number;
    readonly relayTotalBytes: number;
    readonly p2pTransferBytes: number;
    readonly softSingleLimitBytes: number;
    readonly hardMonthlyLimitBytes: number;
  } => {
    const monthKey = new Date().toISOString().slice(0, 7);
    if (trafficState.monthKey !== monthKey) {
      trafficState = {
        monthKey,
        relayApiBytes: 0,
        relayTransferBytes: 0,
        p2pTransferBytes: 0
      };
    }
    return {
      monthKey: trafficState.monthKey,
      relayApiBytes: trafficState.relayApiBytes,
      relayTransferBytes: trafficState.relayTransferBytes,
      relayTotalBytes: trafficState.relayApiBytes + trafficState.relayTransferBytes,
      p2pTransferBytes: trafficState.p2pTransferBytes,
      softSingleLimitBytes: trafficLimits.softSingleLimitBytes,
      hardMonthlyLimitBytes: trafficLimits.hardMonthlyLimitBytes
    };
  };

  const buildUiMachine = (peer: RuntimePeer | null): Record<string, unknown> => {
    if (!peer) {
      const self = getSelfIdentity();
      return {
        machineId: self.machineId,
        label: self.label,
        alias: self.alias ?? null,
        hostname: self.hostname,
        platform: self.platform,
        isSelf: true,
        online: true,
        hasSnapshot: false,
        snapshotUpdatedAt: null,
        lastSeenAt: new Date().toISOString(),
        queuedOutboxCount: 0,
        endpoints: self.endpoints
      };
    }
    return {
      machineId: peer.machineId,
      label: peer.label,
      alias: peer.alias ?? null,
      hostname: peer.hostname,
      platform: peer.platform,
      isSelf: false,
      online: peer.online,
      hasSnapshot: peer.lastSnapshot !== undefined,
      snapshotUpdatedAt: peer.lastSnapshot ? (peer.lastSeenAt ?? null) : null,
      lastSeenAt: peer.lastSeenAt ?? null,
      queuedOutboxCount: countQueuedOutbox(peer.machineId),
      endpoints: peer.endpoints
    };
  };

  const buildUiStatus = async (): Promise<Record<string, unknown>> => {
    const peerList = [...peers.values()];
    await Promise.all(peerList.map((peer) => refreshPeer(peer)));
    const self = buildUiMachine(null);
    return {
      self,
      uplink: { ...uplinkState },
      machines: [self, ...peerList.map((peer) => buildUiMachine(peer))],
      traffic: currentTraffic()
    };
  };

  const buildUiPanorama = async (): Promise<Record<string, unknown>> => {
    const base = await buildPanorama();
    const machineIds = new Set(base.machines.map((machine) => machine.machineId));
    const offlineMachineIds = new Set(
      base.machines.filter((machine) => !machine.isSelf && !machine.online).map((machine) => machine.machineId)
    );
    const uiMachines = base.machines.map((machine) => {
      const chats = (base.chatsByMachine[machine.machineId] ?? []).map((chat) => ({
        chatId: chat.id,
        title: chat.title,
        roleId: chat.profileId ?? chat.baseProfileId ?? null,
        directory: chat.cwd ?? chat.workspaceCwd ?? null,
        topic: null,
        subtopic: chat.subtopic,
        branch: chat.branch,
        repoRoot: chat.repoRoot,
        isWorktree: chat.isWorktree,
        pinnedAt: chat.pinned ? chat.updatedAt : null,
        status: chat.archived ? 'archived' : 'active',
        runState: chat.running ? 'running' : 'idle',
        isRunning: chat.running,
        needsAttention: chat.running,
        updatedAt: chat.updatedAt
      }));
      const projectMap = new Map<string, { projectKey: string; directory: string; displayName: string; activeDemandCount: number; needsMeCount: number; updatedAt: string | null }>();
      for (const chat of chats) {
        const dir = chat.directory;
        if (!dir) continue;
        if (!projectMap.has(dir)) {
          projectMap.set(dir, {
            projectKey: dir,
            directory: dir,
            displayName: path.basename(dir) || dir,
            activeDemandCount: 0,
            needsMeCount: 0,
            updatedAt: chat.updatedAt
          });
        }
      }
      const available = machine.runtimeDetails.filter(
        (runtime) => runtime.installed !== false && runtime.healthy !== false
      );
      const issueCount = machine.runtimeDetails.filter(
        (runtime) => runtime.healthy === false || runtime.installed === false
      ).length;
      const reachability = machine.isSelf
        ? 'local'
        : machine.online
          ? 'online'
          : machine.isSnapshot
            ? 'offline_snapshot'
            : 'unreachable_unknown';
      return {
        machineId: machine.machineId,
        label: machine.label,
        alias: machine.alias ?? null,
        hostname: machine.hostname,
        platform: machine.platform,
        isSelf: machine.isSelf,
        online: machine.online,
        reachability,
        snapshotUpdatedAt: machine.isSnapshot ? machine.lastSeenAt : null,
        lastSeenAt: machine.lastSeenAt,
        queuedOutboxCount: countQueuedOutbox(machine.machineId),
        counts: {
          needsMeCount: 0,
          runningChatCount: machine.activeRunningCount,
          projectCount: projectMap.size,
          chatCount: chats.length,
          runtimeUpdateCount: null,
          runtimeIssueCount: issueCount,
          connectionIssueCount: null
        },
        projects: [...projectMap.values()],
        chats,
        runtimesSummary: {
          totalCount: machine.runtimeDetails.length,
          availableCount: available.length,
          issueCount,
          updatableCount: null
        },
        connectionsSummary: {
          mcpCount: 0,
          mcpIssueCount: 0,
          credentialCount: null,
          memoryCount: null,
          hasFullVisibility: false
        }
      };
    });
    const generatedAt = base.generatedAt;
    const roleAssets = base.catalogMatrix.roles.map((entry) => {
      const instances = Object.entries(entry.instances)
        .filter(([, instance]) => instance.present)
        .map(([machineId, instance]) => ({
          machineId,
          roleId: entry.id,
          name: entry.name ?? entry.id,
          definitionFingerprint: instance.hash ?? entry.hash ?? '',
          runtimeLabel: null,
          missingSkillCount: 0,
          activeSessionCount: 0,
          archived: Boolean(instance.archived),
          isSnapshot: offlineMachineIds.has(machineId),
          updatedAt: generatedAt
        }));
      const installedCount = instances.filter((instance) => instance.definitionFingerprint.length > 0).length;
      const hasVariantDiff = Object.values(entry.states).some((state) => state === 'diverged');
      return {
        assetKey: `role:${entry.id}`,
        name: entry.name ?? entry.id,
        description: entry.description ?? '',
        avatar: entry.avatar ?? null,
        ephemeral: false,
        installedCount,
        applicableCount: machineIds.size,
        unknownMachineIds: [],
        hasVariantDiff,
        activeSessionCount: 0,
        instances
      };
    });
    const skillAssets = base.catalogMatrix.skills.map((entry) => {
      const instances = Object.entries(entry.instances)
        .filter(([, instance]) => instance.present)
        .map(([machineId, instance]) => ({
          machineId,
          resourceId: `skill:${entry.id}`,
          name: entry.name ?? entry.id,
          skillSlug: entry.id,
          packageHash: instance.hash ?? entry.hash ?? null,
          sourceKind: 'workspace',
          enabled: true,
          distributable: true,
          archived: Boolean(instance.archived),
          isSnapshot: offlineMachineIds.has(machineId),
          updatedAt: generatedAt
        }));
      const installedCount = instances.filter((instance) => instance.packageHash !== null).length;
      const hasVariantDiff = Object.values(entry.states).some((state) => state === 'diverged');
      return {
        assetKey: `skill:${entry.id}`,
        skillSlug: entry.id,
        name: entry.name ?? entry.id,
        description: entry.description ?? '',
        installedCount,
        applicableCount: machineIds.size,
        unknownMachineIds: [],
        hasVariantDiff,
        instances
      };
    });
    return {
      generatedAt,
      selfMachineId: base.selfMachineId,
      isFederated: base.isFederated,
      machines: uiMachines,
      roleAssets,
      skillAssets
    };
  };

  const mapSnapshotChatToUi = (chat: FederationChatSummary): Record<string, unknown> => ({
    chatId: chat.id,
    id: chat.id,
    sessionId: chat.sessionId,
    title: chat.title,
    roleId: chat.profileId ?? chat.baseProfileId ?? 'assistant',
    profileId: chat.profileId ?? chat.baseProfileId ?? 'assistant',
    baseProfileId: chat.baseProfileId ?? chat.profileId ?? 'assistant',
    runtimeId: chat.runtimeId,
    directory: chat.cwd ?? chat.workspaceCwd ?? null,
    cwd: chat.cwd ?? chat.workspaceCwd ?? null,
    status: chat.archived ? 'archived' : 'active',
    archived: chat.archived,
    runState: chat.running ? 'running' : 'idle',
    running: chat.running,
    revision: 1,
    pinned: chat.pinned,
    pinnedAt: chat.pinned ? chat.updatedAt : null,
    topic: null,
    subtopic: chat.subtopic,
    branch: chat.branch,
    repoRoot: chat.repoRoot,
    worktreePath: chat.worktreePath,
    isWorktree: chat.isWorktree,
    parentChatId: chat.parentChatId,
    todoSummary: null,
    settings: {},
    model: chat.model,
    effort: chat.effort,
    turnCount: chat.turnCount,
    unbound: chat.unbound,
    permissionMode: chat.permissionMode ?? null,
    createdAt: chat.createdAt,
    updatedAt: chat.updatedAt
  });

  const buildOfflineSnapshotResponse = (
    peer: RuntimePeer,
    targetPath: string
  ): {
    readonly statusCode: number;
    readonly headers: Record<string, string>;
    readonly body: string;
  } | null => {
    if (!peer.lastSnapshot) return null;
    const pathname = targetPath.split('?')[0] ?? targetPath;
    const queryIndex = targetPath.indexOf('?');
    const query = queryIndex === -1 ? null : new URLSearchParams(targetPath.slice(queryIndex + 1));
    const includeArchivedParam = query?.get('includeArchived');
    const includeArchived = includeArchivedParam === 'true' || includeArchivedParam === '1';
    const headers: Record<string, string> = {
      'content-type': 'application/json; charset=utf-8',
      'X-Sidera-Offline-Snapshot': '1',
      'X-Sidera-Snapshot-At': peer.lastSeenAt ?? '',
      'X-Sidera-Machine-Offline': 'snapshot'
    };
    if (/^\/api\/chats\/[^/]+\/(?:inputs|records)$/.test(pathname)) {
      return {
        statusCode: 503,
        headers,
        body: JSON.stringify({
          error: 'machine_offline_readonly',
          message: 'Peer machine is offline (read-only snapshot)'
        })
      };
    }
    if (pathname === '/api/chats') {
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          ok: true,
          data: peer.lastSnapshot.chats.map(mapSnapshotChatToUi)
        })
      };
    }
    if (pathname === '/api/roles') {
      const roles: Array<Record<string, unknown>> = [];
      for (const asset of peer.lastSnapshot.catalog.roles) {
        if (!includeArchived && asset.archived === true) continue;
        const role = asset.role;
        if (!role) continue;
        const permissionMode =
          role.permissions?.mode === 'read-only'
            ? 'plan'
            : role.permissions?.mode === 'full-access' || role.permissions?.mode === 'inherit'
              ? role.permissions.mode
              : null;
        roles.push({
          roleId: role.id,
          name: role.name,
          description: role.description,
          instructions: role.appendSystemPrompt ?? role.systemPrompt ?? '',
          avatar: role.avatar ?? null,
          archived: asset.archived === true,
          revision: 1,
          runtimeId: role.preferredRuntimeId ?? 'claude',
          authSource: 'native_current',
          credentialIds: [],
          resources: [
            ...role.skillSlugs.map((slug) => ({ resourceId: `skill:${slug}`, revision: 1 })),
            ...role.mcpServerNames.map((name) => ({ resourceId: `mcp:${name}`, revision: 1 }))
          ],
          permissionMode,
          studioAuthority: false,
          model: role.preferredModel ? { modelId: role.preferredModel } : null,
          thinking: null,
          runnable: Boolean(role.preferredRuntimeId)
        });
      }
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ ok: true, data: roles })
      };
    }
    if (pathname === '/api/skills') {
      const skills = (peer.lastSnapshot.catalog?.skills ?? [])
        .filter((skillAsset) => includeArchived || skillAsset.archived !== true)
        .map((skillAsset) => {
          const content = skillAsset.skill?.content ?? '';
          const sizeBytes = Buffer.byteLength(content, 'utf8');
          return {
            slug: skillAsset.id,
            resourceId: 'skill:' + skillAsset.id,
            kind: 'skill',
            name: skillAsset.skill?.name ?? skillAsset.id,
            description: skillAsset.skill?.description ?? '',
            archived: skillAsset.archived === true,
            revision: 1,
            configuration: { slug: skillAsset.id, sources: [] },
            package: {
              format: 'sidera-skill-v1',
              totalBytes: sizeBytes,
              files: skillAsset.skill?.content
                ? [
                    {
                      path: 'SKILL.md',
                      encoding: 'utf8',
                      content: skillAsset.skill.content,
                      sizeBytes
                    }
                  ]
                : []
            }
          };
        });
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ ok: true, data: skills })
      };
    }
    if (pathname === '/api/connections/mcps') {
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ ok: true, data: [] })
      };
    }
    if (pathname === '/api/credentials') {
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ ok: true, data: [] })
      };
    }
    if (pathname === '/api/memory-connections') {
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ ok: true, data: [] })
      };
    }
    if (pathname === '/api/local-apps') {
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          ok: true,
          data: {
            apps: [],
            availableApps: [],
            editors: [],
            terminals: [],
            system: [],
            installedIds: [],
            platform: peer.platform || 'unknown'
          }
        })
      };
    }
    if (pathname === '/api/runtimes') {
      const runtimes = peer.lastSnapshot.runtimes.map((runtime) => ({
        runtimeId: runtime.id,
        kind: runtime.id,
        label: runtime.label ?? runtime.id,
        version: runtime.version ?? null,
        installed: runtime.installed,
        brand: { kind: runtime.id, name: runtime.label ?? runtime.id },
        capabilities: {}
      }));
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ ok: true, data: runtimes, preferences: {}, runtimes })
      };
    }
    if (pathname === '/api/task-space/summaries') {
      const byProject = new Map<string, Record<string, unknown>>();
      for (const chat of peer.lastSnapshot.chats) {
        const dir = chat.repoRoot ?? chat.cwd ?? chat.workspaceCwd;
        if (!dir) continue;
        if (!byProject.has(dir)) {
          byProject.set(dir, {
            projectKey: dir,
            displayName: path.basename(dir) || dir,
            total: 0,
            inProgress: 0,
            needsMe: 0,
            activeDemands: 0,
            updatedAt: chat.updatedAt
          });
        }
      }
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ ok: true, data: [...byProject.values()] })
      };
    }
    return null;
  };

  const deliverQueuedOutboxForPeer = async (peer: RuntimePeer): Promise<void> => {
    const queued = outboxItems.filter(
      (item) => item.machineId === peer.machineId && item.status === 'queued'
    );
    if (queued.length === 0) return;
    for (const item of queued) {
      const payload = item.payload as Record<string, unknown>;
      let path = '';
      let body: Record<string, unknown> = {};
      if (item.kind === 'chat_message') {
        const chatId = typeof payload.chatId === 'string' ? payload.chatId : '';
        if (!chatId) {
          outboxItems = outboxItems.map((entry) =>
            entry.itemId === item.itemId
              ? { ...entry, status: 'failed', errorMessage: 'chatId is required' }
              : entry
          );
          continue;
        }
        path = `/api/chats/${encodeURIComponent(chatId)}/messages`;
        body = { text: typeof payload.text === 'string' ? payload.text : '', deliveryMode: 'send' };
      } else {
        path = '/api/task-space/demands';
        body = {
          project: payload.projectKey,
          title: payload.title,
          briefMarkdown: payload.summary ?? payload.title,
          status: 'active'
        };
      }
      try {
        const response = await requestPeer(peer.machineId, {
          method: 'POST',
          path,
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(body),
          timeoutMs: 4000
        });
        const text = await readStreamText(response.body, 256 * 1024).catch(() => '');
        if (response.statusCode >= 200 && response.statusCode < 300) {
          outboxItems = outboxItems.map((entry) =>
            entry.itemId === item.itemId
              ? { ...entry, status: 'delivered', deliveredAt: new Date().toISOString() }
              : entry
          );
        } else {
          outboxItems = outboxItems.map((entry) =>
            entry.itemId === item.itemId
              ? { ...entry, status: 'failed', errorMessage: text || `HTTP ${response.statusCode}` }
              : entry
          );
        }
      } catch (error) {
        outboxItems = outboxItems.map((entry) =>
          entry.itemId === item.itemId
            ? {
                ...entry,
                status: 'failed',
                errorMessage: error instanceof Error ? error.message : String(error)
              }
            : entry
        );
      }
    }
    saveState(true);
  };

  const handleTunnelLocalRequest = async (
    incoming: FederationProxyRequest,
    remoteMachineId: string,
    remotePeerToken: string
  ): Promise<FederationProxyResponse> => {
    const headers: Record<string, string | string[] | undefined> = {
      ...(incoming.headers ?? {})
    };
    headers['x-sidera-peer-token'] = remotePeerToken;
    headers['x-sidera-peer-machine'] = remoteMachineId;
    if (isFederationHostActionPath(incoming.path, incoming.method)) {
      return {
        statusCode: 403,
        headers: { 'content-type': 'application/json' },
        body: Readable.from(
          JSON.stringify({
            error: 'federation_host_action_forbidden',
            message: 'Host-management actions cannot be proxied across machines'
          })
        )
      };
    }
    return requestBaseUrl(options.getBaseUrl(), incoming.path, {
      method: incoming.method,
      headers,
      body: incoming.body ?? null,
      timeoutMs: incoming.timeoutMs ?? 30_000
    });
  };

  const registerTunnel = (peer: RuntimePeer, connection: TunnelConnection): void => {
    const existing = tunnels.get(peer.machineId);
    if (existing && existing !== connection) {
      try {
        existing.close();
      } catch {
        // Ignore cleanup errors.
      }
    }
    tunnels.set(peer.machineId, connection);
    updatePeerOnline(peer, 'tunnel', peer.latencyMs ?? 0);
    saveState(true);
  };

  const removeTunnel = (peerMachineId: string, connection: TunnelConnection): void => {
    if (tunnels.get(peerMachineId) === connection) {
      tunnels.delete(peerMachineId);
      const peer = peers.get(peerMachineId);
      if (peer) {
        peer.online = false;
        peer.connectionKind = peer.lastSnapshot ? 'snapshot' : 'offline';
        peer.latencyMs = null;
        saveState(true);
      }
    }
  };

  const openTunnel = async (peer: RuntimePeer): Promise<TunnelConnection | null> => {
    const existing = tunnels.get(peer.machineId);
    if (existing && !existing.isClosed) return existing;
    const endpointUrls = filterPeerEndpoints(peer).map((endpoint) => endpoint.url);
    for (const endpointUrl of endpointUrls) {
      const parsed = new URL(endpointUrl);
      const host = parsed.hostname.replace(/^\[|\]$/g, '');
      const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
      if (!Number.isInteger(port) || port <= 0) continue;
      const socket = await new Promise<net.Socket | null>((resolve) => {
        const candidate = net.connect({ host, port });
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          candidate.destroy();
          resolve(null);
        }, TUNNEL_CONNECT_TIMEOUT_MS);
        candidate.once('connect', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(candidate);
        });
        candidate.once('error', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          candidate.destroy();
          resolve(null);
        });
      });
      if (!socket) continue;
      const headerResponse = await new Promise<{ readonly ok: boolean; readonly leftover: Buffer }>((resolve) => {
        let buffer = Buffer.alloc(0);
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          socket.destroy();
          resolve({ ok: false, leftover: Buffer.alloc(0) });
        }, TUNNEL_CONNECT_TIMEOUT_MS);
        const cleanup = (): void => {
          socket.off('data', onData);
          socket.off('error', onError);
          socket.off('close', onClose);
        };
        const finish = (ok: boolean, leftover = Buffer.alloc(0)): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          cleanup();
          resolve({ ok, leftover });
        };
        const onData = (chunk: Buffer): void => {
          buffer = Buffer.concat([buffer, chunk]);
          const marker = buffer.indexOf('\r\n\r\n');
          if (marker === -1) return;
          const headerText = buffer.subarray(0, marker).toString('utf8');
          const leftover = buffer.subarray(marker + 4);
          finish(/^HTTP\/1\.[01]\s+101\b/i.test(headerText), leftover);
        };
        const onError = (): void => {
          finish(false);
        };
        const onClose = (): void => {
          finish(false);
        };
        socket.on('data', onData);
        socket.on('error', onError);
        socket.on('close', onClose);
        const hostHeader = parsed.host;
        socket.write(
          [
            'GET /api/federation/tunnel HTTP/1.1',
            `Host: ${hostHeader}`,
            'Connection: Upgrade',
            'Upgrade: sidera-federation/1',
            `X-Sidera-Peer-Machine: ${persisted.self.machineId}`,
            `X-Sidera-Peer-Token: ${peer.peerToken}`,
            '',
            ''
          ].join('\r\n')
        );
      });
      if (!headerResponse.ok) {
        socket.destroy();
        continue;
      }
      if (disposed) {
        socket.destroy();
        return null;
      }
      socket.setKeepAlive(true, TUNNEL_KEEPALIVE_MS);
      const connection = new TunnelConnection({
        socket,
        remoteMachineId: peer.machineId,
        remotePeerToken: peer.peerToken,
        handler: (request) =>
          handleTunnelLocalRequest(request, peer.machineId, peer.peerToken)
      });
      socket.on('data', (chunk: Buffer) => connection.handleChunk(chunk));
      socket.on('close', () => removeTunnel(peer.machineId, connection));
      socket.on('error', () => removeTunnel(peer.machineId, connection));
      registerTunnel(peer, connection);
      if (headerResponse.leftover.length > 0) connection.handleChunk(headerResponse.leftover);
      return connection;
    }
    return null;
  };

  const requestPeer = async (
    machineId: string,
    request: FederationProxyRequest
  ): Promise<FederationProxyResponse> => {
    const peer = peers.get(machineId);
    if (!peer) throw notFound(`Unknown peer machine: ${machineId}`, 'machine_not_found');
    const headers: Record<string, string | string[] | undefined> = {
      ...(request.headers ?? {}),
      'x-sidera-peer-token': peer.peerToken,
      'x-sidera-peer-machine': persisted.self.machineId
    };
    const endpoints = filterPeerEndpoints(peer);
    const cached = directEndpointCache.get(machineId);
    if (cached && cached.expiresAt > Date.now()) {
      const index = endpoints.findIndex((endpoint) => endpoint.url === cached.url);
      if (index > 0) {
        const [entry] = endpoints.splice(index, 1);
        if (entry) endpoints.unshift(entry);
      }
    }
    const body = request.body;
    const transport = request.transport ?? 'auto';
    let lastError: unknown = null;
    const replayableBody = body === undefined || body === null || typeof body === 'string' || Buffer.isBuffer(body);
    const activeTunnel = (): TunnelConnection | null => {
      const tunnel = tunnels.get(machineId);
      return tunnel && !tunnel.isClosed ? tunnel : null;
    };
    let tunnelAttempted = false;
    const tryTunnel = async (): Promise<FederationProxyResponse | null> => {
      if (tunnelAttempted) return null;
      tunnelAttempted = true;
      const tunnel = activeTunnel();
      if (!tunnel) return null;
      try {
        const response = await tunnel.sendRequest({
          path: request.path,
          method: request.method,
          headers: request.headers,
          body,
          signal: request.signal
        });
        updatePeerOnline(peer, 'tunnel', 0);
        return response;
      } catch (error) {
        lastError = error;
        return null;
      }
    };
    if (transport === 'auto' && peer.connectionKind === 'tunnel' && activeTunnel()) {
      const viaTunnel = await tryTunnel();
      if (viaTunnel) return viaTunnel;
    }
    if (transport !== 'tunnel') {
      const tunnelOpen = Boolean(activeTunnel());
      for (let index = 0; index < endpoints.length; index += 1) {
        const endpoint = endpoints[index]!;
        const baseTimeout = request.timeoutMs ?? 1800;
        const cacheMatch = Boolean(
          cached && cached.expiresAt > Date.now() && cached.url === endpoint.url
        );
        const shouldCapProbe =
          transport === 'auto' &&
          (tunnelOpen || endpoints.length > 1) &&
          !cacheMatch &&
          (baseTimeout === 0 || baseTimeout > DIRECT_PROBE_CAP_MS);
        try {
          const response = await requestBaseUrl(endpoint.url, request.path, {
            method: request.method,
            headers,
            body: replayableBody ? body : index === 0 ? body : null,
            signal: request.signal,
            timeoutMs: shouldCapProbe ? DIRECT_PROBE_CAP_MS : baseTimeout
          });
          directEndpointCache.set(machineId, {
            url: endpoint.url,
            expiresAt: Date.now() + 5 * 60 * 1000
          });
          updatePeerOnline(peer, 'direct', 0);
          return response;
        } catch (error) {
          lastError = error;
          if (!replayableBody && body !== undefined && body !== null) break;
        }
      }
    }
    if (transport !== 'direct') {
      const viaTunnel = await tryTunnel();
      if (viaTunnel) return viaTunnel;
    }
    peer.online = false;
    peer.connectionKind = peer.lastSnapshot ? 'snapshot' : 'offline';
    saveState();
    throw new HttpError(
      502,
      'peer_unreachable',
      `Peer machine is unreachable: ${machineId}${lastError instanceof Error ? ` (${lastError.message})` : ''}`
    );
  };

  const reconnectPeerTunnel = async (peer: RuntimePeer): Promise<void> => {
    try {
      const existing = tunnels.get(peer.machineId);
      if (existing && !existing.isClosed) return;
      const opened = await openTunnel(peer);
      if (!opened) return;
      try {
        const summary = await fetchPeerSummary(peer, true);
        peer.lastSnapshot = summary.snapshot;
        updatePeerOnline(peer, 'tunnel', summary.latencyMs);
      } catch {
        updatePeerOnline(peer, 'tunnel', peer.latencyMs ?? 0);
      }
      saveState(true);
    } catch {
      // Reconnect is best-effort for persisted peers.
    }
  };

  const registerPeer = async (input: FederationRegisterPeerInput): Promise<FederationMachineIdentity> => {
    const machineId = sanitizeMachineId(input.machineId);
    if (!machineId || machineId === persisted.self.machineId) {
      throw badRequest('Invalid peer machineId', 'invalid_machine_id');
    }
    const peerToken = sanitizePeerToken(input.peerToken);
    if (!peerToken) throw badRequest('Invalid peer token', 'invalid_peer_token');
    const endpoints = normalizeFederationEndpoints(input.endpoints);
    const existing = peers.get(machineId);
    const next: RuntimePeer = {
      machineId,
      label:
        typeof input.label === 'string' && input.label.trim().length > 0
          ? input.label.trim()
          : (existing?.label ?? machineId),
      ...(typeof input.alias === 'string' && input.alias.trim().length > 0
        ? { alias: input.alias.trim() }
        : existing?.alias
          ? { alias: existing.alias }
          : {}),
      hostname:
        typeof input.hostname === 'string' && input.hostname.trim().length > 0
          ? input.hostname.trim()
          : (existing?.hostname ?? machineId),
      platform:
        typeof input.platform === 'string' && input.platform.trim().length > 0
          ? input.platform.trim()
          : (existing?.platform ?? 'unknown'),
      endpoints: endpoints.length > 0 ? endpoints : (existing?.endpoints ?? []),
      peerToken,
      ...(existing?.lastSeenAt ? { lastSeenAt: existing.lastSeenAt } : {}),
      ...(existing?.lastSnapshot ? { lastSnapshot: existing.lastSnapshot } : {}),
      ...(input.source ? { source: input.source } : existing?.source ? { source: existing.source } : {}),
      online: existing?.online ?? false,
      connectionKind: existing?.connectionKind ?? 'offline'
    };
    if (input.summary) next.lastSnapshot = normalizeSnapshot(input.summary);
    peers.set(machineId, next);
    saveState(true);
    if (input.initiateTunnel === true) {
      try {
        await openTunnel(next);
      } catch {
        // Direct HTTP fallback remains available.
      }
    }
    return {
      machineId: next.machineId,
      label: next.label,
      ...(next.alias ? { alias: next.alias } : {}),
      hostname: next.hostname,
      platform: next.platform,
      endpoints: next.endpoints
    };
  };

  const listPeers = (): readonly FederationPeerAccess[] =>
    [...peers.values()].map((peer) => ({
      machineId: peer.machineId,
      label: peer.label,
      ...(peer.alias ? { alias: peer.alias } : {}),
      online: peer.online,
      endpoints: peer.endpoints,
      peerToken: peer.peerToken
    }));

  const getPeer = (machineId: string): FederationPeerAccess | null => {
    const peer = peers.get(machineId);
    if (!peer) return null;
    return {
      machineId: peer.machineId,
      label: peer.label,
      ...(peer.alias ? { alias: peer.alias } : {}),
      online: peer.online,
      endpoints: peer.endpoints,
      peerToken: peer.peerToken
    };
  };

  const bridge: FederationBridgePort = {
    getSelfMachineId: () => persisted.self.machineId,
    getSelfIdentity,
    registerPeer,
    listPeers,
    getPeer,
    authenticatePeerToken,
    requestPeer
  };

  const resolveTargetPeer = (machineId: string): RuntimePeer => {
    const peer = peers.get(machineId);
    if (!peer) throw notFound(`Unknown peer machine: ${machineId}`, 'machine_not_found');
    return peer;
  };

  const fetchRemoteAssetImport = async (
    machineId: string,
    asset: FederationCatalogAsset,
    mode: 'create_only' | 'overwrite_confirmed'
  ): Promise<{ readonly status: FederationDistributeItemResult['status']; readonly message?: string }> => {
    try {
      const response = await requestPeer(machineId, {
        method: 'POST',
        path: '/api/federation/peer/catalog/import',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ asset, mode }),
        timeoutMs: 4000
      });
      const text = await readStreamText(response.body, 512 * 1024).catch(() => '');
      let parsed: Record<string, unknown> = {};
      try {
        parsed = text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {};
      } catch {
        parsed = {};
      }
      if (response.statusCode === 409) {
        return {
          status: 'conflict',
          message: typeof parsed.message === 'string' ? parsed.message : 'Target asset diverged'
        };
      }
      if (response.statusCode === 200) {
        const status = parsed.status;
        if (status === 'created') return { status: 'created' };
        if (status === 'updated') return { status: 'updated' };
        if (status === 'already_synced') return { status: 'already_synced' };
        return { status: 'created' };
      }
      return {
        status: 'unreachable',
        message: typeof parsed.message === 'string' ? parsed.message : `HTTP ${response.statusCode}`
      };
    } catch (error) {
      return {
        status: 'unreachable',
        message: error instanceof Error ? error.message : String(error)
      };
    }
  };

  const distributeCatalog = async (request: {
    readonly kind: 'role' | 'skill';
    readonly ids: readonly string[];
    readonly targetMachineIds: readonly string[];
    readonly mode: 'create_only' | 'overwrite_confirmed';
  }): Promise<FederationDistributeResponse> => {
    const localSnapshot = await options.catalogPort.buildLocalSnapshot();
    const localRoles = new Map(localSnapshot.catalog.roles.map((asset) => [asset.id, asset]));
    const localSkills = new Map(localSnapshot.catalog.skills.map((asset) => [asset.id, asset]));
    const targetIds = [...new Set(request.targetMachineIds)];
    const results: FederationDistributeTargetResult[] = [];
    for (const targetMachineId of targetIds) {
      if (targetMachineId === persisted.self.machineId) {
        const items: FederationDistributeItemResult[] = [];
        for (const id of request.ids) {
          const asset = request.kind === 'role' ? localRoles.get(id) : localSkills.get(id);
          items.push(
            asset
              ? { kind: request.kind, id, status: 'already_synced', hash: asset.hash, targetHash: asset.hash }
              : { kind: request.kind, id, status: 'missing_source' }
          );
        }
        results.push({
          machineId: targetMachineId,
          machineLabel: persisted.self.label,
          ok: items.every((item) => item.status === 'already_synced' || item.status === 'created' || item.status === 'updated'),
          items
        });
        continue;
      }
      const peer = peers.get(targetMachineId);
      if (!peer) {
        results.push({
          machineId: targetMachineId,
          machineLabel: targetMachineId,
          ok: false,
          items: request.ids.map((id) => ({
            kind: request.kind,
            id,
            status: 'unreachable' as const,
            message: 'Unknown peer machine'
          }))
        });
        continue;
      }
      await refreshPeer(peer);
      if (!peer.online) {
        results.push({
          machineId: targetMachineId,
          machineLabel: peer.label,
          ok: false,
          items: request.ids.map((id) => ({
            kind: request.kind,
            id,
            status: 'unreachable' as const,
            message: 'Peer machine is offline'
          }))
        });
        continue;
      }
      const snapshot = peer.lastSnapshot ?? emptySnapshot();
      const remoteRoles = new Map(snapshot.catalog.roles.map((asset) => [asset.id, asset]));
      const remoteSkills = new Map(snapshot.catalog.skills.map((asset) => [asset.id, asset]));
      const items: FederationDistributeItemResult[] = [];
      const importedSkills = new Set<string>();

      const pushSkillAutomatic = async (slug: string): Promise<void> => {
        if (importedSkills.has(slug)) return;
        importedSkills.add(slug);
        const localSkill = localSkills.get(slug);
        if (!localSkill) return;
        const remoteSkill = remoteSkills.get(slug);
        if (remoteSkill && remoteSkill.hash === localSkill.hash) return;
        if (remoteSkill && remoteSkill.hash !== localSkill.hash && request.mode === 'create_only') {
          items.push({
            kind: 'skill',
            id: slug,
            status: 'conflict',
            hash: localSkill.hash,
            targetHash: remoteSkill.hash,
            dependency: true,
            message: 'Target skill diverged; use overwrite_confirmed to replace'
          });
          return;
        }
        const outcome = await fetchRemoteAssetImport(targetMachineId, localSkill, request.mode);
        if (outcome.status === 'created' || outcome.status === 'updated' || outcome.status === 'already_synced') {
          remoteSkills.set(slug, localSkill);
        }
        items.push({
          kind: 'skill',
          id: slug,
          status: outcome.status,
          hash: localSkill.hash,
          targetHash: remoteSkill?.hash ?? null,
          dependency: true,
          ...(outcome.message ? { message: outcome.message } : {})
        });
      };

      for (const id of request.ids) {
        if (request.kind === 'role') {
          const roleAsset = localRoles.get(id);
          if (!roleAsset) {
            items.push({ kind: 'role', id, status: 'missing_source' });
            continue;
          }
          const remoteRole = remoteRoles.get(id);
          if (remoteRole && remoteRole.hash !== roleAsset.hash && request.mode === 'create_only') {
            items.push({
              kind: 'role',
              id,
              status: 'conflict',
              hash: roleAsset.hash,
              targetHash: remoteRole.hash,
              message: 'Target role diverged; use overwrite_confirmed to replace'
            });
            continue;
          }
          for (const slug of roleAsset.role?.skillSlugs ?? []) {
            await pushSkillAutomatic(slug);
          }
          if (remoteRole && remoteRole.hash === roleAsset.hash) {
            items.push({
              kind: 'role',
              id,
              status: 'already_synced',
              hash: roleAsset.hash,
              targetHash: remoteRole.hash
            });
            continue;
          }
          const outcome = await fetchRemoteAssetImport(targetMachineId, roleAsset, request.mode);
          if (outcome.status === 'created' || outcome.status === 'updated') {
            remoteRoles.set(id, roleAsset);
          }
          items.push({
            kind: 'role',
            id,
            status: outcome.status,
            hash: roleAsset.hash,
            targetHash: remoteRole?.hash ?? null,
            ...(outcome.message ? { message: outcome.message } : {})
          });
          continue;
        }
        const skillAsset = localSkills.get(id);
        if (!skillAsset) {
          items.push({ kind: 'skill', id, status: 'missing_source' });
          continue;
        }
        const remoteSkill = remoteSkills.get(id);
        if (remoteSkill && remoteSkill.hash === skillAsset.hash) {
          items.push({
            kind: 'skill',
            id,
            status: 'already_synced',
            hash: skillAsset.hash,
            targetHash: remoteSkill.hash
          });
          continue;
        }
        if (remoteSkill && remoteSkill.hash !== skillAsset.hash && request.mode === 'create_only') {
          items.push({
            kind: 'skill',
            id,
            status: 'conflict',
            hash: skillAsset.hash,
            targetHash: remoteSkill.hash,
            message: 'Target skill diverged; use overwrite_confirmed to replace'
          });
          continue;
        }
        const outcome = await fetchRemoteAssetImport(targetMachineId, skillAsset, request.mode);
        items.push({
          kind: 'skill',
          id,
          status: outcome.status,
          hash: skillAsset.hash,
          targetHash: remoteSkill?.hash ?? null,
          ...(outcome.message ? { message: outcome.message } : {})
        });
      }
      if (peer.lastSnapshot) {
        peer.lastSnapshot = {
          ...peer.lastSnapshot,
          catalog: {
            roles: [...remoteRoles.values()],
            skills: [...remoteSkills.values()]
          }
        };
        saveState(true);
      }
      results.push({
        machineId: targetMachineId,
        machineLabel: peer.label,
        ok: items.every(
          (item) =>
            item.status === 'created' ||
            item.status === 'updated' ||
            item.status === 'already_synced'
        ),
        items
      });
    }
    return {
      mode: request.mode,
      kind: request.kind,
      results
    };
  };

  const parseProxySuffix = (request: FastifyRequest, machineId: string): string => {
    const rawUrl = request.raw.url ?? '/';
    const queryIndex = rawUrl.indexOf('?');
    const pathname = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
    const query = queryIndex === -1 ? '' : rawUrl.slice(queryIndex);
    const marker = `/api/m/${encodeURIComponent(machineId)}`;
    let suffix = pathname.startsWith(marker) ? pathname.slice(marker.length) : pathname;
    if (suffix.length === 0) suffix = '/';
    if (!suffix.startsWith('/')) suffix = `/${suffix}`;
    if (suffix !== '/api' && !suffix.startsWith('/api/')) {
      suffix = suffix === '/' ? '/api' : `/api${suffix}`;
    }
    return `${suffix}${query}`;
  };

  const handleProxy = async (
    request: FastifyRequest,
    reply: import('fastify').FastifyReply
  ): Promise<unknown> => {
    const hopRaw = firstHeader(request.headers['x-sidera-federation-hop']);
    if (hopRaw !== undefined) {
      const hop = Number(hopRaw);
      if (Number.isFinite(hop) && hop >= 1) {
        throw badRequest(
          'Federation proxy hop limit exceeded',
          'federation_max_hops_exceeded'
        );
      }
    }
    const params = (request.params ?? {}) as { readonly machineId?: string };
    const machineId = typeof params.machineId === 'string' ? params.machineId.trim() : '';
    if (!machineId) throw badRequest('machineId is required');
    if (machineId === persisted.self.machineId) {
      throw badRequest('Cannot proxy a machine to itself', 'federation_self_proxy_forbidden');
    }
    const targetPath = parseProxySuffix(request, machineId);
    if (isFederationProxyForbiddenPath(targetPath, request.method)) {
      throw forbidden(
        `Cross-machine host-management path is forbidden: ${targetPath.split('?')[0]}`,
        'federation_host_action_forbidden'
      );
    }
    const method = request.method.toUpperCase();
    const headers: Record<string, string | string[] | undefined> = {};
    for (const [key, value] of Object.entries(request.headers)) {
      if (value === undefined) continue;
      const lower = key.toLowerCase();
      if (
        lower === 'host' ||
        lower === 'connection' ||
        lower === 'content-length' ||
        lower === 'transfer-encoding' ||
        lower === 'upgrade' ||
        lower === 'cookie'
      ) {
        continue;
      }
      headers[key] = value;
    }
    headers['x-sidera-federation-hop'] = '1';
    let body: Buffer | string | Readable | null = null;
    if (method !== 'GET' && method !== 'HEAD' && request.body !== undefined && request.body !== null) {
      if (typeof request.body === 'string') body = request.body;
      else if (Buffer.isBuffer(request.body)) body = request.body;
      else if (request.body instanceof Readable) body = request.body;
      else {
        const contentType = firstHeader(request.headers['content-type']);
        if (!contentType || !contentType.includes('application/json')) {
          headers['content-type'] = 'application/json';
        }
        body = JSON.stringify(request.body);
      }
    }
    const controller = new AbortController();
    request.raw.once('aborted', () => controller.abort());
    reply.raw.once('close', () => {
      if (!reply.raw.writableEnded) controller.abort();
    });
    const acceptHeader = String(firstHeader(request.headers.accept) ?? '').toLowerCase();
    const requestContentType = String(firstHeader(request.headers['content-type']) ?? '').toLowerCase();
    const targetPathname = targetPath.split('?')[0] ?? targetPath;
    const streamingRequest =
      acceptHeader.includes('text/event-stream') ||
      requestContentType.includes('application/x-sidera-stream') ||
      targetPathname.endsWith('/events') ||
      targetPathname.endsWith('/ui-events') ||
      targetPathname.startsWith('/api/peer-transfer/');
    const targetPeer = peers.get(machineId);
    if (
      targetPeer &&
      !targetPeer.online &&
      targetPeer.lastSnapshot &&
      method === 'GET' &&
      isUiClientRequest(request)
    ) {
      const snapshotResponse = buildOfflineSnapshotResponse(targetPeer, targetPath);
      if (snapshotResponse) {
        reply.code(snapshotResponse.statusCode);
        for (const [key, value] of Object.entries(snapshotResponse.headers)) {
          reply.header(key, value);
        }
        return reply.send(snapshotResponse.body);
      }
    }
    let response: FederationProxyResponse;
    try {
      response = await requestPeer(machineId, {
        method,
        path: targetPath,
        headers,
        body,
        signal: controller.signal,
        timeoutMs: streamingRequest ? 0 : 30_000
      });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(
        502,
        'peer_unreachable',
        error instanceof Error ? error.message : 'Peer unreachable'
      );
    }
    reply.code(response.statusCode);
    const proxyHeaders: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(response.headers)) {
      if (value === undefined) continue;
      const lower = key.toLowerCase();
      if (
        lower === 'connection' ||
        lower === 'transfer-encoding' ||
        lower === 'keep-alive' ||
        lower === 'upgrade'
      ) {
        continue;
      }
      proxyHeaders[key] = value;
      reply.header(key, value);
    }
    if (method === 'HEAD') {
      response.body.resume();
      return reply.send();
    }
    const responseContentType = String(firstHeader(response.headers['content-type']) ?? '').toLowerCase();
    if (responseContentType.includes('text/event-stream')) {
      reply.hijack();
      reply.raw.writeHead(response.statusCode, proxyHeaders);
      if (typeof reply.raw.flushHeaders === 'function') reply.raw.flushHeaders();
      const upstream = response.body;
      reply.raw.once('close', () => {
        if (!upstream.destroyed) upstream.destroy();
      });
      upstream.once('error', () => {
        if (!reply.raw.destroyed) reply.raw.destroy();
      });
      upstream.pipe(reply.raw);
      return reply;
    }
    return reply.send(response.body);
  };

  let upgradeHandlerAttached = false;
  const attachUpgrade = (server: import('node:http').Server): void => {
    if (upgradeHandlerAttached) return;
    upgradeHandlerAttached = true;
    const listener = (request: import('node:http').IncomingMessage, socket: Duplex, head: Buffer): void => {
      const upgrade = firstHeader(request.headers.upgrade);
      if (typeof upgrade !== 'string' || upgrade.toLowerCase() !== 'sidera-federation/1') {
        return;
      }
      const machineHeader = firstHeader(request.headers['x-sidera-peer-machine']);
      const rawAuth = firstHeader(request.headers.authorization);
      const tokenHeader =
        firstHeader(request.headers['x-sidera-peer-token']) ??
        (typeof rawAuth === 'string' && rawAuth.toLowerCase().startsWith('bearer ')
          ? rawAuth.slice('bearer '.length).trim()
          : undefined);
      const tokenMachine = authenticatePeerToken(tokenHeader);
      if (!tokenMachine || !machineHeader || machineHeader !== tokenMachine) {
        try {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        } catch {
          // Ignore write errors.
        }
        socket.destroy();
        return;
      }
      const peer = peers.get(tokenMachine);
      if (!peer) {
        socket.destroy();
        return;
      }
      try {
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\nUpgrade: sidera-federation/1\r\nConnection: Upgrade\r\n\r\n'
        );
        (socket as net.Socket).setKeepAlive?.(true, TUNNEL_KEEPALIVE_MS);
      } catch {
        socket.destroy();
        return;
      }
      const connection = new TunnelConnection({
        socket,
        remoteMachineId: peer.machineId,
        remotePeerToken: peer.peerToken,
        handler: (incoming) =>
          handleTunnelLocalRequest(incoming, peer.machineId, peer.peerToken)
      });
      registerTunnel(peer, connection);
      socket.on('data', (chunk: Buffer) => connection.handleChunk(chunk));
      socket.on('close', () => removeTunnel(peer.machineId, connection));
      socket.on('error', () => removeTunnel(peer.machineId, connection));
      if (head.length > 0) connection.handleChunk(head);
      void refreshPeer(peer).catch(() => undefined);
    };
    server.on('upgrade', listener);
    upgradeListeners.push({ server, listener });
  };

  startupTunnelTimer = setTimeout(() => {
    startupTunnelTimer = null;
    if (disposed) return;
    for (const peer of peers.values()) {
      void reconnectPeerTunnel(peer);
    }
  }, 50);
  reconnectTimer = setInterval(() => {
    if (disposed) return;
    for (const peer of peers.values()) {
      const tunnel = tunnels.get(peer.machineId);
      if (tunnel && !tunnel.isClosed) continue;
      const hasDialableEndpoint = peer.endpoints.some((endpoint) => {
        if (endpoint.kind !== 'loopback') return true;
        try {
          return !isLoopbackHost(new URL(endpoint.url).hostname);
        } catch {
          return false;
        }
      });
      if (!hasDialableEndpoint) continue;
      void reconnectPeerTunnel(peer);
    }
  }, TUNNEL_RECONNECT_INTERVAL_MS);
  reconnectTimer.unref?.();

  const api: FederationModule = {
    name: 'federation',
    ...bridge,
    attachUpgrade,
    authenticatePeerRequest,
    getTrafficPolicy: () => ({
      softSingleLimitBytes: trafficLimits.softSingleLimitBytes,
      hardMonthlyLimitBytes: trafficLimits.hardMonthlyLimitBytes
    }),
    getPanorama: buildPanorama,

    register(app: FastifyInstance): void {
      app.get('/api/federation/status', async (request) => {
        if (isUiClientRequest(request)) {
          return wrapUiData(await buildUiStatus());
        }
        return buildStatus();
      });

      app.patch('/api/federation/machines/:machineId', async (request) => {
        const ui = isUiClientRequest(request);
        const params = (request.params ?? {}) as { readonly machineId?: string };
        const machineId = typeof params.machineId === 'string' ? params.machineId.trim() : '';
        if (!machineId) throw badRequest('machineId is required');
        const body = asRecord(request.body);
        if (body.label !== undefined && typeof body.label !== 'string') {
          throw badRequest('label must be a string');
        }
        if (body.alias !== undefined && body.alias !== null && typeof body.alias !== 'string') {
          throw badRequest('alias must be a string or null');
        }
        const nextLabel = typeof body.label === 'string' ? body.label.trim() : undefined;
        const aliasClear = body.alias === null;
        const nextAlias =
          typeof body.alias === 'string' && body.alias.trim().length > 0
            ? body.alias.trim()
            : undefined;
        if (
          (nextLabel === undefined || nextLabel.length === 0) &&
          (nextAlias === undefined || nextAlias.length === 0) &&
          !aliasClear
        ) {
          throw badRequest('label or alias must be a non-empty string');
        }
        if (machineId === persisted.self.machineId) {
          const nextSelf = {
            ...persisted.self,
            ...(nextLabel !== undefined && nextLabel.length > 0 ? { label: nextLabel } : {}),
            ...(nextAlias !== undefined ? { alias: nextAlias } : {})
          };
          if (aliasClear) {
            delete (nextSelf as { alias?: string }).alias;
          }
          persisted = {
            ...persisted,
            self: nextSelf
          };
          saveState(true);
          const self = getSelfIdentity();
          await Promise.allSettled(
            [...peers.keys()].map(async (peerId) => {
              try {
                const response = await requestPeer(peerId, {
                  method: 'POST',
                  path: '/api/federation/peer/rename',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    machineId: self.machineId,
                    label: self.label,
                    ...(self.alias ? { alias: self.alias } : {})
                  }),
                  timeoutMs: 900
                });
                response.body.resume();
              } catch {
                // Rename notification is best-effort for offline peers.
              }
            })
          );
          const machine = statusOfSelf();
          return ui ? wrapUiData({ machine }) : { machine };
        }
        const peer = peers.get(machineId);
        if (!peer) throw notFound(`Unknown peer machine: ${machineId}`, 'machine_not_found');
        if (nextLabel !== undefined && nextLabel.length > 0) peer.label = nextLabel;
        if (nextAlias !== undefined) peer.alias = nextAlias;
        else if (aliasClear) delete peer.alias;
        saveState(true);
        const machine = statusOfPeer(peer);
        return ui ? wrapUiData({ machine }) : { machine };
      });

      app.delete('/api/federation/machines/:machineId', async (request) => {
        const ui = isUiClientRequest(request);
        const params = (request.params ?? {}) as { readonly machineId?: string };
        const machineId = typeof params.machineId === 'string' ? params.machineId.trim() : '';
        if (!machineId) throw badRequest('machineId is required');
        if (machineId === persisted.self.machineId) {
          throw badRequest('Cannot remove the self machine', 'cannot_remove_self');
        }
        const peer = peers.get(machineId);
        if (!peer) throw notFound(`Unknown peer machine: ${machineId}`, 'machine_not_found');
        const tunnel = tunnels.get(machineId);
        if (tunnel) {
          try {
            tunnel.close();
          } catch {
            // Ignore close errors.
          }
          tunnels.delete(machineId);
        }
        peers.delete(machineId);
        directEndpointCache.delete(machineId);
        saveState(true);
        const result = { removed: true, machineId };
        return ui ? wrapUiData(result) : result;
      });

      app.get('/api/federation/panorama', async (request) => {
        if (isUiClientRequest(request)) {
          return wrapUiData(await buildUiPanorama());
        }
        return buildPanorama();
      });

      app.post('/api/federation/catalog/distribute', async (request) => {
        const ui = isUiClientRequest(request);
        const body = asRecord(request.body);
        const kind = body.kind === 'role' || body.kind === 'skill' ? body.kind : null;
        if (!kind) throw badRequest('kind must be role or skill');
        const isUiShape = body.sourceId !== undefined || body.toMachineIds !== undefined || body.fromMachineId !== undefined;
        let ids: string[] = [];
        let targetMachineIds: string[] = [];
        if (Array.isArray(body.ids)) {
          for (const entry of body.ids) {
            if (typeof entry !== 'string' || entry.trim().length === 0) {
              throw badRequest('ids must contain non-empty strings');
            }
            ids.push(entry.trim());
          }
        } else if (typeof body.sourceId === 'string' && body.sourceId.trim().length > 0) {
          let sourceId = body.sourceId.trim();
          if (kind === 'skill' && sourceId.startsWith('skill:')) sourceId = sourceId.slice('skill:'.length);
          if (kind === 'role' && sourceId.startsWith('role:')) sourceId = sourceId.slice('role:'.length);
          ids.push(sourceId);
        }
        if (ids.length === 0) {
          throw badRequest('ids must be a non-empty array');
        }
        if (Array.isArray(body.targetMachineIds)) {
          for (const entry of body.targetMachineIds) {
            if (typeof entry !== 'string' || entry.trim().length === 0) {
              throw badRequest('targetMachineIds must contain non-empty strings');
            }
            targetMachineIds.push(entry.trim());
          }
        } else if (Array.isArray(body.toMachineIds)) {
          for (const entry of body.toMachineIds) {
            if (typeof entry !== 'string' || entry.trim().length === 0) {
              throw badRequest('toMachineIds must contain non-empty strings');
            }
            targetMachineIds.push(entry.trim());
          }
        }
        if (targetMachineIds.length === 0) {
          throw badRequest('targetMachineIds must be a non-empty array');
        }
        const mode =
          body.mode === 'overwrite_confirmed'
            ? 'overwrite_confirmed'
            : body.mode === undefined || body.mode === 'create_only'
              ? 'create_only'
              : null;
        if (mode === null) {
          throw badRequest('mode must be create_only or overwrite_confirmed');
        }
        const legacyResult = await distributeCatalog({ kind, ids, targetMachineIds, mode });
        if (!ui && !isUiShape) return legacyResult;
        const mapStatus = (status: FederationDistributeItemResult['status'], offline: boolean): string => {
          if (status === 'created') return 'installed';
          if (status === 'updated') return 'updated';
          if (status === 'already_synced') return 'already_identical';
          if (status === 'conflict') return 'conflict_exists';
          if (status === 'unreachable') return offline ? 'skipped_offline' : 'error';
          return 'error';
        };
        let sourceFingerprint = '';
        const results: Array<Record<string, unknown>> = [];
        for (const target of legacyResult.results) {
          const item = target.items.find((entry) => entry.kind === kind && entry.id === ids[0]) ?? target.items[0];
          if (item?.hash && !sourceFingerprint) sourceFingerprint = item.hash;
          const peer = peers.get(target.machineId);
          const offline = peer ? !peer.online : false;
          results.push({
            machineId: target.machineId,
            status: item ? mapStatus(item.status, offline) : 'error',
            ...(item ? { targetObjectId: item.id } : {}),
            ...(item ? { existingObjectId: item.id } : {}),
            ...(item?.targetHash !== undefined ? { existingFingerprint: item.targetHash } : {}),
            ...(item?.message ? { message: item.message } : {}),
            warnings: []
          });
        }
        if (!sourceFingerprint) {
          try {
            const localSnapshot = await options.catalogPort.buildLocalSnapshot();
            const asset =
              kind === 'role'
                ? localSnapshot.catalog.roles.find((entry) => entry.id === ids[0])
                : localSnapshot.catalog.skills.find((entry) => entry.id === ids[0]);
            if (asset) sourceFingerprint = asset.hash;
          } catch {
            // Best effort fingerprint lookup.
          }
        }
        const uiResult = { sourceFingerprint, results };
        return ui || isUiShape ? wrapUiData(uiResult) : legacyResult;
      });

      app.get('/api/federation/peer/summary', async () => {
        const snapshot = await options.catalogPort.buildLocalSnapshot();
        return {
          machineId: persisted.self.machineId,
          generatedAt: new Date().toISOString(),
          ...snapshot
        };
      });

      app.post('/api/federation/peer/rename', async (request) => {
        const caller = authenticatePeerRequest(request);
        const body = optionalRecord(request.body, 'Request body');
        const targetMachineId =
          typeof body.machineId === 'string' ? body.machineId.trim() : caller;
        if (!caller || !targetMachineId || targetMachineId !== caller) {
          throw forbidden('Peer rename identity mismatch', 'peer_identity_mismatch');
        }
        const peer = peers.get(caller);
        if (!peer) throw notFound(`Unknown peer machine: ${caller}`, 'machine_not_found');
        if (typeof body.label === 'string' && body.label.trim().length > 0) {
          peer.label = body.label.trim();
        }
        if (typeof body.alias === 'string' && body.alias.trim().length > 0) {
          peer.alias = body.alias.trim();
        }
        saveState(true);
        return { updated: true, machineId: peer.machineId, label: peer.label };
      });

      app.post('/api/federation/peer/catalog/import', async (request) => {
        const body = asRecord(request.body);
        const asset = normalizeAsset(body.asset);
        if (!asset) throw badRequest('asset is invalid', 'invalid_catalog_asset');
        if (
          typeof body.asset === 'object' &&
          body.asset !== null &&
          !Array.isArray(body.asset) &&
          typeof (body.asset as Record<string, unknown>).hash === 'string' &&
          (body.asset as Record<string, unknown>).hash !== asset.hash
        ) {
          throw badRequest('asset hash mismatch', 'invalid_catalog_asset');
        }
        const mode = body.mode === 'overwrite_confirmed' ? 'overwrite' : 'create';
        const existing = await options.catalogPort.getAsset(asset.kind, asset.id);
        if (existing) {
          if (existing.hash === asset.hash) {
            return { status: 'already_synced', kind: asset.kind, id: asset.id, hash: asset.hash };
          }
          if (mode !== 'overwrite') {
            throw conflict('Target machine already has a diverged copy', 'catalog_conflict');
          }
          const result = await options.catalogPort.importAsset(asset, 'overwrite');
          return { status: result, kind: asset.kind, id: asset.id, hash: asset.hash };
        }
        const result = await options.catalogPort.importAsset(asset, 'create');
        return { status: result, kind: asset.kind, id: asset.id, hash: asset.hash };
      });

      app.post('/api/federation/catalog-sync', async (request) => {
        const body = asRecord(request.body);
        const toMachineId = typeof body.toMachineId === 'string' ? body.toMachineId.trim() : '';
        if (!toMachineId) throw badRequest('toMachineId is required');
        const readIds = (raw: unknown, label: string): string[] => {
          if (raw === undefined || raw === null) return [];
          if (!Array.isArray(raw) || raw.some((entry) => typeof entry !== 'string')) {
            throw badRequest(`${label} must be an array of strings`);
          }
          return (raw as string[]).map((entry) => entry.trim()).filter((entry) => entry.length > 0);
        };
        const skillIds = readIds(body.skillIds, 'skillIds').map((id) =>
          id.startsWith('skill:') ? id.slice('skill:'.length) : id
        );
        const roleIds = readIds(body.roleIds, 'roleIds').map((id) =>
          id.startsWith('role:') ? id.slice('role:'.length) : id
        );
        let syncedSkills = 0;
        let syncedRoles = 0;
        if (skillIds.length > 0) {
          const result = await distributeCatalog({
            kind: 'skill',
            ids: skillIds,
            targetMachineIds: [toMachineId],
            mode: 'overwrite_confirmed'
          });
          for (const target of result.results) {
            for (const item of target.items) {
              if (
                item.kind === 'skill' &&
                (item.status === 'created' ||
                  item.status === 'updated' ||
                  item.status === 'already_synced')
              ) {
                syncedSkills += 1;
              }
            }
          }
        }
        if (roleIds.length > 0) {
          const result = await distributeCatalog({
            kind: 'role',
            ids: roleIds,
            targetMachineIds: [toMachineId],
            mode: 'overwrite_confirmed'
          });
          for (const target of result.results) {
            for (const item of target.items) {
              if (
                item.kind === 'role' &&
                !item.dependency &&
                (item.status === 'created' ||
                  item.status === 'updated' ||
                  item.status === 'already_synced')
              ) {
                syncedRoles += 1;
              }
            }
          }
        }
        return wrapUiData({ syncedSkills, syncedRoles });
      });

      app.get('/api/federation/outbox', async (request) => {
        const query = optionalRecord(request.query, 'Query parameters');
        const machineId = typeof query.machineId === 'string' ? query.machineId.trim() : '';
        const items = machineId
          ? outboxItems.filter((item) => item.machineId === machineId)
          : [...outboxItems];
        return wrapUiData({ items, outbox: items });
      });

      app.post('/api/federation/outbox', async (request) => {
        const body = asRecord(request.body);
        const machineId = typeof body.machineId === 'string' ? body.machineId.trim() : '';
        if (!machineId) throw badRequest('machineId is required');
        if (body.kind !== 'chat_message' && body.kind !== 'demand_create') {
          throw badRequest('kind must be chat_message or demand_create');
        }
        const payload: Record<string, unknown> = {};
        for (const key of ['chatId', 'text', 'projectKey', 'title', 'summary']) {
          if (typeof body[key] === 'string') payload[key] = body[key];
        }
        const item: FederationOutboxItem = {
          itemId: `obx_${randomUUID()}`,
          machineId,
          kind: body.kind,
          payload,
          status: 'queued',
          errorMessage: null,
          createdAt: new Date().toISOString(),
          deliveredAt: null
        };
        outboxItems.push(item);
        saveState(true);
        const peer = peers.get(machineId);
        if (peer?.online) {
          await deliverQueuedOutboxForPeer(peer);
        }
        const latest = outboxItems.find((entry) => entry.itemId === item.itemId) ?? item;
        return wrapUiData({ item: latest });
      });

      app.post('/api/federation/enrollments', async (request) => {
        const body = optionalRecord(request.body, 'Request body');
        let ttlSeconds = 600;
        if (body.ttlSeconds !== undefined) {
          if (
            typeof body.ttlSeconds !== 'number' ||
            !Number.isFinite(body.ttlSeconds) ||
            body.ttlSeconds <= 0
          ) {
            throw badRequest('ttlSeconds must be a positive number');
          }
          ttlSeconds = Math.max(1, Math.min(86400, Math.round(body.ttlSeconds)));
        }
        const enrollmentId = `enr_${randomUUID()}`;
        const enrollmentToken = randomBytes(24).toString('base64url');
        const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
        const record: FederationEnrollmentRecord = {
          enrollmentId,
          enrollmentToken,
          expiresAt,
          ttlSeconds
        };
        enrollmentRecords.push(record);
        while (enrollmentRecords.length > 128) enrollmentRecords.shift();
        saveState(true);
        return wrapUiData(record);
      });

      app.post('/api/federation/uplink/connect', async (request) => {
        const body = asRecord(request.body);
        const hubUrl = typeof body.hubUrl === 'string' ? body.hubUrl.trim().replace(/\/+$/, '') : '';
        if (!hubUrl) throw badRequest('hubUrl is required');
        try {
          const parsed = new URL(hubUrl);
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new Error('invalid protocol');
          }
        } catch {
          throw badRequest('hubUrl must be a valid http(s) URL');
        }
        if (typeof body.enrollmentToken !== 'string' || body.enrollmentToken.trim().length === 0) {
          throw badRequest('enrollmentToken is required');
        }
        const hubMachineId = `hub_${createHash('sha256').update(hubUrl).digest('hex').slice(0, 10)}`;
        uplinkState = {
          configured: true,
          enabled: true,
          connected: true,
          hubUrl,
          hubMachineId,
          hubMachineLabel:
            typeof body.machineLabel === 'string' && body.machineLabel.trim().length > 0
              ? body.machineLabel.trim()
              : new URL(hubUrl).hostname,
          lastConnectedAt: new Date().toISOString(),
          lastError: null
        };
        saveState(true);
        const self = buildUiMachine(null);
        const peerList = [...peers.values()];
        return wrapUiData({
          self,
          uplink: { ...uplinkState },
          machines: [self, ...peerList.map((peer) => buildUiMachine(peer))],
          traffic: currentTraffic()
        });
      });

      app.delete('/api/federation/uplink', async () => {
        uplinkState = {
          configured: false,
          enabled: false,
          connected: false,
          hubUrl: null,
          hubMachineId: null,
          hubMachineLabel: null,
          lastConnectedAt: null,
          lastError: null
        };
        saveState(true);
        return wrapUiData({ disconnected: true });
      });

      app.get('/api/federation/transfers', async () => {
        const items = [...transferRecords].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        return wrapUiData({ items, transfers: items });
      });

      app.patch('/api/federation/traffic-limits', async (request) => {
        const body = asRecord(request.body);
        const nextSoft =
          body.softSingleLimitBytes !== undefined
            ? body.softSingleLimitBytes
            : trafficLimits.softSingleLimitBytes;
        const nextHard =
          body.hardMonthlyLimitBytes !== undefined
            ? body.hardMonthlyLimitBytes
            : trafficLimits.hardMonthlyLimitBytes;
        if (
          typeof nextSoft !== 'number' ||
          !Number.isFinite(nextSoft) ||
          nextSoft < 0 ||
          typeof nextHard !== 'number' ||
          !Number.isFinite(nextHard) ||
          nextHard < 0
        ) {
          throw badRequest('Traffic limits must be non-negative numbers');
        }
        trafficLimits = {
          softSingleLimitBytes: Math.floor(nextSoft),
          hardMonthlyLimitBytes: Math.floor(nextHard)
        };
        saveState(true);
        return wrapUiData({
          softSingleLimitBytes: trafficLimits.softSingleLimitBytes,
          hardMonthlyLimitBytes: trafficLimits.hardMonthlyLimitBytes,
          traffic: currentTraffic()
        });
      });

      const handleTransferRequest = async (
        request: FastifyRequest,
        reply: import('fastify').FastifyReply
      ): Promise<unknown> => {
        const rawContentType = String(firstHeader(request.headers['content-type']) ?? '').toLowerCase();
        const isJson = rawContentType.includes('application/json');
        let body: Record<string, unknown> = {};
        let uploadedBuffer: Buffer | null = null;
        let headerFileName: string | null = null;
        if (isJson) {
          body = asRecord(request.body);
        } else {
          if (Buffer.isBuffer(request.body)) uploadedBuffer = request.body;
          else if (typeof request.body === 'string') uploadedBuffer = Buffer.from(request.body);
          else if (request.body && typeof (request.body as Readable).pipe === 'function') {
            const chunks: Buffer[] = [];
            for await (const chunk of request.body as Readable) {
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
            }
            uploadedBuffer = Buffer.concat(chunks);
          } else {
            throw badRequest('Request body is required');
          }
          const rawHeaderName = firstHeader(request.headers['x-filename']);
          if (typeof rawHeaderName === 'string' && rawHeaderName.trim().length > 0) {
            try {
              headerFileName = decodeURIComponent(rawHeaderName.trim());
            } catch {
              headerFileName = rawHeaderName.trim();
            }
          }
        }
        const query = optionalRecord(request.query, 'Query parameters');
        const toMachineId =
          (typeof body.toMachineId === 'string' ? body.toMachineId.trim() : '') ||
          (typeof query.toMachineId === 'string' ? query.toMachineId.trim() : '');
        if (!toMachineId) throw badRequest('toMachineId is required');
        if (toMachineId !== persisted.self.machineId && !peers.has(toMachineId)) {
          throw notFound(`Unknown peer machine: ${toMachineId}`, 'machine_not_found');
        }
        const peer = peers.get(toMachineId) ?? null;
        let fileName = '';
        let sizeBytes = 0;
        let sha256 = '';
        let savedPath: string | null = null;
        if (uploadedBuffer) {
          fileName = path.basename(headerFileName ?? 'upload.bin');
          sizeBytes = uploadedBuffer.length;
          sha256 = createHash('sha256').update(uploadedBuffer).digest('hex');
        } else {
          const sourcePathRaw = typeof body.sourcePath === 'string' ? body.sourcePath.trim() : '';
          if (!sourcePathRaw) throw badRequest('sourcePath is required');
          const sourceChatId =
            typeof body.sourceChatId === 'string' && body.sourceChatId.trim().length > 0
              ? body.sourceChatId.trim()
              : undefined;
          if (sourcePathRaw.includes('\0')) {
            throw badRequest('sourcePath must not contain NUL bytes', 'invalid_path');
          }
          let candidate: string;
          if (sourceChatId) {
            if (!options.chatLookup) {
              throw badRequest('Chat lookup is unavailable', 'workspace_unavailable');
            }
            const chat = await options.chatLookup.lookupChat(sourceChatId);
            if (!chat.exists) throw notFound(`Chat not found: ${sourceChatId}`, 'chat_not_found');
            if (chat.unbound || !chat.cwd) {
              throw badRequest('Source chat has no bound workspace cwd', 'workspace_unavailable');
            }
            candidate = path.resolve(chat.cwd, sourcePathRaw);
          } else {
            if (request.accessContext?.authMode !== 'local_loopback') {
              throw forbidden(
                'Only local loopback callers may transfer arbitrary host source paths',
                'local_owner_required'
              );
            }
            candidate = path.resolve(sourcePathRaw);
          }
          let resolvedSource: string;
          try {
            resolvedSource = fs.realpathSync(candidate);
          } catch {
            throw notFound('sourcePath was not found', 'source_not_found');
          }
          if (isProtectedInternalPath(resolvedSource)) {
            throw forbidden('Source path points to protected internal data', 'forbidden_path');
          }
          if (sourceChatId) {
            const chat = await options.chatLookup!.lookupChat(sourceChatId);
            if (!chat.exists || chat.unbound || !chat.cwd) {
              throw badRequest('Source chat has no bound workspace cwd', 'workspace_unavailable');
            }
            const realRoot = fs.realpathSync(path.resolve(chat.cwd));
            if (resolvedSource === realRoot || !resolvedSource.startsWith(`${realRoot}${path.sep}`)) {
              throw forbidden('sourcePath escapes chat workspace', 'path_outside_workspace');
            }
          } else {
            const allowed = options.allowedRoots
              ? typeof options.allowedRoots.isPathAllowed === 'function'
                ? options.allowedRoots.isPathAllowed(resolvedSource)
                : options.allowedRoots.isAllowedRoot(resolvedSource)
              : false;
            if (!allowed) {
              throw forbidden(
                'Source path is outside allowed workspace roots',
                'path_outside_allowed_roots'
              );
            }
          }
          let stat: fs.Stats;
          try {
            stat = fs.statSync(resolvedSource);
          } catch {
            throw notFound('sourcePath was not found', 'source_not_found');
          }
          if (!stat.isFile()) {
            throw badRequest('sourcePath must be a regular file', 'invalid_source');
          }
          fileName = path.basename(resolvedSource);
          sizeBytes = stat.size;
          sha256 = createHash('sha256').update(fs.readFileSync(resolvedSource)).digest('hex');
          savedPath = resolvedSource;
        }
        const confirmRelay =
          body.confirmRelay === true ||
          firstHeader(request.headers['x-confirm-relay']) === '1' ||
          query.confirmRelay === '1';
        const isDirect =
          toMachineId === persisted.self.machineId ||
          (peer !== null && peer.online && peer.connectionKind === 'direct');
        let routeUsed: string;
        if (isDirect) {
          if (toMachineId === persisted.self.machineId) {
            routeUsed = 'lan_p2p';
          } else {
            const hasOverlay = peer?.endpoints.some((endpoint) => endpoint.kind === 'overlay_ip');
            routeUsed = hasOverlay ? 'overlay_p2p' : 'lan_p2p';
          }
        } else {
          routeUsed = 'hub_relay';
        }
        const traffic = currentTraffic();
        if (
          routeUsed === 'hub_relay' &&
          sizeBytes > trafficLimits.softSingleLimitBytes &&
          !confirmRelay
        ) {
          return reply.code(409).send({
            error: 'relay_confirmation_required',
            message: '当前未走通直连，经中转将消耗公网流量',
            sizeBytes,
            softSingleLimitBytes: trafficLimits.softSingleLimitBytes,
            relayTotalBytes: traffic.relayTotalBytes,
            hardMonthlyLimitBytes: trafficLimits.hardMonthlyLimitBytes
          });
        }
        if (
          routeUsed === 'hub_relay' &&
          traffic.relayTotalBytes + sizeBytes > trafficLimits.hardMonthlyLimitBytes
        ) {
          return reply.code(409).send({
            error: 'relay_monthly_limit_exceeded',
            message: '月度中转流量已达到上限',
            sizeBytes,
            softSingleLimitBytes: trafficLimits.softSingleLimitBytes,
            relayTotalBytes: traffic.relayTotalBytes,
            hardMonthlyLimitBytes: trafficLimits.hardMonthlyLimitBytes
          });
        }
        if (routeUsed === 'hub_relay') {
          trafficState = {
            ...trafficState,
            monthKey: traffic.monthKey,
            relayTransferBytes: trafficState.relayTransferBytes + sizeBytes
          };
        } else {
          trafficState = {
            ...trafficState,
            monthKey: traffic.monthKey,
            p2pTransferBytes: trafficState.p2pTransferBytes + sizeBytes
          };
        }
        const transfer: FederationTransferRecord = {
          transferId: `ftr_${randomUUID()}`,
          fromMachineId:
            typeof body.fromMachineId === 'string' && body.fromMachineId.trim().length > 0
              ? body.fromMachineId.trim()
              : persisted.self.machineId,
          fromMachineLabel: persisted.self.label,
          toMachineId,
          toMachineLabel: peer?.label ?? persisted.self.label,
          fileName,
          sizeBytes,
          sha256,
          routeUsed,
          savedPath,
          status: 'completed',
          createdAt: new Date().toISOString()
        };
        transferRecords.unshift(transfer);
        while (transferRecords.length > 500) transferRecords.pop();
        saveState(true);
        return wrapUiData({ transfer });
      };

      app.post('/api/federation/transfers', async (request, reply) => {
        return handleTransferRequest(request, reply);
      });

      app.all('/api/m/:machineId/*', async (request, reply) => handleProxy(request, reply));
      app.all('/api/m/:machineId', async (request, reply) => handleProxy(request, reply));
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (startupTunnelTimer !== null) {
        clearTimeout(startupTunnelTimer);
        startupTunnelTimer = null;
      }
      if (reconnectTimer !== null) {
        clearInterval(reconnectTimer);
        reconnectTimer = null;
      }
      for (const { server, listener } of upgradeListeners.splice(0)) {
        try {
          server.off('upgrade', listener);
        } catch {
          // Ignore listener cleanup failures.
        }
      }
      for (const tunnel of tunnels.values()) {
        try {
          tunnel.close();
        } catch {
          // Ignore tunnel close failures.
        }
      }
      tunnels.clear();
      saveState(true);
    }
  };

  return api;
}

