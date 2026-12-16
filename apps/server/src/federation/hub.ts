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

import type { ResourceSummary, RoleSummary, RuntimeConfigSummary } from '@sidera/catalog';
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
  computeRoleDefinitionFingerprint,
  encodeFederationFrame,
  normalizeRoleNameForAsset,
  normalizeSkillSlugForAsset,
  sanitizeFederationAlias,
  sanitizeFederationLabel,
  writeFederationFrame,
  type AssetApplyOutcome,
  type AssetApplyRequest,
  type CatalogDistributeResult,
  type DistributionAssetKind,
  type DistributionMode,
  type DistributionTargetResult,
  type DistributableAssetExport,
  type FederatedAuthMode,
  type FederationFrame,
  type FederationMachineSnapshot,
  type FederationPanorama,
  type PanoramaMachine,
  type PanoramaRoleAsset,
  type PanoramaSkillAsset,
  type PortableCatalogBundle
} from './protocol.js';
import {
  SqliteFederationStore,
  type FederationMachineIdentityOverlay,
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
  applyDistributedAsset,
  collectMachineSnapshot,
  ensureFederationHopToken,
  exportDistributableAsset,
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
  type UplinkHttpStreamHandle,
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
  readonly alias: string | null;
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

export type FederationMachine = MachineSummaryDto;

export interface FederationStatusDto {
  readonly self: {
    readonly machineId: string;
    readonly label: string;
    readonly alias: string | null;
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

interface IncomingHopRequest {
  readonly bodyStream?: PassThrough;
  readonly abort: () => void;
  readonly forwardChunk?: (chunk: Buffer) => void;
  readonly forwardEnd?: (error?: string) => void;
}

interface ActiveTunnelSession {
  readonly machineId: string;
  readonly socket: Socket;
  readonly connectedAt: string;
  lastTouchSaveMs: number;
  readonly pendingRpcs: Map<string, Deferred<FederationFrame>>;
  readonly pendingStreams: Map<string, PendingTunnelHttpStream>;
  readonly incomingRequests: Map<string, IncomingHopRequest>;
}

interface ProjectedChat {
  readonly chatId: string;
  readonly title: string;
  readonly roleId: string | null;
  readonly directory: string | null;
  readonly topic: string | null;
  readonly subtopic: string | null;
  readonly branch: string | null;
  readonly repoRoot: string | null;
  readonly isWorktree: boolean;
  readonly pinnedAt: string | null;
  readonly status: string;
  readonly runState: string | null;
  readonly isRunning: boolean;
  readonly needsAttention: boolean;
  readonly updatedAt: string;
}

interface ProjectedProject {
  readonly projectKey: string;
  readonly directory: string;
  readonly displayName: string;
  readonly activeDemandCount: number;
  readonly needsMeCount: number;
  readonly updatedAt: string | null;
}

interface RoleInstanceWithMeta {
  readonly assetKey: string;
  readonly assetName: string;
  readonly assetDescription: string;
  readonly assetAvatar: string | null;
  readonly ephemeral: boolean;
  readonly instance: PanoramaRoleAsset['instances'][number];
}

interface SkillInstanceWithMeta {
  readonly assetKey: string;
  readonly assetSlug: string;
  readonly assetName: string;
  readonly assetDescription: string;
  readonly instance: PanoramaSkillAsset['instances'][number];
}

interface MachineProjection {
  readonly machine: PanoramaMachine;
  readonly roles: readonly RoleInstanceWithMeta[];
  readonly skills: readonly SkillInstanceWithMeta[];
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

const MAX_PANORAMA_SYNC_BYTES = 512 * 1024;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asStringValue(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNullableStringValue(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function skillSlugOfPanoramaResource(resource: ResourceSummary): string {
  const configured = resource.configuration?.skillSlug;
  if (typeof configured === 'string' && configured.trim() !== '') return configured.trim();
  const normalized = normalizeSkillSlugForAsset(resource.name);
  return normalized !== '' ? normalized : resource.name;
}

function isPanoramaSkillResource(resource: ResourceSummary): boolean {
  return resource.kind === 'skill';
}

function collectEphemeralRoleIds(snapshot: FederationMachineSnapshot | null): Set<string> {
  const ids = new Set<string>();
  const boards = asRecord(snapshot?.taskSpaceBoards);
  if (boards === null) return ids;
  for (const boardValue of Object.values(boards)) {
    const board = asRecord(boardValue);
    if (board === null) continue;
    const demands = Array.isArray(board.demands) ? board.demands : [];
    for (const demandValue of demands) {
      const demand = asRecord(demandValue);
      const ephemeral = demand?.ephemeralRoleIds;
      if (Array.isArray(ephemeral)) {
        for (const id of ephemeral) {
          if (typeof id === 'string') ids.add(id);
        }
      }
    }
    const agentPool = asRecord(board.agentPool);
    const ephemeralRoles = Array.isArray(agentPool?.ephemeralRoles)
      ? (agentPool?.ephemeralRoles as unknown[])
      : [];
    for (const entryValue of ephemeralRoles) {
      const entry = asRecord(entryValue);
      const roleId = entry?.roleId;
      if (typeof roleId === 'string') ids.add(roleId);
    }
  }
  return ids;
}

function projectChats(
  snapshot: FederationMachineSnapshot | null
): readonly ProjectedChat[] {
  if (snapshot === null) return [];
  const rawChats = Array.isArray(snapshot.chats) ? snapshot.chats : [];
  const workspaces = asRecord(snapshot.workspacesByChatId) ?? {};
  const peerBindings = asRecord(snapshot.peerBindings) ?? {};
  const chats: ProjectedChat[] = [];
  for (const rawValue of rawChats) {
    const raw = asRecord(rawValue);
    if (raw === null) continue;
    const chatId = asStringValue(raw.chatId);
    if (chatId === '') continue;
    const status = raw.status === 'archived' ? 'archived' : 'active';
    const currentExecutionId = asNullableStringValue(raw.currentExecutionId);
    const currentInputId = asNullableStringValue(raw.currentInputId);
    const queuePaused = raw.queuePaused === true;
    const currentExecutionState = asNullableStringValue(raw.currentExecutionState);
    const isRunning = status !== 'archived' && currentExecutionId !== null;
    let runState: string | null = null;
    if (status !== 'archived') {
      if (currentExecutionId !== null) runState = 'running';
      else if (queuePaused) runState = 'paused_error';
      else if (currentInputId !== null) runState = 'queued';
      else runState = 'idle';
    }
    const needsAttention =
      status !== 'archived' &&
      (currentExecutionState === 'waiting' ||
        currentExecutionState === 'failed' ||
        queuePaused);
    const peer = asRecord(peerBindings[chatId]);
    const workspace = asRecord(workspaces[chatId]);
    const git = asRecord(workspace?.git);
    const branch =
      asNullableStringValue(peer?.branch) ?? asNullableStringValue(git?.branch);
    const repoRoot =
      asNullableStringValue(peer?.repoRoot) ?? asNullableStringValue(git?.repoRoot);
    const isWorktree = peer?.isWorktree === true || git?.isWorktree === true;
    chats.push({
      chatId,
      title: asStringValue(raw.title),
      roleId: asNullableStringValue(raw.roleId),
      directory: asNullableStringValue(raw.directory) ?? asNullableStringValue(workspace?.workspaceDirectory),
      topic: asNullableStringValue(raw.topic),
      subtopic: asNullableStringValue(raw.subtopic) ?? asNullableStringValue(peer?.subtopic),
      branch,
      repoRoot,
      isWorktree,
      pinnedAt: asNullableStringValue(raw.pinnedAt),
      status,
      runState,
      isRunning,
      needsAttention,
      updatedAt: asStringValue(raw.updatedAt)
    });
  }
  return chats;
}

function projectProjects(
  snapshot: FederationMachineSnapshot | null
): readonly ProjectedProject[] {
  if (snapshot === null) return [];
  const summaries = Array.isArray(snapshot.taskSpaceSummaries)
    ? snapshot.taskSpaceSummaries
    : [];
  const boards = asRecord(snapshot.taskSpaceBoards) ?? {};
  const projects: ProjectedProject[] = [];
  for (const summaryValue of summaries) {
    const summary = asRecord(summaryValue);
    if (summary === null) continue;
    const projectKey = asStringValue(summary.projectKey);
    if (projectKey === '') continue;
    const board = asRecord(boards[projectKey]);
    const demands = Array.isArray(board?.demands) ? (board?.demands as unknown[]) : [];
    let activeDemandCount = 0;
    let updatedAt: string | null = null;
    for (const demandValue of demands) {
      const demand = asRecord(demandValue);
      if (demand === null) continue;
      const archived = demand.archivedAt !== null && demand.archivedAt !== undefined;
      if (
        !archived &&
        demand.status !== 'archived' &&
        demand.effectiveStatus !== 'archived'
      ) {
        activeDemandCount += 1;
      }
      const demandUpdated = asNullableStringValue(demand.updatedAt);
      if (demandUpdated !== null && (updatedAt === null || demandUpdated > updatedAt)) {
        updatedAt = demandUpdated;
      }
    }
    const space = asRecord(board?.space);
    const spaceUpdated = asNullableStringValue(space?.updatedAt);
    if (spaceUpdated !== null && (updatedAt === null || spaceUpdated > updatedAt)) {
      updatedAt = spaceUpdated;
    }
    projects.push({
      projectKey,
      directory: projectKey,
      displayName: asStringValue(summary.displayName, projectKey),
      activeDemandCount,
      needsMeCount: typeof summary.needsMe === 'number' ? summary.needsMe : 0,
      updatedAt
    });
  }
  return projects;
}

function projectMachineData(input: {
  readonly machineId: string;
  readonly label: string;
  readonly alias: string | null;
  readonly hostname: string;
  readonly platform: string;
  readonly isSelf: boolean;
  readonly online: boolean;
  readonly reachability: PanoramaMachine['reachability'];
  readonly snapshotUpdatedAt: string | null;
  readonly lastSeenAt: string | null;
  readonly queuedOutboxCount: number;
  readonly snapshot: FederationMachineSnapshot | null;
  readonly isSnapshot: boolean;
}): MachineProjection {
  const snapshot = input.snapshot;
  const chats = projectChats(snapshot);
  const projects = projectProjects(snapshot);
  const rolesRaw = (Array.isArray(snapshot?.roles) ? snapshot?.roles : []) as readonly RoleSummary[];
  const resourcesRaw = (
    Array.isArray(snapshot?.resources) ? snapshot?.resources : []
  ) as readonly ResourceSummary[];
  const configsRaw = (
    Array.isArray(snapshot?.configs) ? snapshot?.configs : []
  ) as readonly RuntimeConfigSummary[];
  const runtimeDataRaw = asRecord(snapshot?.runtimes)?.data;
  const installations = Array.isArray(runtimeDataRaw)
    ? (runtimeDataRaw as Array<Record<string, unknown>>)
    : [];
  const memoryRaw = snapshot?.memoryConnections;
  const memoryConnections = Array.isArray(memoryRaw) ? memoryRaw : [];
  const resourceById = new Map(resourcesRaw.map((resource) => [resource.resourceId, resource]));
  const configById = new Map(configsRaw.map((config) => [config.runtimeConfigId, config]));
  const installationById = new Map(
    installations.map((installation) => [asStringValue(installation.runtimeId), installation])
  );
  const ephemeralIds = collectEphemeralRoleIds(snapshot);

  const roles: RoleInstanceWithMeta[] = [];
  for (const role of rolesRaw) {
    if (typeof role?.roleId !== 'string' || typeof role?.name !== 'string') continue;
    const boundSlugs: string[] = [];
    for (const ref of Array.isArray(role.resources) ? role.resources : []) {
      const resource = resourceById.get(ref.resourceId);
      if (resource === undefined || resource.archived || !isPanoramaSkillResource(resource)) {
        continue;
      }
      const slug = skillSlugOfPanoramaResource(resource);
      if (!boundSlugs.includes(slug)) boundSlugs.push(slug);
    }
    const definitionFingerprint = computeRoleDefinitionFingerprint({
      name: role.name,
      description: typeof role.description === 'string' ? role.description : '',
      instructions: typeof role.instructions === 'string' ? role.instructions : '',
      ...(role.avatar === undefined ? {} : { avatar: role.avatar }),
      ...(role.permissionMode === undefined ? {} : { permissionMode: role.permissionMode }),
      boundSkillSlugs: boundSlugs
    });
    let runtimeLabel: string | null = null;
    if (typeof role.runtimeConfigId === 'string') {
      const config = configById.get(role.runtimeConfigId);
      const installation = config?.runtimeId !== undefined ? installationById.get(config.runtimeId) : undefined;
      runtimeLabel =
        installation !== undefined
          ? typeof installation.kind === 'string' && installation.kind !== ''
            ? installation.kind
            : null
          : config?.name ?? null;
    }
    const missingSkillCount = Array.isArray(role.missing)
      ? role.missing.filter((entry) => typeof entry === 'string' && entry.startsWith('resource:'))
          .length
      : 0;
    const activeSessionCount = chats.filter(
      (chat) => chat.status !== 'archived' && chat.roleId === role.roleId
    ).length;
    const assetKey = normalizeRoleNameForAsset(role.name);
    roles.push({
      assetKey,
      assetName: role.name,
      assetDescription: typeof role.description === 'string' ? role.description : '',
      assetAvatar: role.avatar ?? null,
      ephemeral: ephemeralIds.has(role.roleId),
      instance: {
        machineId: input.machineId,
        roleId: role.roleId,
        name: role.name,
        definitionFingerprint,
        runtimeLabel,
        missingSkillCount,
        activeSessionCount,
        archived: role.archived === true,
        isSnapshot: input.isSnapshot,
        updatedAt: asStringValue(role.updatedAt)
      }
    });
  }

  const skills: SkillInstanceWithMeta[] = [];
  for (const resource of resourcesRaw) {
    if (typeof resource?.resourceId !== 'string' || !isPanoramaSkillResource(resource)) continue;
    const rawSlug = skillSlugOfPanoramaResource(resource);
    const assetKey = normalizeSkillSlugForAsset(rawSlug) || rawSlug.toLowerCase();
    const packageHash =
      resource.package !== undefined && 'packageHash' in resource.package
        ? typeof resource.package.packageHash === 'string'
          ? resource.package.packageHash
          : null
        : null;
    const configuration = resource.configuration ?? {};
    const sourceKind =
      configuration.importedFromHost === true
        ? 'host'
        : configuration.importedFromFederation === true
          ? 'federation'
          : null;
    const archived = resource.archived === true;
    const enabled = !archived && configuration.enabled !== false;
    const distributable =
      !archived && packageHash !== null && resource.package?.format === 'sidera-skill-v1';
    skills.push({
      assetKey,
      assetSlug: rawSlug,
      assetName: resource.name,
      assetDescription: typeof resource.description === 'string' ? resource.description : '',
      instance: {
        machineId: input.machineId,
        resourceId: resource.resourceId,
        name: resource.name,
        skillSlug: rawSlug,
        packageHash,
        sourceKind,
        enabled,
        distributable,
        archived,
        isSnapshot: input.isSnapshot,
        updatedAt: asStringValue(resource.updatedAt)
      }
    });
  }

  const mcpResources = resourcesRaw.filter((resource) => resource.kind === 'mcp');
  const mcpIssueCount = mcpResources.filter((resource) => {
    if (resource.archived === true) return false;
    const missing = Array.isArray(resource.missing) ? resource.missing : [];
    return missing.length > 0 || resource.runnable === false || resource.package === undefined;
  }).length;
  const hasSnapshot = snapshot !== null;
  const runtimesSummary = {
    totalCount: installations.length,
    availableCount: installations.filter(
      (installation) =>
        typeof installation.executablePath === 'string' &&
        installation.executablePath.trim() !== ''
    ).length,
    issueCount: installations.filter(
      (installation) =>
        typeof installation.executablePath !== 'string' ||
        installation.executablePath.trim() === '' ||
        typeof installation.kind !== 'string' ||
        installation.kind.trim() === ''
    ).length,
    updatableCount: null
  };
  const connectionsSummary = {
    mcpCount: mcpResources.length,
    mcpIssueCount,
    credentialCount: null,
    memoryCount: hasSnapshot ? memoryConnections.length : null,
    hasFullVisibility: false
  };

  const machine: PanoramaMachine = {
    machineId: input.machineId,
    label: input.label,
    alias: input.alias,
    hostname: input.hostname,
    platform: input.platform,
    isSelf: input.isSelf,
    online: input.online,
    reachability: input.reachability,
    snapshotUpdatedAt: input.snapshotUpdatedAt,
    lastSeenAt: input.lastSeenAt,
    queuedOutboxCount: input.queuedOutboxCount,
    counts: {
      needsMeCount: projects.reduce((sum, project) => sum + project.needsMeCount, 0),
      runningChatCount: chats.filter((chat) => chat.isRunning).length,
      projectCount: projects.length,
      chatCount: chats.length,
      runtimeUpdateCount: null,
      runtimeIssueCount: runtimesSummary.issueCount,
      connectionIssueCount: hasSnapshot ? mcpIssueCount : null
    },
    projects,
    chats,
    runtimesSummary,
    connectionsSummary
  };
  return { machine, roles, skills };
}

function aggregatePanoramaAssets(
  sources: readonly {
    readonly machineId: string;
    readonly roles: readonly RoleInstanceWithMeta[];
    readonly skills: readonly SkillInstanceWithMeta[];
  }[],
  machines: readonly PanoramaMachine[],
  selfMachineId: string
): {
  readonly roleAssets: readonly PanoramaRoleAsset[];
  readonly skillAssets: readonly PanoramaSkillAsset[];
} {
  const machineIdSet = new Set(machines.map((machine) => machine.machineId));
  const unknownMachineIds = machines
    .filter((machine) => machine.reachability === 'unreachable_unknown')
    .map((machine) => machine.machineId)
    .sort();
  const applicableCount = machines.length;

  const roleGroups = new Map<string, RoleInstanceWithMeta[]>();
  const skillGroups = new Map<string, SkillInstanceWithMeta[]>();
  for (const source of sources) {
    for (const item of source.roles) {
      const bucket = roleGroups.get(item.assetKey) ?? [];
      bucket.push(item);
      roleGroups.set(item.assetKey, bucket);
    }
    for (const item of source.skills) {
      const bucket = skillGroups.get(item.assetKey) ?? [];
      bucket.push(item);
      skillGroups.set(item.assetKey, bucket);
    }
  }

  const roleAssets: PanoramaRoleAsset[] = [];
  for (const [assetKey, items] of roleGroups) {
    const sorted = [...items].sort(
      (left, right) =>
        left.instance.machineId.localeCompare(right.instance.machineId) ||
        left.instance.roleId.localeCompare(right.instance.roleId)
    );
    const representative =
      sorted.find((item) => item.instance.machineId === selfMachineId && !item.instance.archived) ??
      sorted.find((item) => !item.instance.archived) ??
      sorted[0]!;
    const active = sorted.filter((item) => !item.instance.archived);
    const pool = active.length > 0 ? active : sorted;
    const fingerprints = new Set(pool.map((item) => item.instance.definitionFingerprint));
    const installedMachines = new Set(
      active
        .filter((item) => machineIdSet.has(item.instance.machineId))
        .map((item) => item.instance.machineId)
    );
    roleAssets.push({
      assetKey,
      name: representative.assetName,
      description: representative.assetDescription,
      avatar: representative.assetAvatar,
      ephemeral: pool.some((item) => item.ephemeral),
      installedCount: installedMachines.size,
      applicableCount,
      unknownMachineIds,
      hasVariantDiff: fingerprints.size > 1,
      activeSessionCount: sorted.reduce(
        (sum, item) => sum + item.instance.activeSessionCount,
        0
      ),
      instances: sorted.map((item) => item.instance)
    });
  }
  roleAssets.sort(
    (left, right) => left.name.localeCompare(right.name) || left.assetKey.localeCompare(right.assetKey)
  );

  const skillAssets: PanoramaSkillAsset[] = [];
  for (const [assetKey, items] of skillGroups) {
    const sorted = [...items].sort(
      (left, right) =>
        left.instance.machineId.localeCompare(right.instance.machineId) ||
        left.instance.resourceId.localeCompare(right.instance.resourceId)
    );
    const representative =
      sorted.find((item) => item.instance.machineId === selfMachineId && !item.instance.archived) ??
      sorted.find((item) => !item.instance.archived) ??
      sorted[0]!;
    const active = sorted.filter((item) => !item.instance.archived);
    const pool = active.length > 0 ? active : sorted;
    const hashes = new Set(pool.map((item) => item.instance.packageHash));
    const installedMachines = new Set(
      active
        .filter((item) => machineIdSet.has(item.instance.machineId))
        .map((item) => item.instance.machineId)
    );
    skillAssets.push({
      assetKey,
      skillSlug: representative.assetSlug,
      name: representative.assetName,
      description: representative.assetDescription,
      installedCount: installedMachines.size,
      applicableCount,
      unknownMachineIds,
      hasVariantDiff: hashes.size > 1,
      instances: sorted.map((item) => item.instance)
    });
  }
  skillAssets.sort(
    (left, right) =>
      left.skillSlug.localeCompare(right.skillSlug) || left.assetKey.localeCompare(right.assetKey)
  );

  return { roleAssets, skillAssets };
}

function buildPanoramaFromProjections(input: {
  readonly selfMachineId: string;
  readonly generatedAt: string;
  readonly isFederated: boolean;
  readonly projections: readonly MachineProjection[];
}): FederationPanorama {
  const machines = input.projections.map((projection) => projection.machine);
  const sources = input.projections.map((projection) => ({
    machineId: projection.machine.machineId,
    roles: projection.roles,
    skills: projection.skills
  }));
  const { roleAssets, skillAssets } = aggregatePanoramaAssets(
    sources,
    machines,
    input.selfMachineId
  );
  return {
    generatedAt: input.generatedAt,
    selfMachineId: input.selfMachineId,
    isFederated: input.isFederated,
    machines,
    roleAssets,
    skillAssets
  };
}

function degradeCachedMachineIfOffline(
  machine: PanoramaMachine,
  connected: boolean
): PanoramaMachine {
  if (connected) return machine;
  return {
    ...machine,
    online: false,
    reachability: machine.snapshotUpdatedAt !== null ? 'offline_snapshot' : 'unreachable_unknown'
  };
}

function rebuildPanoramaWithSelf(input: {
  readonly cache: FederationPanorama;
  readonly selfMachineId: string;
  readonly generatedAt: string;
  readonly isFederated: boolean;
  readonly connected: boolean;
  readonly selfProjection: MachineProjection;
}): FederationPanorama {
  const machines: PanoramaMachine[] = [];
  let insertedSelf = false;
  for (const cached of input.cache.machines) {
    if (cached.machineId === input.selfMachineId) {
      machines.push(input.selfProjection.machine);
      insertedSelf = true;
    } else {
      const degraded = degradeCachedMachineIfOffline(cached, input.connected);
      const reachability: PanoramaMachine['reachability'] =
        degraded.reachability === 'local'
          ? input.connected
            ? 'online'
            : degraded.snapshotUpdatedAt !== null
              ? 'offline_snapshot'
              : 'unreachable_unknown'
          : degraded.reachability;
      machines.push({ ...degraded, reachability, isSelf: false });
    }
  }
  if (!insertedSelf) {
    machines.unshift(input.selfProjection.machine);
  }

  const onlineByMachineId = new Map(
    machines.map((machine) => [machine.machineId, machine.online] as const)
  );
  const sources = new Map<
    string,
    { roles: RoleInstanceWithMeta[]; skills: SkillInstanceWithMeta[] }
  >();
  const ensureSource = (machineId: string) => {
    let source = sources.get(machineId);
    if (source === undefined) {
      source = { roles: [], skills: [] };
      sources.set(machineId, source);
    }
    return source;
  };
  sources.set(input.selfMachineId, {
    roles: [...input.selfProjection.roles],
    skills: [...input.selfProjection.skills]
  });
  for (const asset of input.cache.roleAssets) {
    for (const instance of asset.instances) {
      if (instance.machineId === input.selfMachineId) continue;
      const machineOnline = onlineByMachineId.get(instance.machineId) === true;
      ensureSource(instance.machineId).roles.push({
        assetKey: asset.assetKey,
        assetName: asset.name,
        assetDescription: asset.description,
        assetAvatar: asset.avatar,
        ephemeral: asset.ephemeral,
        instance: { ...instance, isSnapshot: !machineOnline }
      });
    }
  }
  for (const asset of input.cache.skillAssets) {
    for (const instance of asset.instances) {
      if (instance.machineId === input.selfMachineId) continue;
      const machineOnline = onlineByMachineId.get(instance.machineId) === true;
      ensureSource(instance.machineId).skills.push({
        assetKey: asset.assetKey,
        assetSlug: asset.skillSlug,
        assetName: asset.name,
        assetDescription: asset.description,
        instance: { ...instance, isSnapshot: !machineOnline }
      });
    }
  }
  const sourceList = [...sources.entries()].map(([machineId, data]) => ({
    machineId,
    roles: data.roles,
    skills: data.skills
  }));
  const { roleAssets, skillAssets } = aggregatePanoramaAssets(
    sourceList,
    machines,
    input.selfMachineId
  );
  return {
    generatedAt: input.generatedAt,
    selfMachineId: input.selfMachineId,
    isFederated: input.isFederated,
    machines,
    roleAssets,
    skillAssets
  };
}

function shrinkPanoramaForSync(panorama: FederationPanorama): FederationPanorama {
  let current = panorama;
  const byteSize = (value: FederationPanorama): number =>
    Buffer.byteLength(JSON.stringify({ type: 'panorama_sync', panorama: value }), 'utf8');
  if (byteSize(current) <= MAX_PANORAMA_SYNC_BYTES) return current;
  for (const maxChats of [60, 30, 15, 8, 4, 0]) {
    current = {
      ...current,
      machines: current.machines.map((machine) => ({
        ...machine,
        chats: maxChats === 0 ? [] : machine.chats.slice(0, maxChats)
      }))
    };
    if (byteSize(current) <= MAX_PANORAMA_SYNC_BYTES) return current;
  }
  for (const maxInstances of [40, 20, 10, 4, 0]) {
    current = {
      ...current,
      roleAssets: current.roleAssets.map((asset) => ({
        ...asset,
        instances: maxInstances === 0 ? [] : asset.instances.slice(0, maxInstances)
      })),
      skillAssets: current.skillAssets.map((asset) => ({
        ...asset,
        instances: maxInstances === 0 ? [] : asset.instances.slice(0, maxInstances)
      }))
    };
    if (byteSize(current) <= MAX_PANORAMA_SYNC_BYTES) return current;
  }
  for (const maxProjects of [20, 5, 0]) {
    current = {
      ...current,
      machines: current.machines.map((machine) => ({
        ...machine,
        projects: maxProjects === 0 ? [] : machine.projects.slice(0, maxProjects)
      }))
    };
    if (byteSize(current) <= MAX_PANORAMA_SYNC_BYTES) return current;
  }
  if (byteSize(current) > MAX_PANORAMA_SYNC_BYTES) {
    current = {
      ...current,
      roleAssets: [],
      skillAssets: [],
      machines: current.machines.map((machine) => ({
        ...machine,
        chats: [],
        projects: []
      }))
    };
  }
  return current;
}

function outcomeToTargetResult(
  machineId: string,
  outcome: AssetApplyOutcome
): DistributionTargetResult {
  if (outcome.status === 'conflict_exists') {
    return {
      machineId,
      status: 'conflict_exists',
      ...(outcome.existingObjectId === undefined
        ? {}
        : { existingObjectId: outcome.existingObjectId }),
      ...(outcome.existingFingerprint === undefined
        ? {}
        : { existingFingerprint: outcome.existingFingerprint }),
      warnings: outcome.warnings,
      ...(outcome.message === undefined ? {} : { message: outcome.message })
    };
  }
  return {
    machineId,
    status: outcome.status,
    ...(outcome.targetObjectId === null ? {} : { targetObjectId: outcome.targetObjectId }),
    warnings: outcome.warnings,
    ...(outcome.message === undefined ? {} : { message: outcome.message })
  };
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
  readonly #internalHopToken: string;
  readonly #sessions = new Map<string, ActiveTunnelSession>();
  readonly #outboxFlushing = new Set<string>();
  readonly #consumedTicketIds = new Map<string, number>();
  readonly #inFlightTicketIds = new Set<string>();
  readonly #onSignal?: (frame: Extract<FederationFrame, { type: 'signal' }>) => void;
  #unsubscribeUiEvents: (() => void) | undefined;
  #panoramaCache: FederationPanorama | null = null;
  #panoramaBroadcastTimer: ReturnType<typeof setTimeout> | undefined;
  #lastPanoramaBroadcastMs = 0;
  #panoramaBroadcastRunning = false;
  #panoramaBroadcastDirty = false;
  #closing = false;

  constructor(options: FederationCoordinatorOptions) {
    this.#store = options.store ?? new SqliteFederationStore(options.db);
    this.#localDeps = options.localDeps;
    this.#allowLoopbackPeers = options.allowLoopbackPeers === true;
    this.#now = options.localDeps.now ?? (() => new Date());
    this.#internalHopToken = ensureFederationHopToken(this.#localDeps);
    this.#p2pKeys = createEphemeralP2PKeyPair();
    this.#onSignal = options.onSignal;
    this.#uplink = new FederationUplink(options.localDeps, {
      onSignal: (frame) => {
        this.#onSignal?.(frame);
      },
      onPanoramaSync: (panorama) => {
        this.#handleSpokePanoramaSync(panorama);
      },
      onIdentityUpdate: (frame) => {
        this.#handleSpokeIdentityUpdate(frame);
      },
      getSelfAlias: () => {
        const selfId = this.#localDeps.remoteAccess.getSettings().machineId;
        return this.#store.getMachineIdentityOverlay(selfId)?.alias ?? null;
      }
    });
    this.#unsubscribeUiEvents = options.localDeps.uiEvents.subscribe((event) => {
      if (
        event.type === 'chats.changed' ||
        event.type === 'catalog.changed' ||
        event.type === 'task_space.updated' ||
        event.type === 'runtimes.updates_changed'
      ) {
        this.#schedulePanoramaBroadcast();
      }
    });
  }

  getInternalHopToken(): string {
    return this.#internalHopToken;
  }

  notifyLocalStateMutated(): void {
    if (this.#closing) return;
    this.#uplink.notifyLocalStateMutated();
    this.#schedulePanoramaBroadcast();
  }

  #selfMachineId(): string {
    return this.#localDeps.remoteAccess.getSettings().machineId;
  }

  #isActiveSpoke(): boolean {
    const status = this.#uplink.getStatus();
    const selfId = this.#selfMachineId();
    return status.configured && status.hubMachineId !== null && status.hubMachineId !== selfId;
  }

  #handleSpokePanoramaSync(panorama: FederationPanorama): void {
    const hubMachineId = this.#uplink.getStatus().hubMachineId;
    if (hubMachineId === null || panorama.selfMachineId !== hubMachineId) {
      return;
    }
    this.#panoramaCache = panorama;
    const hubSelf = panorama.machines.find(
      (machine) => machine.machineId === panorama.selfMachineId
    );
    if (hubSelf !== undefined) {
      this.#uplink.updateHubIdentity(hubSelf.label);
    }
  }

  #handleSpokeIdentityUpdate(
    frame: Extract<FederationFrame, { type: 'identity_update' }>
  ): void {
    if (typeof frame.machineId !== 'string') return;
    const selfId = this.#selfMachineId();
    const hubMachineId = this.#uplink.getStatus().hubMachineId;
    const nowIso = this.#now().toISOString();
    const cleanLabel =
      typeof frame.label === 'string' ? sanitizeFederationLabel(frame.label) : null;
    let cleanAlias: string | null | undefined;
    if (frame.alias === null) {
      cleanAlias = null;
    } else if (typeof frame.alias === 'string') {
      cleanAlias = sanitizeFederationAlias(frame.alias);
    } else {
      cleanAlias = undefined;
    }
    if (frame.machineId === selfId) {
      if (cleanLabel !== null) {
        this.#localDeps.remoteAccess.updateSettings({ machineLabel: cleanLabel });
      }
      if (cleanAlias !== undefined) {
        this.#store.upsertMachineIdentityOverlay({
          machineId: selfId,
          alias: cleanAlias,
          updatedAt: nowIso
        });
      }
    } else if (frame.machineId === hubMachineId && cleanLabel !== null) {
      this.#uplink.updateHubIdentity(cleanLabel);
    }
    this.#updateCachedPanoramaMachineIdentity(frame.machineId, {
      ...(cleanLabel === null ? {} : { label: cleanLabel }),
      ...(cleanAlias === undefined ? {} : { alias: cleanAlias })
    });
  }

  #cachedPanoramaMachine(
    machineId: string
  ): PanoramaMachine | undefined {
    if (machineId === this.#selfMachineId()) return undefined;
    return this.#panoramaCache?.machines.find((machine) => machine.machineId === machineId);
  }

  #updateCachedPanoramaMachineIdentity(
    machineId: string,
    patch: { readonly label?: string; readonly alias?: string | null }
  ): void {
    if (this.#panoramaCache === null) return;
    this.#panoramaCache = {
      ...this.#panoramaCache,
      machines: this.#panoramaCache.machines.map((machine) => {
        if (machine.machineId !== machineId) return machine;
        return {
          ...machine,
          ...(patch.label === undefined ? {} : { label: patch.label }),
          ...(patch.alias === undefined ? {} : { alias: patch.alias })
        };
      })
    };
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
      pendingStreams: new Map(),
      incomingRequests: new Map()
    };
    this.#sessions.set(machine.machineId, session);
    this.#store.touchMachineLastSeen(machine.machineId, now.toISOString());

    const decoder = new FederationFrameDecoder(
      (frame, payload) => {
        void this.#onHubFrame(session, frame, payload).catch(() => {
          this.#closeSession(session, 'Federation frame handling error.');
        });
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
    // Schedule a fleet panorama broadcast when this machine connects.
    this.#schedulePanoramaBroadcast();
  }

  #closeSession(session: ActiveTunnelSession, reason: string): void {
    if (this.#sessions.get(session.machineId) === session) {
      this.#sessions.delete(session.machineId);
      this.#schedulePanoramaBroadcast();
    }
    for (const [rpcId, deferred] of session.pendingRpcs) {
      clearTimeout(deferred.timer);
      deferred.reject(new FederationError(503, 'machine_offline_readonly', reason));
      session.pendingRpcs.delete(rpcId);
    }
    for (const [requestId, incoming] of session.incomingRequests) {
      session.incomingRequests.delete(requestId);
      incoming.bodyStream?.destroy();
      incoming.abort();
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
        if (typeof frame.machineId !== 'string' || frame.machineId !== session.machineId) {
          this.#closeSession(session, 'Machine ID mismatch in hello frame.');
          return;
        }
        const safeEndpoints = Array.isArray(frame.endpoints)
          ? sanitizePeerEndpointCandidates(frame.endpoints, {
              allowLoopbackPeers: this.#allowLoopbackPeers
            })
          : [];
        const cleanLabel = sanitizeFederationLabel(frame.label);
        const existingOverlay = this.#store.getMachineIdentityOverlay(session.machineId);
        const effectiveLabel = existingOverlay?.customLabel ?? cleanLabel;
        const hostname = typeof frame.hostname === 'string' ? frame.hostname.slice(0, 255) : undefined;
        const platform = typeof frame.platform === 'string' ? frame.platform.slice(0, 64) : undefined;
        this.#store.updateMachinePresence({
          machineId: session.machineId,
          ...(effectiveLabel !== null ? { label: effectiveLabel } : {}),
          ...(hostname === undefined ? {} : { hostname }),
          ...(platform === undefined ? {} : { platform }),
          endpoints: safeEndpoints,
          lastSeenAt: now.toISOString()
        });
        if (existingOverlay === null && (frame.alias === null || typeof frame.alias === 'string')) {
          this.#store.upsertMachineIdentityOverlay({
            machineId: session.machineId,
            alias: frame.alias === null ? null : sanitizeFederationAlias(frame.alias),
            updatedAt: now.toISOString()
          });
        }
        const selfSettings = this.#localDeps.remoteAccess.getSettings();
        writeFederationFrame(session.socket, {
          type: 'hello_ack',
          protocolVersion: FEDERATION_PROTOCOL_VERSION,
          hubMachineId: selfSettings.machineId,
          hubMachineLabel: selfSettings.machineLabel,
          p2pVerifyPublicKey: this.#p2pKeys.publicKeySpkiBase64Url
        });
        if (existingOverlay !== null) {
          writeFederationFrame(session.socket, {
            type: 'identity_update',
            machineId: session.machineId,
            ...(existingOverlay.customLabel === null
              ? {}
              : { label: existingOverlay.customLabel }),
            alias: existingOverlay.alias
          });
        }
        void this.flushOutboxForMachine(session.machineId);
        this.#schedulePanoramaBroadcast();
        break;
      }
      case 'identity_update': {
        if (typeof frame.machineId !== 'string' || frame.machineId !== session.machineId) break;
        const nowIso = now.toISOString();
        const cleanLabel =
          typeof frame.label === 'string' ? sanitizeFederationLabel(frame.label) : null;
        let cleanAlias: string | null | undefined;
        if (frame.alias === null) {
          cleanAlias = null;
        } else if (typeof frame.alias === 'string') {
          cleanAlias = sanitizeFederationAlias(frame.alias);
        } else {
          cleanAlias = undefined;
        }
        if (cleanLabel === null && cleanAlias === undefined) break;
        const existingRecord = this.#store.getMachine(session.machineId);
        if (cleanLabel !== null) {
          this.#store.updateMachinePresence({
            machineId: session.machineId,
            label: cleanLabel,
            lastSeenAt: existingRecord?.lastSeenAt ?? nowIso
          });
        }
        this.#store.upsertMachineIdentityOverlay({
          machineId: session.machineId,
          ...(cleanLabel === null ? {} : { customLabel: cleanLabel }),
          ...(cleanAlias === undefined ? {} : { alias: cleanAlias }),
          updatedAt: nowIso
        });
        this.#schedulePanoramaBroadcast();
        break;
      }
      case 'endpoints_update': {
        if (!Array.isArray(frame.endpoints)) break;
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
        if (asRecord(frame.snapshot) === null) break;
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
        this.#schedulePanoramaBroadcast();
        break;
      }
      case 'http_req': {
        if (typeof frame.streamId !== 'string') break;
        void this.#handleSpokeHttpReq(session, frame, payload).catch(() => {
          this.#closeSession(session, 'Federation frame handling error.');
        });
        break;
      }
      case 'http_req_chunk': {
        const incoming = session.incomingRequests.get(frame.streamId);
        if (incoming !== undefined && payload !== undefined) {
          if (incoming.forwardChunk !== undefined) {
            incoming.forwardChunk(payload);
          } else {
            incoming.bodyStream?.write(payload);
          }
        }
        break;
      }
      case 'http_req_end': {
        const incoming = session.incomingRequests.get(frame.streamId);
        if (incoming !== undefined) {
          if (incoming.forwardEnd !== undefined) {
            incoming.forwardEnd(
              typeof frame.error === 'string' ? frame.error : undefined
            );
          } else if (incoming.bodyStream !== undefined) {
            if (typeof frame.error === 'string') {
              incoming.bodyStream.destroy(new Error(frame.error));
            } else {
              incoming.bodyStream.end();
            }
          }
        }
        break;
      }
      case 'http_abort': {
        const incoming = session.incomingRequests.get(frame.streamId);
        if (incoming !== undefined) {
          session.incomingRequests.delete(frame.streamId);
          incoming.bodyStream?.destroy();
          incoming.abort();
        } else {
          session.pendingStreams.get(frame.streamId)?.onEnd('aborted');
          session.pendingStreams.delete(frame.streamId);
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
      case 'catalog_import_res':
      case 'asset_export_res':
      case 'asset_apply_res': {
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
      let encoded: Buffer;
      try {
        encoded = encodeFederationFrame(buildFrame(rpcId));
      } catch {
        clearTimeout(timer);
        session.pendingRpcs.delete(rpcId);
        reject(
          new FederationError(
            413,
            'asset_too_large',
            'Federated RPC frame exceeds the frame size limit.'
          )
        );
        return;
      }
      if (session.socket.destroyed || !session.socket.writable) {
        clearTimeout(timer);
        session.pendingRpcs.delete(rpcId);
        reject(
          new FederationError(503, 'machine_offline_readonly', MACHINE_OFFLINE_READONLY_MESSAGE)
        );
        return;
      }
      session.socket.write(encoded);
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
    const overlays = this.#store.listMachineIdentityOverlays();
    const selfAlias = overlays.get(settings.machineId)?.alias ?? null;
    const activeMachines = this.#store.listActiveMachines();
    const snapshotMeta = this.#store.listSnapshotMeta();
    const outboxCounts = this.#store.countQueuedOutboxByMachine();
    const selfSnapshot = snapshotMeta.get(settings.machineId);
    const uplinkStatus = this.#uplink.getStatus();

    const machines: MachineSummaryDto[] = [
      {
        machineId: settings.machineId,
        label: settings.machineLabel,
        alias: selfAlias,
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
    const seenMachineIds = new Set<string>([settings.machineId]);

    for (const m of activeMachines) {
      if (m.machineId === settings.machineId) continue;
      const meta = snapshotMeta.get(m.machineId);
      const overlay = overlays.get(m.machineId);
      seenMachineIds.add(m.machineId);
      machines.push({
        machineId: m.machineId,
        label: overlay?.customLabel ?? m.label,
        alias: overlay?.alias ?? null,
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

    if (this.#isActiveSpoke() && this.#panoramaCache !== null) {
      for (const cached of this.#panoramaCache.machines) {
        if (seenMachineIds.has(cached.machineId)) continue;
        seenMachineIds.add(cached.machineId);
        const degraded = degradeCachedMachineIfOffline(cached, uplinkStatus.connected);
        machines.push({
          machineId: degraded.machineId,
          label: degraded.label,
          alias: degraded.alias,
          hostname: degraded.hostname,
          platform: degraded.platform,
          isSelf: false,
          online: degraded.online,
          hasSnapshot: degraded.snapshotUpdatedAt !== null,
          snapshotUpdatedAt: degraded.snapshotUpdatedAt,
          lastSeenAt: degraded.lastSeenAt ?? '',
          queuedOutboxCount: degraded.queuedOutboxCount,
          endpoints: []
        });
      }
    }

    return {
      self: {
        machineId: settings.machineId,
        label: settings.machineLabel,
        alias: selfAlias,
        hostname: os.hostname(),
        platform: process.platform,
        online: true,
        isSelf: true,
        endpoints: selfEndpoints
      },
      uplink: uplinkStatus,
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
    const cleanHint =
      input.labelHint !== undefined ? sanitizeFederationLabel(input.labelHint) ?? '' : '';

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
    const cleanLabel =
      input.label !== undefined ? sanitizeFederationLabel(input.label) ?? '' : '';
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
    this.#schedulePanoramaBroadcast();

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
    const previousHubMachineId = this.#uplink.getStatus().hubMachineId;
    await this.#uplink.enrollAndConnect(input);
    if (this.#uplink.getStatus().hubMachineId !== previousHubMachineId) {
      this.#panoramaCache = null;
    }
    return this.getStatus();
  }

  disconnectUplink(): FederationStatusDto {
    this.#panoramaCache = null;
    this.#uplink.disconnect();
    return this.getStatus();
  }

  async #buildSelfProjection(generatedAt: string): Promise<MachineProjection> {
    const settings = this.#localDeps.remoteAccess.getSettings();
    const nowIso = this.#now().toISOString();
    const alias =
      this.#store.getMachineIdentityOverlay(settings.machineId)?.alias ?? null;
    const snapshot = await collectMachineSnapshot(this.#localDeps);
    return projectMachineData({
      machineId: settings.machineId,
      label: settings.machineLabel,
      alias,
      hostname: os.hostname(),
      platform: process.platform,
      isSelf: true,
      online: true,
      reachability: 'local',
      snapshotUpdatedAt: generatedAt,
      lastSeenAt: nowIso,
      queuedOutboxCount: this.#store.countQueuedOutboxByMachine().get(settings.machineId) ?? 0,
      snapshot,
      isSnapshot: false
    });
  }

  async getPanorama(): Promise<FederationPanorama> {
    const selfId = this.#selfMachineId();
    const now = this.#now();
    const generatedAt = now.toISOString();
    const uplinkStatus = this.#uplink.getStatus();
    const selfProjection = await this.#buildSelfProjection(generatedAt);
    const isFederated = this.#isActiveSpoke() || uplinkStatus.configured;

    if (this.#isActiveSpoke()) {
      const cache = this.#panoramaCache;
      if (cache !== null) {
        const rebuilt = rebuildPanoramaWithSelf({
          cache,
          selfMachineId: selfId,
          generatedAt,
          isFederated: true,
          connected: uplinkStatus.connected,
          selfProjection
        });
        return rebuilt;
      }
      return buildPanoramaFromProjections({
        selfMachineId: selfId,
        generatedAt,
        isFederated: true,
        projections: [selfProjection]
      });
    }

    const activeMachines = this.#store.listActiveMachines();
    const overlays = this.#store.listMachineIdentityOverlays();
    const outboxCounts = this.#store.countQueuedOutboxByMachine();
    const snapshotMeta = this.#store.listSnapshotMeta();
    const projections: MachineProjection[] = [selfProjection];
    for (const machine of activeMachines) {
      if (machine.machineId === selfId) continue;
      const overlay = overlays.get(machine.machineId);
      const snapshotRecord = this.#store.getSnapshot(machine.machineId);
      const online = this.#sessions.has(machine.machineId);
      const reachability: PanoramaMachine['reachability'] = online
        ? 'online'
        : snapshotRecord !== null
          ? 'offline_snapshot'
          : 'unreachable_unknown';
      projections.push(
        projectMachineData({
          machineId: machine.machineId,
          label: overlay?.customLabel ?? machine.label,
          alias: overlay?.alias ?? null,
          hostname: machine.hostname,
          platform: machine.platform,
          isSelf: false,
          online,
          reachability,
          snapshotUpdatedAt: snapshotRecord?.updatedAt ?? snapshotMeta.get(machine.machineId)?.updatedAt ?? null,
          lastSeenAt: machine.lastSeenAt,
          queuedOutboxCount: outboxCounts.get(machine.machineId) ?? 0,
          snapshot: snapshotRecord?.snapshot ?? null,
          isSnapshot: !online
        })
      );
    }
    return buildPanoramaFromProjections({
      selfMachineId: selfId,
      generatedAt,
      isFederated: projections.length > 1 || isFederated,
      projections
    });
  }

  #isKnownRemoteMachine(machineId: string): boolean {
    if (machineId === this.#selfMachineId()) return false;
    if (!this.#isActiveSpoke()) return false;
    const uplinkStatus = this.#uplink.getStatus();
    if (machineId === uplinkStatus.hubMachineId) return true;
    return this.#cachedPanoramaMachine(machineId) !== undefined;
  }

  async updateMachineIdentity(
    machineId: string,
    patch: { readonly label?: string; readonly alias?: string | null },
    options: { readonly allowUpstreamForward?: boolean } = {}
  ): Promise<FederationMachine> {
    const selfId = this.#selfMachineId();
    const nowIso = this.#now().toISOString();
    if (machineId === selfId) {
      if (patch.label !== undefined) {
        this.#localDeps.remoteAccess.updateSettings({ machineLabel: patch.label });
      }
      if (patch.alias !== undefined) {
        this.#store.upsertMachineIdentityOverlay({
          machineId: selfId,
          alias: patch.alias,
          updatedAt: nowIso
        });
      }
      this.#uplink.sendIdentityUpdate({
        ...(patch.label === undefined ? {} : { label: patch.label }),
        ...(patch.alias === undefined ? {} : { alias: patch.alias })
      });
      this.#schedulePanoramaBroadcast();
      const machine = this.getStatus().machines.find((entry) => entry.machineId === selfId);
      if (machine !== undefined) return machine;
      throw new FederationError(404, 'machine_not_found', `Machine '${machineId}' was not found.`);
    }

    const record = this.#store.getMachine(machineId);
    if (record !== null && record.revokedAt === null) {
      if (patch.label !== undefined) {
        this.#store.updateMachinePresence({
          machineId,
          label: patch.label,
          lastSeenAt: record.lastSeenAt
        });
      }
      if (patch.label !== undefined || patch.alias !== undefined) {
        this.#store.upsertMachineIdentityOverlay({
          machineId,
          ...(patch.label === undefined ? {} : { customLabel: patch.label }),
          ...(patch.alias === undefined ? {} : { alias: patch.alias }),
          updatedAt: nowIso
        });
      }
      const session = this.#sessions.get(machineId);
      if (session !== undefined && !session.socket.destroyed) {
        writeFederationFrame(session.socket, {
          type: 'identity_update',
          machineId,
          ...(patch.label === undefined ? {} : { label: patch.label }),
          ...(patch.alias === undefined ? {} : { alias: patch.alias })
        });
      }
      this.#schedulePanoramaBroadcast();
      const machine = this.getStatus().machines.find((entry) => entry.machineId === machineId);
      if (machine !== undefined) return machine;
      throw new FederationError(404, 'machine_not_found', `Machine '${machineId}' was not found.`);
    }

    if (this.#isActiveSpoke() && this.#isKnownRemoteMachine(machineId)) {
      const uplinkStatus = this.#uplink.getStatus();
      if (options.allowUpstreamForward === false) {
        throw new FederationError(
          400,
          'federation_hop_limit_exceeded',
          'Federated single-hop limit exceeded; upstream re-forwarding is forbidden.'
        );
      }
      if (!uplinkStatus.connected) {
        throw new FederationError(503, 'machine_offline_readonly', MACHINE_OFFLINE_READONLY_MESSAGE);
      }
      const response = await this.#requestHubJson(
        'PATCH',
        `/api/federation/machines/${encodeURIComponent(machineId)}`,
        {
          ...(patch.label === undefined ? {} : { label: patch.label }),
          ...(patch.alias === undefined ? {} : { alias: patch.alias })
        },
        { allowUpstreamForward: options.allowUpstreamForward ?? true }
      );
      const parsed = this.#parseFederationJsonResponse(response, 'machine_update_failed');
      const payload = asRecord(parsed.data);
      const returned = asRecord(payload?.machine);
      if (returned === null) {
        throw new FederationError(502, 'invalid_response', 'Hub returned a malformed machine response.');
      }
      this.#updateCachedPanoramaMachineIdentity(machineId, {
        ...(patch.label === undefined ? {} : { label: patch.label }),
        ...(patch.alias === undefined ? {} : { alias: patch.alias })
      });
      if (machineId === uplinkStatus.hubMachineId && patch.label !== undefined) {
        this.#uplink.updateHubIdentity(patch.label);
      }
      return {
        ...(returned as unknown as FederationMachine),
        isSelf: false
      };
    }

    throw new FederationError(404, 'machine_not_found', `Machine '${machineId}' was not found.`);
  }

  async #requestHubJson(
    method: string,
    path: string,
    payload?: unknown,
    options: { readonly timeoutMs?: number; readonly allowUpstreamForward?: boolean } = {}
  ): Promise<{ readonly statusCode: number; readonly body: Buffer }> {
    if (options.allowUpstreamForward === false) {
      throw new FederationError(
        400,
        'federation_hop_limit_exceeded',
        'Federated single-hop limit exceeded; upstream re-forwarding is forbidden.'
      );
    }
    const uplinkStatus = this.#uplink.getStatus();
    if (!uplinkStatus.connected || uplinkStatus.hubMachineId === null) {
      throw new FederationError(503, 'machine_offline_readonly', MACHINE_OFFLINE_READONLY_MESSAGE);
    }
    const bodyBuf =
      payload === undefined ? undefined : Buffer.from(JSON.stringify(payload), 'utf8');
    return new Promise((resolve, reject) => {
      let statusCode = 502;
      const chunks: Buffer[] = [];
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        handle?.abort();
        reject(new FederationError(504, 'federation_gateway_timeout', 'Hub request timed out.'));
      }, options.timeoutMs ?? 30_000);
      timer.unref?.();
      const handle = this.#uplink.requestHttp(
        {
          method,
          path,
          headers: { 'content-type': 'application/json' },
          authMode: 'paired_device',
          end: true,
          ...(bodyBuf === undefined ? {} : { payload: bodyBuf }),
          targetMachineId: uplinkStatus.hubMachineId!,
          hopCount: 1
        },
        {
          onHead: (head) => {
            statusCode = head.statusCode;
          },
          onChunk: (chunk) => {
            chunks.push(chunk);
          },
          onEnd: (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (error !== undefined && chunks.length === 0 && statusCode === 502) {
              reject(new FederationError(503, 'machine_offline_readonly', error));
              return;
            }
            resolve({ statusCode, body: Buffer.concat(chunks) });
          }
        }
      );
      if (handle === null) {
        settled = true;
        clearTimeout(timer);
        reject(new FederationError(503, 'machine_offline_readonly', MACHINE_OFFLINE_READONLY_MESSAGE));
      }
    });
  }

  #parseFederationJsonResponse(
    response: { readonly statusCode: number; readonly body: Buffer },
    fallbackError: string
  ): Record<string, unknown> {
    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = asRecord(JSON.parse(response.body.toString('utf8'))) ?? undefined;
    } catch {
      parsed = undefined;
    }
    if (
      response.statusCode >= 200 &&
      response.statusCode < 300 &&
      parsed !== undefined &&
      parsed.ok === true
    ) {
      return parsed;
    }
    const errorCode =
      typeof parsed?.error === 'string' ? parsed.error : fallbackError;
    const message =
      typeof parsed?.message === 'string' ? parsed.message : `Request failed with HTTP ${response.statusCode}.`;
    const details: Record<string, unknown> = {};
    if (parsed !== undefined) {
      for (const [key, value] of Object.entries(parsed)) {
        if (key === 'ok' || key === 'error' || key === 'message') continue;
        details[key] = value;
      }
    }
    throw new FederationError(
      response.statusCode >= 400 ? response.statusCode : 502,
      errorCode,
      message,
      Object.keys(details).length > 0 ? details : undefined
    );
  }

  async distributeCatalog(input: {
    readonly fromMachineId: string;
    readonly toMachineIds: readonly string[];
    readonly kind: DistributionAssetKind;
    readonly sourceId: string;
    readonly expectedFingerprint?: string;
    readonly mode: DistributionMode;
    readonly includeBoundSkills?: boolean;
    readonly allowUpstreamForward?: boolean;
  }): Promise<CatalogDistributeResult> {
    const fromMachineId = input.fromMachineId.trim();
    const sourceId = input.sourceId.trim();
    if (fromMachineId === '' || sourceId === '') {
      throw new FederationError(400, 'invalid_request', 'fromMachineId and sourceId are required.');
    }
    if (
      !Array.isArray(input.toMachineIds) ||
      input.toMachineIds.length < 1 ||
      input.toMachineIds.length > 50
    ) {
      throw new FederationError(400, 'invalid_request', "'toMachineIds' must contain 1..50 machines.");
    }
    const seenTargets = new Set<string>();
    const toMachineIds: string[] = [];
    for (const raw of input.toMachineIds) {
      if (typeof raw !== 'string' || raw.trim() === '') {
        throw new FederationError(400, 'invalid_request', "'toMachineIds' entries must be non-empty strings.");
      }
      const id = raw.trim();
      if (id === fromMachineId) {
        throw new FederationError(400, 'invalid_request', "'toMachineIds' must not include fromMachineId.");
      }
      if (seenTargets.has(id)) {
        throw new FederationError(400, 'invalid_request', "'toMachineIds' must not contain duplicates.");
      }
      seenTargets.add(id);
      toMachineIds.push(id);
    }
    if (input.kind !== 'role' && input.kind !== 'skill') {
      throw new FederationError(400, 'invalid_request', "'kind' must be 'role' or 'skill'.");
    }
    if (input.mode !== 'create_only' && input.mode !== 'overwrite_confirmed') {
      throw new FederationError(400, 'invalid_request', "'mode' must be 'create_only' or 'overwrite_confirmed'.");
    }
    const selfId = this.#selfMachineId();
    if (this.#isActiveSpoke()) {
      if (input.allowUpstreamForward === false) {
        throw new FederationError(
          400,
          'federation_hop_limit_exceeded',
          'Federated single-hop limit exceeded; upstream re-forwarding is forbidden.'
        );
      }
      if (this.#uplink.getStatus().connected) {
        const response = await this.#requestHubJson(
          'POST',
          '/api/federation/catalog/distribute',
          {
            fromMachineId,
            toMachineIds,
            kind: input.kind,
            sourceId,
            ...(input.expectedFingerprint === undefined
              ? {}
              : { expectedFingerprint: input.expectedFingerprint }),
            mode: input.mode,
            ...(input.includeBoundSkills === undefined
              ? {}
              : { includeBoundSkills: input.includeBoundSkills })
          },
          {
            allowUpstreamForward: input.allowUpstreamForward ?? true,
            timeoutMs: Math.max(130_000, (1 + toMachineIds.length) * 62_000 + 10_000)
          }
        );
        const parsed = this.#parseFederationJsonResponse(response, 'distribution_failed');
        const data = asRecord(parsed.data);
        return data as unknown as CatalogDistributeResult;
      }
      if (this.#isKnownRemoteMachine(fromMachineId)) {
        throw new FederationError(
          503,
          'machine_offline',
          `Machine '${fromMachineId}' is offline.`
        );
      }
    }

    const fromMachine = await this.#resolveMachineInfo(fromMachineId);
    if (!fromMachine.online) {
      throw new FederationError(503, 'machine_offline', `Machine '${fromMachine.machineId}' is offline.`);
    }
    let asset: DistributableAssetExport;
    if (fromMachine.isSelf) {
      const exported = await exportDistributableAsset(this.#localDeps, input.kind, sourceId);
      if (!exported.ok) {
        throw new FederationError(exported.statusCode, exported.error, exported.message);
      }
      asset = exported.asset;
    } else {
      const rpcRes = await this.#sendRpc(fromMachine.machineId, (rpcId) => ({
        type: 'asset_export',
        rpcId,
        kind: input.kind,
        sourceId
      }));
      if (rpcRes.type !== 'asset_export_res') {
        throw new FederationError(502, 'unexpected_rpc_response', 'Unexpected asset_export response.');
      }
      if (!rpcRes.ok) {
        throw new FederationError(rpcRes.statusCode, rpcRes.error, rpcRes.message);
      }
      asset = rpcRes.asset;
    }

    if (
      input.expectedFingerprint !== undefined &&
      input.expectedFingerprint !== asset.fingerprint
    ) {
      throw new FederationError(
        409,
        'source_fingerprint_changed',
        'Source asset fingerprint changed since it was opened.',
        { expectedFingerprint: input.expectedFingerprint, sourceFingerprint: asset.fingerprint }
      );
    }
    const applyRequest: AssetApplyRequest = {
      kind: asset.kind,
      sourceFingerprint: asset.fingerprint,
      mode: input.mode,
      includeBoundSkills: input.kind === 'role' ? input.includeBoundSkills !== false : false,
      ...(asset.role === undefined ? {} : { role: asset.role }),
      ...(asset.skill === undefined ? {} : { skill: asset.skill }),
      boundSkills: asset.boundSkills
    };
    const results: DistributionTargetResult[] = [];
    for (const targetId of toMachineIds) {
      if (targetId === selfId) {
        const applied = await applyDistributedAsset(this.#localDeps, applyRequest);
        if (!applied.ok) {
          results.push({
            machineId: targetId,
            status: 'error',
            message: `${applied.error}: ${applied.message}`
          });
          continue;
        }
        if (applied.result.status === 'installed' || applied.result.status === 'updated') {
          await this.pushSelfSnapshot();
          this.#schedulePanoramaBroadcast();
        }
        results.push(outcomeToTargetResult(targetId, applied.result));
        continue;
      }
      const record = this.#store.getMachine(targetId);
      const session =
        record !== null && record.revokedAt === null ? this.#sessions.get(targetId) : undefined;
      if (record === null || record.revokedAt !== null || session === undefined) {
        results.push({
          machineId: targetId,
          status: 'skipped_offline',
          message: 'Machine is offline or unreachable.'
        });
        continue;
      }
      try {
        const rpcRes = await this.#sendRpc(
          targetId,
          (rpcId) => ({ type: 'asset_apply', rpcId, request: applyRequest }),
          60_000
        );
        if (rpcRes.type !== 'asset_apply_res') {
          results.push({
            machineId: targetId,
            status: 'error',
            message: 'Unexpected asset_apply response.'
          });
          continue;
        }
        if (!rpcRes.ok) {
          results.push({
            machineId: targetId,
            status: 'error',
            message: `${rpcRes.error}: ${rpcRes.message}`
          });
          continue;
        }
        results.push(outcomeToTargetResult(targetId, rpcRes.result));
      } catch (error) {
        const message =
          error instanceof FederationError
            ? `${error.code}: ${error.message}`
            : error instanceof Error
              ? error.message
              : 'Target apply failed.';
        results.push({ machineId: targetId, status: 'error', message });
      }
    }
    this.#schedulePanoramaBroadcast();
    return { sourceFingerprint: asset.fingerprint, results };
  }

  #schedulePanoramaBroadcast(): void {
    if (this.#closing) return;
    if (this.#sessions.size === 0) return;
    if (this.#panoramaBroadcastRunning) {
      this.#panoramaBroadcastDirty = true;
      return;
    }
    if (this.#panoramaBroadcastTimer !== undefined) return;
    const elapsed = this.#now().getTime() - this.#lastPanoramaBroadcastMs;
    const delay = Math.max(0, 1500 - elapsed);
    this.#panoramaBroadcastTimer = setTimeout(() => {
      this.#panoramaBroadcastTimer = undefined;
      if (this.#panoramaBroadcastRunning) {
        this.#panoramaBroadcastDirty = true;
        return;
      }
      void this.#broadcastPanorama();
    }, delay);
    this.#panoramaBroadcastTimer.unref?.();
  }

  async #broadcastPanorama(): Promise<void> {
    if (this.#closing || this.#panoramaBroadcastRunning) return;
    if (this.#sessions.size === 0) {
      this.#panoramaBroadcastDirty = false;
      return;
    }
    this.#panoramaBroadcastRunning = true;
    this.#panoramaBroadcastDirty = false;
    this.#lastPanoramaBroadcastMs = this.#now().getTime();
    try {
      const panorama = await this.getPanorama();
      if (this.#closing) return;
      const frame = shrinkPanoramaForSync(panorama);
      for (const session of this.#sessions.values()) {
        if (session.socket.destroyed) continue;
        writeFederationFrame(session.socket, { type: 'panorama_sync', panorama: frame });
      }
    } catch {
      // Best-effort fleet panorama broadcast.
    } finally {
      this.#panoramaBroadcastRunning = false;
      if (this.#panoramaBroadcastDirty && !this.#closing) {
        this.#panoramaBroadcastDirty = false;
        this.#schedulePanoramaBroadcast();
      }
    }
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
    if (revoked) {
      this.#schedulePanoramaBroadcast();
    }
    return revoked;
  }

  async enqueueOutbox(input:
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
      },
    options: { readonly allowUpstreamForward?: boolean } = {}
  ): Promise<FederationOutboxItem> {
    const selfId = this.#localDeps.remoteAccess.getSettings().machineId;
    if (input.machineId !== selfId && this.#isActiveSpoke()) {
      if (this.#uplink.getStatus().connected) {
        const response = await this.#requestHubJson(
          'POST',
          '/api/federation/outbox',
          input,
          { allowUpstreamForward: options.allowUpstreamForward ?? true }
        );
        const parsed = this.#parseFederationJsonResponse(response, 'outbox_enqueue_failed');
        const data = asRecord(parsed.data);
        const item = asRecord(data?.item);
        if (item !== null) {
          return item as unknown as FederationOutboxItem;
        }
        throw new FederationError(502, 'invalid_response', 'Hub returned a malformed outbox response.');
      }
      if (this.#isKnownRemoteMachine(input.machineId)) {
        if (options.allowUpstreamForward === false) {
          throw new FederationError(
            400,
            'federation_hop_limit_exceeded',
            'Federated single-hop limit exceeded; upstream re-forwarding is forbidden.'
          );
        }
        throw new FederationError(503, 'machine_offline_readonly', MACHINE_OFFLINE_READONLY_MESSAGE);
      }
    }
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
    this.#schedulePanoramaBroadcast();
    return item;
  }

  async listOutbox(
    machineId?: string,
    options: { readonly allowUpstreamForward?: boolean } = {}
  ): Promise<readonly FederationOutboxItem[]> {
    const selfId = this.#selfMachineId();
    if (machineId !== undefined && machineId !== selfId && this.#isActiveSpoke()) {
      if (this.#uplink.getStatus().connected) {
        const response = await this.#requestHubJson(
          'GET',
          `/api/federation/outbox?machineId=${encodeURIComponent(machineId)}`,
          undefined,
          { allowUpstreamForward: options.allowUpstreamForward ?? true }
        );
        const parsed = this.#parseFederationJsonResponse(response, 'outbox_list_failed');
        const data = asRecord(parsed.data);
        const items = Array.isArray(data?.items) ? (data?.items as unknown[]) : [];
        return items as unknown as readonly FederationOutboxItem[];
      }
      if (this.#isKnownRemoteMachine(machineId)) {
        if (options.allowUpstreamForward === false) {
          throw new FederationError(
            400,
            'federation_hop_limit_exceeded',
            'Federated single-hop limit exceeded; upstream re-forwarding is forbidden.'
          );
        }
        throw new FederationError(503, 'machine_offline_readonly', MACHINE_OFFLINE_READONLY_MESSAGE);
      }
    }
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
    readonly allowUpstreamForward?: boolean;
  }): Promise<FederationTransferRecord> {
    if (input.fromMachineId === input.toMachineId) {
      throw new FederationError(
        400,
        'invalid_request',
        'fromMachineId and toMachineId must refer to different machines.'
      );
    }

    if (this.#isActiveSpoke()) {
      const uplinkStatus = this.#uplink.getStatus();
      if (uplinkStatus.connected) {
        const response = await this.#requestHubJson(
          'POST',
          '/api/federation/transfers',
          {
            fromMachineId: input.fromMachineId,
            toMachineId: input.toMachineId,
            ...(input.sourceChatId === undefined ? {} : { sourceChatId: input.sourceChatId }),
            sourcePath: input.sourcePath,
            ...(input.confirmRelay === undefined ? {} : { confirmRelay: input.confirmRelay })
          },
          {
            allowUpstreamForward: input.allowUpstreamForward ?? true,
            timeoutMs: 130_000
          }
        );
        const parsed = this.#parseFederationJsonResponse(response, 'transfer_failed');
        const data = asRecord(parsed.data);
        const transfer = asRecord(data?.transfer);
        if (transfer !== null) {
          return transfer as unknown as FederationTransferRecord;
        }
        throw new FederationError(502, 'invalid_response', 'Hub returned a malformed transfer response.');
      }
      if (
        (this.#isKnownRemoteMachine(input.fromMachineId) ||
          this.#isKnownRemoteMachine(input.toMachineId)) &&
        input.allowUpstreamForward !== false
      ) {
        throw new FederationError(503, 'machine_offline_readonly', MACHINE_OFFLINE_READONLY_MESSAGE);
      }
      if (input.allowUpstreamForward === false) {
        if (
          this.#isKnownRemoteMachine(input.fromMachineId) ||
          this.#isKnownRemoteMachine(input.toMachineId)
        ) {
          throw new FederationError(
            400,
            'federation_hop_limit_exceeded',
            'Federated single-hop limit exceeded; upstream re-forwarding is forbidden.'
          );
        }
      }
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
    readonly allowUpstreamForward?: boolean;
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

    if (this.#isActiveSpoke()) {
      const uplinkStatus = this.#uplink.getStatus();
      if (uplinkStatus.connected) {
        const response = await this.#requestHubJson(
          'POST',
          '/api/federation/catalog-sync',
          {
            fromMachineId: input.fromMachineId,
            toMachineId: input.toMachineId,
            ...(input.skillIds === undefined ? {} : { skillIds: input.skillIds }),
            ...(input.roleIds === undefined ? {} : { roleIds: input.roleIds })
          },
          {
            allowUpstreamForward: input.allowUpstreamForward ?? true,
            timeoutMs: 130_000
          }
        );
        const parsed = this.#parseFederationJsonResponse(response, 'catalog_sync_failed');
        const data = asRecord(parsed.data);
        return {
          syncedSkills: typeof data?.syncedSkills === 'number' ? data.syncedSkills : 0,
          syncedRoles: typeof data?.syncedRoles === 'number' ? data.syncedRoles : 0,
          warnings: Array.isArray(data?.warnings)
            ? (data?.warnings as unknown[]).filter((entry): entry is string => typeof entry === 'string')
            : []
        };
      }
      if (
        this.#isKnownRemoteMachine(input.fromMachineId) ||
        this.#isKnownRemoteMachine(input.toMachineId)
      ) {
        if (input.allowUpstreamForward === false) {
          throw new FederationError(
            400,
            'federation_hop_limit_exceeded',
            'Federated single-hop limit exceeded; upstream re-forwarding is forbidden.'
          );
        }
        throw new FederationError(503, 'machine_offline_readonly', MACHINE_OFFLINE_READONLY_MESSAGE);
      }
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

  #writeDirectHttpResponse(
    socket: Socket,
    streamId: string,
    statusCode: number,
    headers: Readonly<Record<string, string | string[]>>,
    body: Buffer,
    isSse = false
  ): void {
    writeFederationFrame(socket, {
      type: 'http_res_head',
      streamId,
      statusCode,
      headers,
      isSse
    });
    if (body.byteLength > 0) {
      writeFederationFrame(
        socket,
        { type: 'http_res_chunk', streamId, payloadLength: body.byteLength },
        body
      );
    }
    writeFederationFrame(socket, { type: 'http_res_end', streamId });
  }

  #writeFrameJsonError(
    socket: Socket,
    streamId: string,
    statusCode: number,
    error: string,
    message: string
  ): void {
    const body = Buffer.from(JSON.stringify({ error, message }), 'utf8');
    this.#writeDirectHttpResponse(
      socket,
      streamId,
      statusCode,
      { 'content-type': 'application/json; charset=utf-8' },
      body
    );
  }

  #relayForwardedToSocket(
    socket: Socket,
    streamId: string,
    forwarded: Awaited<ReturnType<typeof injectLocalForward>>,
    onDone: () => void
  ): void {
    writeFederationFrame(socket, {
      type: 'http_res_head',
      streamId,
      statusCode: forwarded.statusCode,
      headers: forwarded.headers,
      isSse: forwarded.isSse
    });
    let finished = false;
    const done = (error?: string): void => {
      if (finished) return;
      finished = true;
      onDone();
      if (!socket.destroyed) {
        writeFederationFrame(socket, {
          type: 'http_res_end',
          streamId,
          ...(error === undefined ? {} : { error })
        });
      }
    };
    forwarded.stream.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.byteLength === 0 || socket.destroyed) return;
      writeFederationFrame(
        socket,
        { type: 'http_res_chunk', streamId, payloadLength: buf.byteLength },
        buf
      );
    });
    forwarded.stream.once('end', () => done());
    forwarded.stream.once('close', () => done());
    forwarded.stream.once('error', (error: Error) => done(error.message));
  }

  async #handleSpokeHttpReq(
    session: ActiveTunnelSession,
    frame: Extract<FederationFrame, { type: 'http_req' }>,
    payload?: Buffer
  ): Promise<void> {
    if (
      typeof frame.streamId !== 'string' ||
      typeof frame.method !== 'string' ||
      typeof frame.path !== 'string'
    ) {
      return;
    }
    const streamId = frame.streamId;
    const fail = (statusCode: number, error: string, message: string): void => {
      if (!session.socket.destroyed) {
        this.#writeFrameJsonError(session.socket, streamId, statusCode, error, message);
      }
    };
    if (session.incomingRequests.has(streamId)) {
      return fail(409, 'duplicate_stream_id', 'Duplicate active federated streamId.');
    }
    if (frame.hopCount === undefined || frame.hopCount < 1) {
      return fail(400, 'invalid_request', 'Federated hop request requires hopCount >= 1.');
    }
    if (frame.hopCount > 1) {
      return fail(
        400,
        'federation_hop_limit_exceeded',
        'Federation single-hop limit exceeded; upstream re-forwarding is forbidden.'
      );
    }
    const targetMachineId = frame.targetMachineId?.trim() ?? '';
    if (targetMachineId === '') {
      return fail(400, 'invalid_request', "'targetMachineId' is required.");
    }

    let parsedTarget: URL;
    try {
      parsedTarget = new URL(frame.path, 'http://127.0.0.1');
    } catch {
      return fail(400, 'invalid_request', 'Invalid proxied path.');
    }
    const rawPathOnly = frame.path.split('?', 1)[0] ?? '';
    const decodedSegments = rawPathOnly
      .split('/')
      .filter((segment) => segment !== '')
      .map((segment) => safeDecodeUriComponent(segment));
    if (decodedSegments.some((segment) => segment === null || segment === '..' || segment === '.')) {
      return fail(400, 'invalid_request', 'Nested or invalid federation proxy path is disallowed.');
    }
    if (
      !parsedTarget.pathname.startsWith('/api/') ||
      parsedTarget.pathname === '/api/m' ||
      parsedTarget.pathname.startsWith('/api/m/')
    ) {
      return fail(
        400,
        'federation_hop_limit_exceeded',
        'Single-hop federation proxy cannot re-enter /api/m/.'
      );
    }
    if (
      parsedTarget.pathname === '/api/remote' ||
      parsedTarget.pathname.startsWith('/api/remote/')
    ) {
      return fail(
        403,
        'federation_proxy_forbidden',
        'Remote management endpoints are not reachable over federation proxies.'
      );
    }
    const canonicalPath = `${parsedTarget.pathname}${parsedTarget.search}`;
    const selfId = this.#selfMachineId();
    const headers =
      typeof frame.headers === 'object' && frame.headers !== null ? frame.headers : {};

    if (targetMachineId === selfId) {
      const bodyStream = frame.end ? undefined : new PassThrough();
      if (bodyStream !== undefined && payload !== undefined && payload.byteLength > 0) {
        bodyStream.write(payload);
      }
      let aborted = false;
      let forwardedAbort: (() => void) | undefined;
      session.incomingRequests.set(streamId, {
        ...(bodyStream === undefined ? {} : { bodyStream }),
        abort: () => {
          aborted = true;
          forwardedAbort?.();
          bodyStream?.destroy();
        }
      });
      try {
        const forwarded = await injectLocalForward(this.#localDeps, {
          method: frame.method,
          path: canonicalPath,
          headers,
          authMode: 'paired_device',
          markFederatedHop: true,
          ...(bodyStream !== undefined
            ? { payload: bodyStream }
            : payload !== undefined
              ? { payload }
              : {})
        });
        if (aborted || this.#sessions.get(session.machineId) !== session) {
          forwarded.abort();
          session.incomingRequests.delete(streamId);
          return;
        }
        forwardedAbort = forwarded.abort;
        session.incomingRequests.set(streamId, {
          ...(bodyStream === undefined ? {} : { bodyStream }),
          abort: () => {
            aborted = true;
            forwarded.abort();
            bodyStream?.destroy();
          }
        });
        this.#relayForwardedToSocket(session.socket, streamId, forwarded, () => {
          session.incomingRequests.delete(streamId);
          bodyStream?.destroy();
        });
      } catch (error) {
        session.incomingRequests.delete(streamId);
        bodyStream?.destroy();
        if (!aborted) {
          fail(
            500,
            'local_forward_failed',
            error instanceof Error ? error.message : String(error)
          );
        }
      }
      return;
    }

    const machine = this.#store.getMachine(targetMachineId);
    if (machine === null || machine.revokedAt !== null) {
      if (this.#uplink.getStatus().connected) {
        return fail(
          400,
          'federation_hop_limit_exceeded',
          'Target machine is not directly attached to this hub; upstream re-forwarding is forbidden.'
        );
      }
      return fail(404, 'machine_not_found', `Machine '${targetMachineId}' was not found.`);
    }

    const targetSession = this.#sessions.get(targetMachineId);
    if (targetSession === undefined || targetSession.socket.destroyed) {
      if (frame.method !== 'GET' && frame.method !== 'HEAD') {
        return fail(503, 'machine_offline_readonly', MACHINE_OFFLINE_READONLY_MESSAGE);
      }
      const snapRecord = this.#store.getSnapshot(targetMachineId);
      if (snapRecord === null) {
        return fail(503, 'machine_offline_readonly', MACHINE_OFFLINE_READONLY_MESSAGE);
      }
      const projected = this.#projectSnapshotRoute(snapRecord.snapshot, parsedTarget);
      if (projected === null) {
        return fail(503, 'machine_offline_readonly', MACHINE_OFFLINE_READONLY_MESSAGE);
      }
      if ('badRequest' in projected) {
        return fail(400, projected.error, projected.message);
      }
      if ('notFound' in projected) {
        return fail(404, projected.error, projected.message);
      }
      const body = Buffer.from(JSON.stringify(projected.body), 'utf8');
      if (!session.socket.destroyed) {
        this.#writeDirectHttpResponse(
          session.socket,
          streamId,
          200,
          {
            'content-type': 'application/json; charset=utf-8',
            'x-sidera-machine-offline': 'snapshot',
            'x-sidera-snapshot-at': snapRecord.updatedAt,
            'cache-control': 'no-store'
          },
          body
        );
      }
      return;
    }

    const targetStreamId = randomUUID();
    let requesterAborted = false;
    let headReceived = false;
    let headTimer: ReturnType<typeof setTimeout> | undefined;
    const cleanupBridge = (): void => {
      if (headTimer !== undefined) {
        clearTimeout(headTimer);
        headTimer = undefined;
      }
    };
    const cleanupRequester = (): void => {
      session.incomingRequests.delete(streamId);
    };
    targetSession.pendingStreams.set(targetStreamId, {
      onHead: (head) => {
        headReceived = true;
        cleanupBridge();
        if (requesterAborted || session.socket.destroyed) return;
        writeFederationFrame(session.socket, {
          type: 'http_res_head',
          streamId,
          statusCode: head.statusCode,
          headers: head.headers,
          isSse: head.isSse
        });
      },
      onChunk: (chunk) => {
        if (requesterAborted || session.socket.destroyed) return;
        writeFederationFrame(
          session.socket,
          { type: 'http_res_chunk', streamId, payloadLength: chunk.byteLength },
          chunk
        );
      },
      onEnd: (error) => {
        cleanupBridge();
        cleanupRequester();
        if (requesterAborted || session.socket.destroyed) return;
        writeFederationFrame(session.socket, {
          type: 'http_res_end',
          streamId,
          ...(error === undefined ? {} : { error })
        });
      }
    });
    headTimer = setTimeout(() => {
      headTimer = undefined;
      if (headReceived || requesterAborted) return;
      targetSession.pendingStreams.delete(targetStreamId);
      if (!targetSession.socket.destroyed) {
        writeFederationFrame(targetSession.socket, { type: 'http_abort', streamId: targetStreamId });
      }
      cleanupRequester();
      if (!session.socket.destroyed) {
        const body = Buffer.from(
          JSON.stringify({
            error: 'federation_gateway_timeout',
            message: 'Remote machine response timed out.'
          }),
          'utf8'
        );
        writeFederationFrame(session.socket, {
          type: 'http_res_head',
          streamId,
          statusCode: 504,
          headers: { 'content-type': 'application/json' },
          isSse: false
        });
        writeFederationFrame(
          session.socket,
          { type: 'http_res_chunk', streamId, payloadLength: body.byteLength },
          body
        );
        writeFederationFrame(session.socket, { type: 'http_res_end', streamId });
      }
    }, TUNNEL_HTTP_HEAD_TIMEOUT_MS);
    headTimer.unref?.();
    session.incomingRequests.set(streamId, {
      forwardChunk: (chunk) => {
        if (targetSession.socket.destroyed) return;
        writeFederationFrame(
          targetSession.socket,
          { type: 'http_req_chunk', streamId: targetStreamId, payloadLength: chunk.byteLength },
          chunk
        );
      },
      forwardEnd: (error) => {
        if (targetSession.socket.destroyed) return;
        writeFederationFrame(targetSession.socket, {
          type: 'http_req_end',
          streamId: targetStreamId,
          ...(error === undefined ? {} : { error })
        });
      },
      abort: () => {
        requesterAborted = true;
        cleanupBridge();
        targetSession.pendingStreams.delete(targetStreamId);
        if (!targetSession.socket.destroyed) {
          writeFederationFrame(targetSession.socket, { type: 'http_abort', streamId: targetStreamId });
        }
      }
    });
    const sent = writeFederationFrame(
      targetSession.socket,
      {
        type: 'http_req',
        streamId: targetStreamId,
        method: frame.method,
        path: canonicalPath,
        headers,
        authMode: 'paired_device',
        end: frame.end === true,
        hopCount: 1,
        targetMachineId
      },
      payload
    );
    if (!sent) {
      cleanupBridge();
      session.incomingRequests.delete(streamId);
      targetSession.pendingStreams.delete(targetStreamId);
      fail(503, 'machine_offline_readonly', MACHINE_OFFLINE_READONLY_MESSAGE);
    }
  }

  async #forwardStreamingHttp(
    request: FastifyRequest,
    reply: FastifyReply,
    input: {
      readonly targetPath: string;
      readonly authMode: FederatedAuthMode;
      readonly open: (params: {
        readonly streamId: string;
        readonly method: string;
        readonly path: string;
        readonly headers: Readonly<Record<string, string | string[]>>;
        readonly end: boolean;
        readonly payload?: Buffer;
        readonly authMode: FederatedAuthMode;
        readonly handlers: PendingTunnelHttpStream;
      }) => {
        readonly writeChunk: (chunk: Buffer) => boolean;
        readonly endRequest: (error?: string) => void;
        readonly abort: () => void;
      } | null;
    }
  ): Promise<unknown> {
    const headers = sanitizeTunnelHeaders(request.headers);
    const payloadOrStream = this.#serializeRequestPayload(request);
    const isStreamPayload =
      payloadOrStream !== undefined && !Buffer.isBuffer(payloadOrStream);
    const initialBuffer = Buffer.isBuffer(payloadOrStream) ? payloadOrStream : undefined;
    const payloadStream = isStreamPayload ? (payloadOrStream as PassThrough) : undefined;
    if (initialBuffer !== undefined) {
      this.#recordTrafficBytes({ relayApiBytes: initialBuffer.byteLength });
    }
    const streamId = randomUUID();

    return new Promise<unknown>((resolve) => {
      let hijacked = false;
      let resolved = false;
      let sseDoneResolve: (() => void) | undefined;
      let untrackRemote: () => void = () => undefined;
      let abortedByClient = false;
      const responseChunks: Buffer[] = [];
      let headMeta: Extract<FederationFrame, { type: 'http_res_head' }> | undefined;
      let handle: {
        readonly writeChunk: (chunk: Buffer) => boolean;
        readonly endRequest: (error?: string) => void;
        readonly abort: () => void;
      } | null = null;

      const destroyPayloadStream = (): void => {
        if (payloadStream !== undefined && !payloadStream.destroyed) {
          payloadStream.destroy();
        }
      };

      const cleanupStream = (): void => {
        if (abortedByClient) return;
        abortedByClient = true;
        clearTimeout(headTimer);
        untrackRemote();
        reply.raw.off('close', onReplyClose);
        request.raw.off('aborted', cleanupStream);
        destroyPayloadStream();
        handle?.abort();
        if (hijacked && !reply.raw.writableEnded) {
          reply.raw.end();
        }
        sseDoneResolve?.();
        if (!resolved) {
          resolved = true;
          resolve(undefined);
        }
      };

      const onReplyClose = (): void => {
        if (!reply.raw.writableFinished && (headMeta?.isSse || !resolved)) {
          cleanupStream();
        }
      };

      const finishNonSse = (
        status: number,
        responseHeaders: Record<string, string | string[]>,
        buf: Buffer
      ): void => {
        if (resolved) return;
        resolved = true;
        clearTimeout(headTimer);
        reply.raw.off('close', onReplyClose);
        request.raw.off('aborted', cleanupStream);
        destroyPayloadStream();
        reply.code(status);
        for (const [key, value] of Object.entries(responseHeaders)) {
          reply.header(key, value);
        }
        resolve(reply.send(buf));
      };

      const headTimer = setTimeout(() => {
        if (headMeta === undefined && !abortedByClient) {
          handle?.abort();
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
      request.raw.on('aborted', cleanupStream);

      const handlers: PendingTunnelHttpStream = {
        onHead: (head) => {
          clearTimeout(headTimer);
          headMeta = head;
          if (abortedByClient) {
            handle?.abort();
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
            untrackRemote = trackRemoteDeviceStream(request, cleanupStream);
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
            reply.raw.off('close', onReplyClose);
            request.raw.off('aborted', cleanupStream);
            destroyPayloadStream();
            if (!reply.raw.writableEnded) {
              reply.raw.end();
            }
            sseDoneResolve?.();
            return;
          }
          if (errorMsg !== undefined) {
            finishNonSse(
              headMeta === undefined ? 503 : 502,
              { 'content-type': 'application/json' },
              Buffer.from(
                JSON.stringify(
                  headMeta === undefined
                    ? {
                        error: 'machine_offline_readonly',
                        message: errorMsg === '' ? MACHINE_OFFLINE_READONLY_MESSAGE : errorMsg
                      }
                    : {
                        error: 'federation_proxy_interrupted',
                        message: errorMsg === '' ? 'Remote machine stream interrupted.' : errorMsg
                      }
                ),
                'utf8'
              )
            );
            return;
          }
          if (headMeta === undefined) {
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
          finishNonSse(headMeta.statusCode, headMeta.headers, Buffer.concat(responseChunks));
        }
      };

      handle = input.open({
        streamId,
        method: request.method,
        path: input.targetPath,
        headers,
        end: !isStreamPayload,
        ...(initialBuffer === undefined ? {} : { payload: initialBuffer }),
        authMode: input.authMode,
        handlers
      });
      if (handle === null) {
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
              if (!handle!.writeChunk(buf)) break;
            }
            if (!abortedByClient) {
              handle!.endRequest();
            }
          } catch (error) {
            if (!abortedByClient) {
              handle!.endRequest(error instanceof Error ? error.message : String(error));
            }
          }
        })();
      }
    });
  }

  async #forwardViaUplinkHub(
    request: FastifyRequest,
    reply: FastifyReply,
    targetMachineId: string,
    targetPath: string
  ): Promise<unknown> {
    return this.#forwardStreamingHttp(request, reply, {
      targetPath,
      authMode: 'paired_device',
      open: (params) => {
        const streamHandle = this.#uplink.requestHttp(
          {
            method: params.method,
            path: params.path,
            headers: params.headers,
            authMode: params.authMode,
            end: params.end,
            ...(params.payload === undefined ? {} : { payload: params.payload }),
            targetMachineId,
            hopCount: 1
          },
          params.handlers
        );
        if (streamHandle === null) return null;
        return {
          writeChunk: (chunk) => streamHandle.writeChunk(chunk),
          endRequest: (error) => streamHandle.endRequest(error),
          abort: () => streamHandle.abort()
        };
      }
    });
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
    if (
      parsedTarget.pathname === '/api/remote' ||
      parsedTarget.pathname.startsWith('/api/remote/')
    ) {
      return reply.code(403).send({
        error: 'federation_proxy_forbidden',
        message: 'Remote management endpoints are not reachable over federation proxies.'
      });
    }

    const selfSettings = this.#localDeps.remoteAccess.getSettings();
    const authCtx = getRequestAccessContext(request);
    const authMode: FederatedAuthMode =
      authCtx?.authMode === 'paired_device' ? 'paired_device' : 'local_loopback';

    if (machineId === selfSettings.machineId) {
      return this.#forwardToSelf(request, reply, canonicalTargetPath, authMode);
    }

    const machine = this.#store.getMachine(machineId);
    if (machine === null || machine.revokedAt !== null) {
      if (this.#isActiveSpoke()) {
        const uplinkStatus = this.#uplink.getStatus();
        const knownViaHub =
          machineId === uplinkStatus.hubMachineId ||
          this.#cachedPanoramaMachine(machineId) !== undefined;
        if (knownViaHub) {
          if (!uplinkStatus.connected) {
            return reply.code(503).send({
              error: 'machine_offline_readonly',
              message: MACHINE_OFFLINE_READONLY_MESSAGE
            });
          }
          return this.#forwardViaUplinkHub(
            request,
            reply,
            machineId,
            canonicalTargetPath
          );
        }
      }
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
    return this.#forwardStreamingHttp(request, reply, {
      targetPath,
      authMode,
      open: (params) => {
        session.pendingStreams.set(params.streamId, params.handlers);
        const sent = writeFederationFrame(
          session.socket,
          {
            type: 'http_req',
            streamId: params.streamId,
            method: params.method,
            path: params.path,
            headers: params.headers,
            authMode: params.authMode,
            end: params.end
          },
          params.payload
        );
        if (!sent) {
          session.pendingStreams.delete(params.streamId);
          return null;
        }
        let aborted = false;
        return {
          writeChunk: (chunk) =>
            writeFederationFrame(
              session.socket,
              {
                type: 'http_req_chunk',
                streamId: params.streamId,
                payloadLength: chunk.byteLength
              },
              chunk
            ),
          endRequest: (error) => {
            writeFederationFrame(session.socket, {
              type: 'http_req_end',
              streamId: params.streamId,
              ...(error === undefined ? {} : { error })
            });
          },
          abort: () => {
            if (aborted) return;
            aborted = true;
            session.pendingStreams.delete(params.streamId);
            writeFederationFrame(session.socket, {
              type: 'http_abort',
              streamId: params.streamId
            });
          }
        };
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
    this.#schedulePanoramaBroadcast();
  }

  close(): void {
    this.#closing = true;
    this.#panoramaCache = null;
    this.#panoramaBroadcastDirty = false;
    if (this.#panoramaBroadcastTimer !== undefined) {
      clearTimeout(this.#panoramaBroadcastTimer);
      this.#panoramaBroadcastTimer = undefined;
    }
    if (this.#unsubscribeUiEvents !== undefined) {
      this.#unsubscribeUiEvents();
      this.#unsubscribeUiEvents = undefined;
    }
    this.#uplink.close();
    for (const session of [...this.#sessions.values()]) {
      this.#closeSession(session, 'Server shutting down.');
    }
    this.#consumedTicketIds.clear();
    this.#inFlightTicketIds.clear();
  }
}
