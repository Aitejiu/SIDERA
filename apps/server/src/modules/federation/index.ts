import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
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

export interface FederationModuleOptions {
  readonly dataDir: string;
  readonly catalogPort: FederationCatalogPort;
  readonly getBaseUrl: () => string;
  readonly networkInterfacesProvider?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  readonly machineLabel?: string;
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
}

interface RuntimePeer extends PersistedPeer {
  online: boolean;
  connectionKind: 'direct' | 'tunnel' | 'snapshot' | 'offline';
}

const MAX_SUMMARY_BYTES = 12 * 1024 * 1024;
const PEER_SUMMARY_TIMEOUT_MS = 1100;
const TUNNEL_CONNECT_TIMEOUT_MS = 900;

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
      ...(typeof record.version === 'string' ? { version: record.version } : {})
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
  return { kind: 'skill', id, hash, skill };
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
  const statePath = path.join(path.resolve(options.dataDir), 'l4', 'federation.json');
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
    return {
      version: 1,
      self: {
        machineId,
        label,
        ...(alias ? { alias } : {}),
        hostname: os.hostname() || 'localhost',
        platform: process.platform
      },
      peers
    };
  };

  let persisted = loadState();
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

  const saveState = (force = false): void => {
    if (disposed) return;
    const now = Date.now();
    if (!force && now - lastPersistAt < 150) return;
    lastPersistAt = now;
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
      }))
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
    try {
      const parsed = new URL(baseUrl);
      baseUrl = `${parsed.protocol}//${parsed.host}`;
    } catch {
      baseUrl = 'http://127.0.0.1:4520';
    }
    const port = parseUrlPort(baseUrl);
    const interfaces = (options.networkInterfacesProvider ?? os.networkInterfaces)();
    const endpoints: FederationEndpoint[] = [];
    const seen = new Set<string>();
    const push = (kind: FederationEndpointKind, url: string, label?: string): void => {
      if (seen.has(url)) return;
      seen.add(url);
      endpoints.push({ kind, url, ...(label ? { label } : {}) });
    };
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
    const endpoints = [...peer.endpoints];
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
    const nameMap = new Map<string, string>();
    const kinds: Array<{ kind: 'role' | 'skill'; id: string; asset: FederationCatalogAsset }> = [];
    for (const machineId of machineIds) {
      const snapshot = snapshots.get(machineId) ?? emptySnapshot();
      for (const asset of snapshot.catalog.roles) {
        let perMachine = present.get(`role:${asset.id}`);
        if (!perMachine) {
          perMachine = new Map<string, string>();
          present.set(`role:${asset.id}`, perMachine);
          kinds.push({ kind: 'role', id: asset.id, asset });
        }
        perMachine.set(machineId, asset.hash);
        if (!firstHash.has(`role:${asset.id}`)) firstHash.set(`role:${asset.id}`, asset.hash);
        if (asset.role?.name && !nameMap.has(`role:${asset.id}`)) {
          nameMap.set(`role:${asset.id}`, asset.role.name);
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
        if (!firstHash.has(key)) firstHash.set(key, asset.hash);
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
      const instanceRecord: Record<string, { readonly present: boolean; readonly hash: string | null; readonly state: 'present' | 'missing' | 'diverged' }> = {};
      for (const machineId of machineIds) {
        const hash = perMachine.get(machineId) ?? null;
        const state: 'present' | 'missing' | 'diverged' =
          hash === null ? 'missing' : canonical === undefined || hash === canonical ? 'present' : 'diverged';
        hashes[machineId] = hash;
        states[machineId] = state;
        machines[machineId] = state;
        instanceRecord[machineId] = { present: hash !== null, hash, state };
      }
      for (const [machineId, value] of Object.entries(instanceRecord)) {
        (instances as Record<string, FederationCatalogMatrixEntry['instances'][string]>)[machineId] = value;
      }
      built.push({
        kind: item.kind,
        id: item.id,
        slug: item.id,
        ...(nameMap.has(key) ? { name: `${nameMap.get(key)}` } : {}),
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
      const installedRuntimes = snapshot.runtimes.filter((runtime) => runtime.installed !== false);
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
    const endpointUrls = peer.endpoints
      .map((endpoint) => endpoint.url)
      .filter((url) => {
        try {
          const parsed = new URL(url);
          return parsed.protocol === 'http:' || parsed.protocol === 'https:';
        } catch {
          return false;
        }
      });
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
    const endpoints = [...peer.endpoints];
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
    if (transport !== 'tunnel') {
      for (let index = 0; index < endpoints.length; index += 1) {
        const endpoint = endpoints[index]!;
        try {
          const response = await requestBaseUrl(endpoint.url, request.path, {
            method: request.method,
            headers,
            body: replayableBody ? body : index === 0 ? body : null,
            signal: request.signal,
            timeoutMs: request.timeoutMs ?? 1800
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
      const tunnel = tunnels.get(machineId);
      if (tunnel && !tunnel.isClosed) {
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
        }
      }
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
      void (async () => {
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
          // Startup reconnect is best-effort for persisted peers.
        }
      })();
    }
  }, 50);

  const api: FederationModule = {
    name: 'federation',
    ...bridge,
    attachUpgrade,
    authenticatePeerRequest,
    getPanorama: buildPanorama,

    register(app: FastifyInstance): void {
      app.get('/api/federation/status', async () => buildStatus());

      app.patch('/api/federation/machines/:machineId', async (request) => {
        const params = (request.params ?? {}) as { readonly machineId?: string };
        const machineId = typeof params.machineId === 'string' ? params.machineId.trim() : '';
        if (!machineId) throw badRequest('machineId is required');
        const body = asRecord(request.body);
        const labelRaw = body.label !== undefined ? body.label : body.alias;
        if (body.label !== undefined && typeof body.label !== 'string') {
          throw badRequest('label must be a string');
        }
        if (body.alias !== undefined && typeof body.alias !== 'string') {
          throw badRequest('alias must be a string');
        }
        const nextLabel = typeof body.label === 'string' ? body.label.trim() : undefined;
        const nextAlias = typeof body.alias === 'string' ? body.alias.trim() : undefined;
        if ((nextLabel === undefined || nextLabel.length === 0) && (nextAlias === undefined || nextAlias.length === 0)) {
          throw badRequest('label or alias must be a non-empty string');
        }
        if (machineId === persisted.self.machineId) {
          persisted = {
            ...persisted,
            self: {
              ...persisted.self,
              ...(nextLabel !== undefined && nextLabel.length > 0 ? { label: nextLabel } : {}),
              ...(nextAlias !== undefined && nextAlias.length > 0 ? { alias: nextAlias } : {})
            }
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
          return { machine: statusOfSelf() };
        }
        const peer = peers.get(machineId);
        if (!peer) throw notFound(`Unknown peer machine: ${machineId}`, 'machine_not_found');
        if (nextLabel !== undefined && nextLabel.length > 0) peer.label = nextLabel;
        if (nextAlias !== undefined && nextAlias.length > 0) peer.alias = nextAlias;
        saveState(true);
        return { machine: statusOfPeer(peer) };
      });

      app.delete('/api/federation/machines/:machineId', async (request) => {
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
        return { removed: true, machineId };
      });

      app.get('/api/federation/panorama', async () => buildPanorama());

      app.post('/api/federation/catalog/distribute', async (request) => {
        const body = asRecord(request.body);
        const kind = body.kind === 'role' || body.kind === 'skill' ? body.kind : null;
        if (!kind) throw badRequest('kind must be role or skill');
        if (!Array.isArray(body.ids) || body.ids.length === 0) {
          throw badRequest('ids must be a non-empty array');
        }
        const ids: string[] = [];
        for (const entry of body.ids) {
          if (typeof entry !== 'string' || entry.trim().length === 0) {
            throw badRequest('ids must contain non-empty strings');
          }
          ids.push(entry.trim());
        }
        if (!Array.isArray(body.targetMachineIds) || body.targetMachineIds.length === 0) {
          throw badRequest('targetMachineIds must be a non-empty array');
        }
        const targetMachineIds: string[] = [];
        for (const entry of body.targetMachineIds) {
          if (typeof entry !== 'string' || entry.trim().length === 0) {
            throw badRequest('targetMachineIds must contain non-empty strings');
          }
          targetMachineIds.push(entry.trim());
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
        return distributeCatalog({ kind, ids, targetMachineIds, mode });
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

