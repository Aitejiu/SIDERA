import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type {
  AgentProfile,
  AgentProfileRegistry,
  AgentSession,
  AgentWorkspace
} from '@sidera/agent';
import {
  OrchestrationConflictError,
  OrchestrationNotFoundError,
  OrchestrationValidationError,
  OrchestrationWorktreeError,
  SAFE_GIT_CONFIG_ARGS,
  buildCleanGitEnv,
  narrowPermissions,
  type AuthorityPolicy,
  type DecisionGate,
  type GateKind,
  type MailMessage,
  type OrchestrationEvent,
  type OrchestrationHub,
  type OrchestrationRun,
  type PermissionPolicy,
  type SeatDefinition,
  type SeatWakePromptFormatter,
  type WorkspaceLease
} from '@sidera/orchestration';
import { readJsonFile, writeJsonAtomic0600 } from '../../shared/atomic-json.js';
import type { AllowedWorkspaceRootsPort } from '../../shared/allowed-roots.js';
import type { ChatCoordinationPort } from '../../shared/chat-bridge.js';
import type {
  ChatMetadata,
  ChatMetadataStore
} from '../../shared/session-meta-ports.js';
import {
  createChatRuntimeStatusRegistry,
  type ChatRuntimeStatusRegistry
} from '../../shared/chat-runtime-status.js';
import {
  HttpError,
  asRecord,
  badRequest,
  conflict,
  forbidden,
  notFound,
  optionalRecord
} from '../../shared/http-errors.js';
import type { RoleMetadataStore } from '../../shared/profile-meta-ports.js';
import { createInMemoryRoleMetadataStore } from '../../shared/l2-profile-facade.js';
import { createInMemoryChatMetadataStore } from '../../shared/l2-session-facade.js';
import type {
  DemandBriefShareAttachment,
  DemandBriefShareResult,
  ShareCliPort
} from '../../shared/share-ports.js';
import { openSseStream, type SseStream } from '../../shared/sse.js';
import {
  applyConventionsPatch,
  createDefaultConventions,
  normalizeConventions,
  readGitHeadBranchSync,
  refreshDetectedDocuments
} from './conventions.js';
import {
  collectDemandAsks,
  collectDemandProposals,
  collectDemandSubtopics,
  enrichDemand,
  enrichSubtopic,
  listEnrichedDemands,
  makeUniqueSlug,
  slugifySubtopic
} from './demands.js';
import { registerTaskSpaceCliRoutes } from './cli-routes.js';
import {
  AUTONOMY_MODES,
  BRANCH_POLICIES,
  DEFAULT_ALLOWED_PROFILE_IDS,
  DEMAND_DESTINATIONS,
  DEMAND_STATUSES,
  type AgentPool,
  type AutonomyMode,
  type BranchPolicy,
  type DemandDestination,
  type DemandRecord,
  type DemandStatus,
  type PeerDiffStats,
  type PeerSessionRecord,
  type PeerStatus,
  type ProjectConventions,
  type ProposalStatus,
  type RoleKind,
  type RoleProposal,
  type StoredTaskSpace,
  type SubtopicRecord,
  type SubtopicStatus,
  type TaskSpaceIndexFile,
  type UiHandoffRecord,
  type WakeupReceipt,
  type WorkerAskRecord
} from './types.js';

export interface TaskSpaceModuleOptions {
  readonly hub: OrchestrationHub;
  readonly profiles: AgentProfileRegistry;
  readonly dataDir: string;
  readonly worktreesRoot: string;
  readonly allowedRoots: AllowedWorkspaceRootsPort;
  readonly workspace?: AgentWorkspace;
  readonly chatMetadataStore?: ChatMetadataStore;
  readonly roleMetadataStore?: RoleMetadataStore;
  readonly chatPort?: ChatCoordinationPort;
  readonly runtimeStatus?: ChatRuntimeStatusRegistry;
  readonly wakeupQuietWindowMs?: number;
  readonly presenceTtlMs?: number;
  readonly sharePort?: ShareCliPort;
  readonly runtimeConfigStore?: import('../../shared/profile-meta-ports.js').RuntimeConfigStore;
  readonly uiEvents?: import('../../shared/ui-events.js').UiEventBus;
}

export interface TaskSpaceModule {
  readonly name: 'task-space';
  register(app: FastifyInstance): void;
  appendShareToDemand(input: DemandBriefShareAttachment): Promise<DemandBriefShareResult>;
  createTaskFromShare(input: {
    readonly project: string;
    readonly title: string;
    readonly category?: string;
    readonly goalSummary?: string;
    readonly sourceChatId?: string;
    readonly shareId?: string;
    readonly envelope?: string;
  }): Promise<Record<string, unknown>>;
  dispose(): void;
}

interface SeatCreateInput {
  readonly seatId?: string;
  readonly name?: string;
  readonly roleTitle?: string;
  readonly profileId?: string;
  readonly runtimeId?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly maxConcurrent?: number;
  readonly onHold?: boolean;
  readonly permissions?: PermissionPolicy;
  readonly authority?: AuthorityPolicy;
}

interface ManagerChatResult {
  readonly chatId: string;
  readonly session: AgentSession;
  readonly created: boolean;
  readonly summary: Record<string, unknown> | null;
}

interface CallerContext {
  readonly chatId: string;
  readonly state: AgentSession['state'];
  readonly metadata: ChatMetadata;
  readonly profileId: string;
  readonly profile: AgentProfile | null;
  readonly studioAuthority: boolean;
  readonly isTopLevelManager: boolean;
  readonly roleKind: string | null;
}

interface PeerTurnOutcome {
  readonly status: PeerStatus;
  readonly reportedStatus?: string;
  readonly summary: string;
  readonly error?: string;
  readonly turnOutcome?: string;
}

const MAX_PATCH_BYTES = 256 * 1024;

function requireParam(params: unknown, key: string): string {
  const value = (params as Record<string, unknown> | undefined)?.[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw badRequest(`${key} is required`);
  }
  return value.trim();
}

function parseAfterSeq(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw badRequest('afterSeq must be a non-negative number');
  }
  return parsed;
}

function parseSeatCreateInput(raw: Record<string, unknown>, context: string): SeatCreateInput {
  const stringField = (key: string): string | undefined => {
    const value = raw[key];
    if (value === undefined) return undefined;
    if (typeof value !== 'string') throw badRequest(`${context}.${key} must be a string`);
    return value;
  };
  const input: {
    seatId?: string;
    name?: string;
    roleTitle?: string;
    profileId?: string;
    runtimeId?: string;
    model?: string;
    effort?: string;
    maxConcurrent?: number;
    onHold?: boolean;
    permissions?: PermissionPolicy;
    authority?: AuthorityPolicy;
  } = {};
  const seatId = stringField('seatId');
  if (seatId !== undefined) input.seatId = seatId;
  const name = stringField('name');
  if (name !== undefined) input.name = name;
  const roleTitle = stringField('roleTitle');
  if (roleTitle !== undefined) input.roleTitle = roleTitle;
  const profileId = stringField('profileId');
  if (profileId !== undefined) input.profileId = profileId;
  const runtimeId = stringField('runtimeId');
  if (runtimeId !== undefined) input.runtimeId = runtimeId;
  const model = stringField('model');
  if (model !== undefined) input.model = model;
  const effort = stringField('effort');
  if (effort !== undefined) input.effort = effort;
  if (raw.maxConcurrent !== undefined) {
    if (
      typeof raw.maxConcurrent !== 'number' ||
      !Number.isInteger(raw.maxConcurrent) ||
      raw.maxConcurrent < 1
    ) {
      throw badRequest(`${context}.maxConcurrent must be a positive integer`);
    }
    input.maxConcurrent = raw.maxConcurrent;
  }
  if (raw.onHold !== undefined) {
    if (typeof raw.onHold !== 'boolean') throw badRequest(`${context}.onHold must be a boolean`);
    input.onHold = raw.onHold;
  }
  if (raw.permissions !== undefined) {
    if (
      typeof raw.permissions !== 'object' ||
      raw.permissions === null ||
      Array.isArray(raw.permissions)
    ) {
      throw badRequest(`${context}.permissions must be an object`);
    }
    input.permissions = raw.permissions as PermissionPolicy;
  }
  if (raw.authority !== undefined) {
    if (
      typeof raw.authority !== 'object' ||
      raw.authority === null ||
      Array.isArray(raw.authority)
    ) {
      throw badRequest(`${context}.authority must be an object`);
    }
    input.authority = raw.authority as AuthorityPolicy;
  }
  return input;
}

function parseAutonomyModeStrict(raw: unknown): AutonomyMode {
  if (typeof raw !== 'string' || !(AUTONOMY_MODES as readonly string[]).includes(raw)) {
    throw badRequest(
      'autonomyMode must be plan_then_merge_gate, auto_until_merge_gate, or full_local_auto'
    );
  }
  return raw as AutonomyMode;
}

function parseBranchPolicyStrict(raw: unknown): BranchPolicy {
  if (typeof raw !== 'string' || !(BRANCH_POLICIES as readonly string[]).includes(raw)) {
    throw badRequest(
      'branchPolicy must be isolated_no_merge, verify_then_merge, or direct_branch'
    );
  }
  return raw as BranchPolicy;
}

function parseDemandStatusStrict(raw: unknown): DemandStatus {
  if (typeof raw !== 'string' || !(DEMAND_STATUSES as readonly string[]).includes(raw)) {
    throw badRequest(
      'status must be memo, awaiting_plan, in_progress, awaiting_merge, done, or archived'
    );
  }
  return raw as DemandStatus;
}

function parseDestinationStrict(raw: unknown): DemandDestination {
  if (typeof raw !== 'string' || !(DEMAND_DESTINATIONS as readonly string[]).includes(raw)) {
    throw badRequest('destination must be manager, memo, or subtask');
  }
  return raw as DemandDestination;
}

function slugSafePart(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_-]/g, '_');
}

function canonicalPath(rawPath: string): string {
  const resolved = path.resolve(rawPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

const MANAGER_SEAT_ID = 'manager';
const peerSeatIdFor = (subtopicId: string, profileId: string): string =>
  `peer:${subtopicId}:${profileId}`;
const RECEIPT_SUBJECT_PREFIX = 'sidera_receipt:';

function runGitCommand(
  cwd: string,
  args: readonly string[]
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      'git',
      [...SAFE_GIT_CONFIG_ARGS, '-C', cwd, ...args],
      {
        encoding: 'utf8',
        timeout: 8000,
        maxBuffer: 8 * 1024 * 1024,
        env: buildCleanGitEnv()
      },
      (error, stdout, stderr) => {
        if (error) {
          const rawCode = (error as NodeJS.ErrnoException & { code?: unknown }).code;
          resolve({
            code: typeof rawCode === 'number' ? rawCode : 1,
            stdout: typeof stdout === 'string' ? stdout : '',
            stderr: typeof stderr === 'string' ? stderr : ''
          });
          return;
        }
        resolve({
          code: 0,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : ''
        });
      }
    );
  });
}

async function validateGitBranchFormat(projectPath: string, branch: string): Promise<boolean> {
  if (!branch || branch.startsWith('-') || branch.includes('\0')) return false;
  const result = await runGitCommand(projectPath, ['check-ref-format', '--branch', branch]);
  return result.code === 0;
}

async function checkpointDirtyWorktreeBeforeMerge(
  worktreePath: string,
  branch: string
): Promise<{ readonly ok: boolean; readonly error?: string }> {
  const addRes = await runGitCommand(worktreePath, ['add', '-A']);
  if (addRes.code !== 0) {
    return {
      ok: false,
      error:
        addRes.stderr.trim() ||
        addRes.stdout.trim() ||
        'git add -A failed during merge checkpoint'
    };
  }
  const commitRes = await runGitCommand(worktreePath, [
    '-c',
    'user.name=Sidera',
    '-c',
    'user.email=sidera@local',
    'commit',
    '-m',
    `chore: checkpoint ${branch} before merge`
  ]);
  if (commitRes.code !== 0) {
    const statusRes = await runGitCommand(worktreePath, ['status', '--porcelain', '-uall']);
    if (statusRes.code === 0 && statusRes.stdout.trim().length === 0) {
      return { ok: true };
    }
    return {
      ok: false,
      error:
        commitRes.stderr.trim() ||
        commitRes.stdout.trim() ||
        'git commit failed during merge checkpoint'
    };
  }
  return { ok: true };
}

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((entry): entry is string => typeof entry === 'string');
}

function normalizePeerRecord(
  raw: unknown,
  profileId: string,
  fallbackTime: string
): PeerSessionRecord | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const chatId = typeof record.chatId === 'string' ? record.chatId : '';
  if (chatId.length === 0) return null;
  const roleKindRaw = record.roleKind;
  const roleKind: RoleKind =
    roleKindRaw === 'manager' ||
    roleKindRaw === 'worker' ||
    roleKindRaw === 'reviewer' ||
    roleKindRaw === 'verifier'
      ? roleKindRaw
      : 'worker';
  const statusRaw = record.status;
  const status: PeerStatus =
    statusRaw === 'idle' ||
    statusRaw === 'running' ||
    statusRaw === 'completed' ||
    statusRaw === 'failed' ||
    statusRaw === 'ask'
      ? statusRaw
      : 'idle';
  return {
    profileId: typeof record.profileId === 'string' ? record.profileId : profileId,
    chatId,
    runtimeId: typeof record.runtimeId === 'string' ? record.runtimeId : 'claude',
    roleKind,
    readOnly: record.readOnly === true,
    status,
    ...(typeof record.reportedStatus === 'string'
      ? { reportedStatus: record.reportedStatus }
      : {}),
    ...(typeof record.summary === 'string' ? { summary: record.summary } : {}),
    ...(typeof record.question === 'string' ? { question: record.question } : {}),
    ...(Array.isArray(record.options)
      ? { options: record.options.filter((entry): entry is string => typeof entry === 'string') }
      : {}),
    ...(typeof record.askId === 'string' ? { askId: record.askId } : {}),
    ...(typeof record.lastPrompt === 'string' ? { lastPrompt: record.lastPrompt } : {}),
    ...(typeof record.lastDispatchedAt === 'string'
      ? { lastDispatchedAt: record.lastDispatchedAt }
      : {}),
    ...(typeof record.lastCompletedAt === 'string'
      ? { lastCompletedAt: record.lastCompletedAt }
      : {}),
    dispatchSeq:
      typeof record.dispatchSeq === 'number' && Number.isFinite(record.dispatchSeq)
        ? record.dispatchSeq
        : 0,
    ...(typeof record.receiptQueuedSeq === 'number'
      ? { receiptQueuedSeq: record.receiptQueuedSeq }
      : {}),
    ...(typeof record.commit === 'string' || record.commit === null
      ? { commit: record.commit }
      : {}),
    ...(record.diff !== undefined && record.diff !== null && typeof record.diff === 'object'
      ? {
          diff: {
            files: Number((record.diff as Record<string, unknown>).files ?? 0),
            additions: Number((record.diff as Record<string, unknown>).additions ?? 0),
            deletions: Number((record.diff as Record<string, unknown>).deletions ?? 0)
          }
        }
      : {}),
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : fallbackTime,
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : fallbackTime
  };
}

function normalizeDemandRecord(
  raw: unknown,
  spaceId: string,
  demandId: string,
  fallbackTime: string
): DemandRecord | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.title !== 'string') return null;
  const destinationRaw = record.destination;
  const destination: DemandDestination =
    destinationRaw === 'manager' || destinationRaw === 'memo' || destinationRaw === 'subtask'
      ? destinationRaw
      : 'manager';
  const statusRaw = record.status;
  const status: DemandStatus =
    typeof statusRaw === 'string' && (DEMAND_STATUSES as readonly string[]).includes(statusRaw)
      ? (statusRaw as DemandStatus)
      : 'memo';
  return {
    demandId: typeof record.demandId === 'string' ? record.demandId : demandId,
    spaceId: typeof record.spaceId === 'string' ? record.spaceId : spaceId,
    title: record.title,
    goal: typeof record.goal === 'string' ? record.goal : record.title,
    briefMarkdown:
      typeof record.briefMarkdown === 'string'
        ? record.briefMarkdown
        : typeof record.goal === 'string'
          ? record.goal
          : record.title,
    destination,
    parentDemandId:
      typeof record.parentDemandId === 'string' ? record.parentDemandId : null,
    status,
    planMarkdown: typeof record.planMarkdown === 'string' ? record.planMarkdown : null,
    planSummary: typeof record.planSummary === 'string' ? record.planSummary : null,
    ephemeralProfileIds: normalizeStringArray(record.ephemeralProfileIds),
    subtopicIds: normalizeStringArray(record.subtopicIds),
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : fallbackTime,
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : fallbackTime,
    archivedAt: typeof record.archivedAt === 'string' ? record.archivedAt : null,
    completedAt: typeof record.completedAt === 'string' ? record.completedAt : null
  };
}

function normalizeSubtopicRecord(
  raw: unknown,
  fallbackTime: string
): SubtopicRecord | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.subtopicId !== 'string' ||
    typeof record.demandId !== 'string' ||
    typeof record.title !== 'string' ||
    typeof record.branch !== 'string' ||
    typeof record.worktreePath !== 'string'
  ) {
    return null;
  }
  const statusRaw = record.status;
  const status: SubtopicStatus =
    statusRaw === 'active' ||
    statusRaw === 'awaiting_merge' ||
    statusRaw === 'merged' ||
    statusRaw === 'archived' ||
    statusRaw === 'done'
      ? statusRaw
      : 'active';
  const sessions: Record<string, PeerSessionRecord> = {};
  if (typeof record.sessions === 'object' && record.sessions !== null && !Array.isArray(record.sessions)) {
    for (const [profileId, rawPeer] of Object.entries(record.sessions as Record<string, unknown>)) {
      const peer = normalizePeerRecord(rawPeer, profileId, fallbackTime);
      if (peer) sessions[profileId] = peer;
    }
  }
  return {
    subtopicId: record.subtopicId,
    demandId: record.demandId,
    title: record.title,
    slug: typeof record.slug === 'string' ? record.slug : slugifySubtopic(record.title),
    branch: record.branch,
    baseBranch: typeof record.baseBranch === 'string' ? record.baseBranch : 'main',
    baseCommit: typeof record.baseCommit === 'string' ? record.baseCommit : null,
    worktreePath: record.worktreePath,
    worktreeLeaseId: typeof record.worktreeLeaseId === 'string' ? record.worktreeLeaseId : null,
    status,
    worktreeRemoved: record.worktreeRemoved === true,
    description: typeof record.description === 'string' ? record.description : null,
    sessions,
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : fallbackTime,
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : fallbackTime,
    mergedAt: typeof record.mergedAt === 'string' ? record.mergedAt : null,
    mergeCommit: typeof record.mergeCommit === 'string' ? record.mergeCommit : null,
    archivedAt: typeof record.archivedAt === 'string' ? record.archivedAt : null
  };
}

function normalizeProposalRecord(
  raw: unknown,
  proposalId: string,
  fallbackTime: string
): RoleProposal | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.profileId !== 'string' || typeof record.name !== 'string') return null;
  const status: ProposalStatus =
    record.status === 'approved' || record.status === 'rejected' ? record.status : 'pending';
  return {
    proposalId: typeof record.proposalId === 'string' ? record.proposalId : proposalId,
    demandId: typeof record.demandId === 'string' ? record.demandId : null,
    profileId: record.profileId,
    name: record.name,
    description:
      typeof record.description === 'string' && record.description.trim().length > 0
        ? record.description
        : record.name,
    ...(typeof record.avatar === 'string' ? { avatar: record.avatar } : {}),
    ...(typeof record.permissions === 'object' && record.permissions !== null
      ? { permissions: record.permissions as PermissionPolicy }
      : {}),
    ...(typeof record.appendSystemPrompt === 'string'
      ? { appendSystemPrompt: record.appendSystemPrompt }
      : {}),
    ...(typeof record.systemPrompt === 'string' ? { systemPrompt: record.systemPrompt } : {}),
    ...(typeof record.preferredRuntimeId === 'string'
      ? { preferredRuntimeId: record.preferredRuntimeId }
      : {}),
    ...(Array.isArray(record.skillSlugs)
      ? { skillSlugs: normalizeStringArray(record.skillSlugs) }
      : {}),
    ...(Array.isArray(record.mcpServerNames)
      ? { mcpServerNames: normalizeStringArray(record.mcpServerNames) }
      : {}),
    status,
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : fallbackTime,
    ...(typeof record.resolvedAt === 'string' ? { resolvedAt: record.resolvedAt } : {}),
    ...(typeof record.resolvedBy === 'string' ? { resolvedBy: record.resolvedBy } : {})
  };
}

function normalizeAskRecord(
  raw: unknown,
  askId: string,
  fallbackTime: string
): WorkerAskRecord | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.subtopicId !== 'string' ||
    typeof record.chatId !== 'string' ||
    typeof record.profileId !== 'string' ||
    typeof record.question !== 'string'
  ) {
    return null;
  }
  return {
    askId: typeof record.askId === 'string' ? record.askId : askId,
    subtopicId: record.subtopicId,
    chatId: record.chatId,
    profileId: record.profileId,
    question: record.question,
    options: normalizeStringArray(record.options),
    status: record.status === 'answered' ? 'answered' : 'pending',
    reply: typeof record.reply === 'string' ? record.reply : null,
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : fallbackTime,
    answeredAt: typeof record.answeredAt === 'string' ? record.answeredAt : null
  };
}

function normalizeStoredSpace(
  raw: Record<string, unknown>,
  spaceId: string,
  now: string
): StoredTaskSpace | null {
  if (
    typeof raw.projectPath !== 'string' ||
    typeof raw.runId !== 'string' ||
    typeof raw.title !== 'string'
  ) {
    return null;
  }
  const projectPath = path.resolve(raw.projectPath);
  const conventions = normalizeConventions(
    typeof raw.conventions === 'object' && raw.conventions !== null
      ? (raw.conventions as Partial<ProjectConventions>)
      : undefined,
    projectPath
  );
  const autonomyModeRaw = raw.autonomyMode;
  const autonomyMode: AutonomyMode =
    typeof autonomyModeRaw === 'string' && (AUTONOMY_MODES as readonly string[]).includes(autonomyModeRaw)
      ? (autonomyModeRaw as AutonomyMode)
      : 'plan_then_merge_gate';
  const poolRaw =
    typeof raw.agentPool === 'object' && raw.agentPool !== null && !Array.isArray(raw.agentPool)
      ? (raw.agentPool as Record<string, unknown>)
      : {};
  const allowedProfileIds = normalizeStringArray(poolRaw.allowedProfileIds);
  const agentPool: AgentPool = {
    managerProfileId:
      typeof poolRaw.managerProfileId === 'string' && poolRaw.managerProfileId.trim().length > 0
        ? poolRaw.managerProfileId.trim()
        : 'manager',
    managerChatId:
      typeof poolRaw.managerChatId === 'string' ? poolRaw.managerChatId : null,
    mode: poolRaw.mode === 'selected' ? 'selected' : 'all',
    allowedProfileIds:
      allowedProfileIds.length > 0 ? allowedProfileIds : [...DEFAULT_ALLOWED_PROFILE_IDS],
    updatedAt: typeof poolRaw.updatedAt === 'string' ? poolRaw.updatedAt : now
  };
  const demands: Record<string, DemandRecord> = {};
  if (typeof raw.demands === 'object' && raw.demands !== null && !Array.isArray(raw.demands)) {
    for (const [demandId, rawDemand] of Object.entries(raw.demands as Record<string, unknown>)) {
      const normalized = normalizeDemandRecord(rawDemand, spaceId, demandId, now);
      if (normalized) demands[demandId] = normalized;
    }
  } else if (Array.isArray(raw.demands)) {
    for (const rawDemand of raw.demands) {
      const candidate =
        typeof rawDemand === 'object' && rawDemand !== null
          ? (rawDemand as Record<string, unknown>)
          : {};
      const demandId = typeof candidate.demandId === 'string' ? candidate.demandId : `dmd_${randomUUID()}`;
      const normalized = normalizeDemandRecord(rawDemand, spaceId, demandId, now);
      if (normalized) demands[normalized.demandId] = normalized;
    }
  }
  const subtopics: Record<string, SubtopicRecord> = {};
  if (typeof raw.subtopics === 'object' && raw.subtopics !== null && !Array.isArray(raw.subtopics)) {
    for (const [subtopicId, rawSubtopic] of Object.entries(raw.subtopics as Record<string, unknown>)) {
      const normalized = normalizeSubtopicRecord(rawSubtopic, now);
      if (normalized) subtopics[normalized.subtopicId || subtopicId] = normalized;
    }
  } else if (Array.isArray(raw.subtopics)) {
    for (const rawSubtopic of raw.subtopics) {
      const normalized = normalizeSubtopicRecord(rawSubtopic, now);
      if (normalized) subtopics[normalized.subtopicId] = normalized;
    }
  }
  const proposals: Record<string, RoleProposal> = {};
  if (typeof raw.proposals === 'object' && raw.proposals !== null && !Array.isArray(raw.proposals)) {
    for (const [proposalId, rawProposal] of Object.entries(raw.proposals as Record<string, unknown>)) {
      const normalized = normalizeProposalRecord(rawProposal, proposalId, now);
      if (normalized) proposals[proposalId] = normalized;
    }
  } else if (Array.isArray(raw.proposals)) {
    for (const rawProposal of raw.proposals) {
      const normalized = normalizeProposalRecord(rawProposal, `prp_${randomUUID()}`, now);
      if (normalized) proposals[normalized.proposalId] = normalized;
    }
  }
  const workerAsks: Record<string, WorkerAskRecord> = {};
  if (
    typeof raw.workerAsks === 'object' &&
    raw.workerAsks !== null &&
    !Array.isArray(raw.workerAsks)
  ) {
    for (const [askId, rawAsk] of Object.entries(raw.workerAsks as Record<string, unknown>)) {
      const normalized = normalizeAskRecord(rawAsk, askId, now);
      if (normalized) workerAsks[normalized.askId] = normalized;
    }
  }
  const normalizeRecordMap = (value: unknown): Record<string, Record<string, unknown>> => {
    const out: Record<string, Record<string, unknown>> = {};
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return out;
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
        out[key] = { ...(entry as Record<string, unknown>) };
      }
    }
    return out;
  };
  const overviewRaw =
    typeof raw.projectOverview === 'object' && raw.projectOverview !== null && !Array.isArray(raw.projectOverview)
      ? (raw.projectOverview as Record<string, unknown>)
      : {};
  const projectOverview = {
    summary: typeof overviewRaw.summary === 'string' ? overviewRaw.summary : '',
    milestones: Array.isArray(overviewRaw.milestones) ? [...overviewRaw.milestones] : [],
    notes: Array.isArray(overviewRaw.notes) ? [...overviewRaw.notes] : [],
    workstreams: Array.isArray(overviewRaw.workstreams) ? [...overviewRaw.workstreams] : []
  };
  const uiHandoffs: Record<string, UiHandoffRecord[]> = {};
  if (typeof raw.uiHandoffs === 'object' && raw.uiHandoffs !== null && !Array.isArray(raw.uiHandoffs)) {
    for (const [taskId, entries] of Object.entries(raw.uiHandoffs as Record<string, unknown>)) {
      if (!Array.isArray(entries)) continue;
      uiHandoffs[taskId] = entries.filter(
        (entry): entry is UiHandoffRecord =>
          typeof entry === 'object' && entry !== null && !Array.isArray(entry)
      );
    }
  }
  const poolUiRaw =
    typeof raw.uiAgentPool === 'object' && raw.uiAgentPool !== null && !Array.isArray(raw.uiAgentPool)
      ? (raw.uiAgentPool as Record<string, unknown>)
      : {};
  const recruitingPolicy =
    poolUiRaw.recruitingPolicy === 'pool_only' || poolUiRaw.recruitingPolicy === 'allow_permanent'
      ? poolUiRaw.recruitingPolicy
      : 'confirm_permanent_allow_ephemeral';
  return {
    spaceId,
    title: raw.title,
    projectPath,
    runId: raw.runId,
    archived: raw.archived === true,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : now,
    autonomyMode,
    conventions,
    agentPool,
    demands,
    subtopics,
    proposals,
    workerAsks,
    revision:
      typeof raw.revision === 'number' && Number.isInteger(raw.revision) && raw.revision >= 1
        ? raw.revision
        : 1,
    projectOverview,
    uiDemandExtras: normalizeRecordMap(raw.uiDemandExtras),
    uiTaskExtras: normalizeRecordMap(raw.uiTaskExtras),
    uiHandoffs,
    uiAgentPool: {
      recruitingPolicy,
      defaultReviewerRoleId:
        typeof poolUiRaw.defaultReviewerRoleId === 'string' && poolUiRaw.defaultReviewerRoleId.trim().length > 0
          ? poolUiRaw.defaultReviewerRoleId.trim()
          : null,
      defaultVerifierRoleId:
        typeof poolUiRaw.defaultVerifierRoleId === 'string' && poolUiRaw.defaultVerifierRoleId.trim().length > 0
          ? poolUiRaw.defaultVerifierRoleId.trim()
          : null
    }
  };
}

function publicSpace(space: StoredTaskSpace): Record<string, unknown> {
  return {
    spaceId: space.spaceId,
    title: space.title,
    projectPath: space.projectPath,
    runId: space.runId,
    archived: space.archived,
    createdAt: space.createdAt,
    updatedAt: space.updatedAt,
    autonomyMode: space.autonomyMode,
    conventions: space.conventions,
    agentPool: space.agentPool,
    demandCount: Object.keys(space.demands).length,
    subtopicCount: Object.keys(space.subtopics).length
  };
}

function inferRoleKind(profileId: string, profile: AgentProfile | null, readOnly: boolean): RoleKind {
  if (profileId === 'manager') return 'manager';
  if (readOnly || profileId === 'reviewer' || profile?.permissions?.mode === 'read-only') {
    return 'reviewer';
  }
  if (profileId === 'qa' || profileId.includes('verif')) return 'verifier';
  return 'worker';
}

function isReadOnlyProfile(profileId: string, profile: AgentProfile | null): boolean {
  return profileId === 'reviewer' || profile?.permissions?.mode === 'read-only';
}

export function createTaskSpaceModule(options: TaskSpaceModuleOptions): TaskSpaceModule {
  const { hub, profiles, allowedRoots } = options;
  const dataDir = path.resolve(options.dataDir);
  const worktreesRoot = path.resolve(options.worktreesRoot);
  const indexPath = path.join(dataDir, 'l4', 'task-spaces.json');
  const workspace = options.workspace;
  const chatMetadataStore =
    options.chatMetadataStore ??
    options.chatPort?.metadataStore ??
    createInMemoryChatMetadataStore();
  const chatPort = options.chatPort;
  const runtimeStatus = options.runtimeStatus ?? createChatRuntimeStatusRegistry();
  const roleMetadataStore = options.roleMetadataStore ?? createInMemoryRoleMetadataStore();
  const wakeupQuietWindowMs = options.wakeupQuietWindowMs ?? 2000;
  const presenceTtlMs = options.presenceTtlMs;

  const loaded = readJsonFile<Partial<TaskSpaceIndexFile> | null>(indexPath, null);
  const spaces: Record<string, StoredTaskSpace> = {};
  if (loaded?.spaces && typeof loaded.spaces === 'object') {
    for (const [spaceId, raw] of Object.entries(loaded.spaces)) {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
      const normalized = normalizeStoredSpace(
        raw as unknown as Record<string, unknown>,
        spaceId,
        new Date().toISOString()
      );
      if (normalized) spaces[spaceId] = normalized;
    }
  }

  const saveIndex = (): void => {
    writeJsonAtomic0600(indexPath, { version: 2, spaces });
  };

  allowedRoots.registerRoot(worktreesRoot);
  for (const space of Object.values(spaces)) {
    allowedRoots.registerRoot(space.projectPath);
    for (const subtopic of Object.values(space.subtopics)) {
      try {
        allowedRoots.registerRoot(subtopic.worktreePath);
      } catch {
        // Ignore invalid persisted worktree paths.
      }
    }
  }

  const runs = new Map<string, OrchestrationRun>();
  const runEventUnsubscribers = new Map<string, () => void>();
  const inFlightReceiptMailIdsBySpace = new Map<string, Set<string>>();
  const getInFlightMailIds = (spaceId: string): Set<string> => {
    let set = inFlightReceiptMailIdsBySpace.get(spaceId);
    if (!set) {
      set = new Set<string>();
      inFlightReceiptMailIdsBySpace.set(spaceId, set);
    }
    return set;
  };
  const l3ManagerTurnDepth = new Map<string, number>();
  const typingHolds = new Map<
    string,
    { active: boolean; reason: string | null; expiresAt: string | null }
  >();
  const unboundTypingHolds = new Map<
    string,
    { active: boolean; reason: string | null; expiresAt: string | null }
  >();
  const spaceStreams = new Map<string, Set<SseStream>>();
  const managerEnsureLocks = new Map<string, Promise<ManagerChatResult>>();
  let disposed = false;

  const requireWorkspace = (): AgentWorkspace => {
    if (!workspace) {
      throw conflict('Task space workspace is unavailable', 'workspace_unavailable');
    }
    return workspace;
  };

  const publishChatEvent = (chatId: string, payload: Record<string, unknown>): void => {
    try {
      chatPort?.publishEvent(chatId, payload);
    } catch {
      // Chat SSE notification is best-effort.
    }
  };

  const publishUiEvent = (
    type: 'task_space.updated' | 'catalog.changed' | 'chats.changed',
    payload: Record<string, unknown>
  ): void => {
    try {
      options.uiEvents?.publish(type, payload);
    } catch {
      // UI event publishing is best effort.
    }
  };

  const notifyTaskSpaceUiChanged = (space: StoredTaskSpace): void => {
    publishUiEvent('task_space.updated', { projectKey: canonicalPath(space.projectPath) });
    publishUiEvent('chats.changed', {});
  };

  const resolveProfileExecutionDefaults = (
    profileId: string | undefined
  ): {
    readonly runtimeId: string;
    readonly model: string | undefined;
    readonly effort: string | undefined;
  } => {
    const profile = profileId ? profiles.getProfile(profileId) : null;
    const meta = profileId ? roleMetadataStore.get(profileId) : null;
    const cfg = meta?.runtimeConfigId
      ? options.runtimeConfigStore?.get(meta.runtimeConfigId) ?? null
      : null;
    return {
      runtimeId: cfg?.runtimeId ?? profile?.preferredRuntimeId ?? 'claude',
      model: meta?.model?.modelId ?? cfg?.model?.modelId ?? profile?.preferredModel,
      effort: meta?.thinking?.variant ?? cfg?.thinking?.variant
    };
  };

  const resolveProfileByIdOrName = (raw: string): AgentProfile | null => {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return null;
    const direct = profiles.getProfile(trimmed);
    if (direct && !direct.id.startsWith('__chat_perm__')) return direct;
    const active = profiles.listProfiles().filter((profile) => {
      if (profile.id.startsWith('__chat_perm__')) return false;
      const metadata = roleMetadataStore.get(profile.id);
      return metadata.archived !== true && metadata.ephemeral?.archived !== true;
    });
    const lower = trimmed.toLowerCase();
    const exactName = active.find((profile) => profile.name.trim().toLowerCase() === lower);
    if (exactName) return exactName;
    const exactIdIgnoreCase = active.find((profile) => profile.id.toLowerCase() === lower);
    if (exactIdIgnoreCase) return exactIdIgnoreCase;
    const aliasKey = lower.replace(/[\s_-]+/g, '');
    const aliasMatch = (needles: readonly string[]): AgentProfile | null =>
      active.find((profile) => {
        const haystack = `${profile.id} ${profile.name}`.toLowerCase();
        return needles.some((needle) => haystack.includes(needle.toLowerCase()));
      }) ?? null;
    if (aliasKey === 'executor') return aliasMatch(['coder', '执行', '开发']);
    if (aliasKey === 'verifier') return aliasMatch(['qa', '验证', '测试']);
    if (aliasKey === 'codereviewer' || aliasKey === 'reviewer') {
      return aliasMatch(['reviewer', '审查']);
    }
    return null;
  };

  const getSpaceOrThrow = (spaceId: string): StoredTaskSpace => {
    const space = spaces[spaceId];
    if (!space) throw notFound(`Task space not found: ${spaceId}`, 'space_not_found');
    return space;
  };

  const getDemandOrThrow = (space: StoredTaskSpace, demandId: string): DemandRecord => {
    const demand = space.demands[demandId];
    if (!demand) throw notFound(`Demand not found: ${demandId}`, 'demand_not_found');
    return demand;
  };

  const getSubtopicOrThrow = (space: StoredTaskSpace, subtopicId: string): SubtopicRecord => {
    const subtopic = space.subtopics[subtopicId];
    if (!subtopic) {
      throw notFound(`Subtopic not found: ${subtopicId}`, 'subtopic_not_found');
    }
    return subtopic;
  };

  const findSpaceByManagerChat = (chatId: string): StoredTaskSpace | null => {
    for (const space of Object.values(spaces)) {
      if (space.agentPool.managerChatId === chatId) return space;
    }
    return null;
  };

  const ensureSpaceDetected = (space: StoredTaskSpace, persist = false): void => {
    const changed = refreshDetectedDocuments(space);
    if (changed && persist) saveIndex();
  };

  const syncSpaceAutonomyFromManager = (space: StoredTaskSpace): void => {
    const managerChatId = space.agentPool.managerChatId;
    if (!managerChatId) return;
    const metadata = chatMetadataStore.get(managerChatId);
    if (
      metadata?.autonomyMode &&
      (AUTONOMY_MODES as readonly string[]).includes(metadata.autonomyMode) &&
      metadata.autonomyMode !== space.autonomyMode
    ) {
      space.autonomyMode = metadata.autonomyMode as AutonomyMode;
      space.updatedAt = new Date().toISOString();
      saveIndex();
    }
  };

  const publicAgentPool = (space: StoredTaskSpace): Record<string, unknown> => {
    const managerChatId = space.agentPool.managerChatId;
    const proposals = Object.values(space.proposals)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((proposal) => ({ ...proposal }));
    const availableProfiles = profiles.listProfiles().map((profile) => {
      const metadata = roleMetadataStore.get(profile.id);
      return {
        ...profile,
        studioAuthority: metadata.studioAuthority,
        ...(metadata.ephemeral ? { ephemeral: metadata.ephemeral } : { ephemeral: null })
      };
    });
    return {
      ...space.agentPool,
      allowedProfileIds: [...space.agentPool.allowedProfileIds],
      proposedRoles: proposals.filter((proposal) => proposal.status === 'pending'),
      allProposals: proposals,
      availableProfiles,
      managerChatRunning: managerChatId ? runtimeStatus.isRunning(managerChatId) : false,
      managerChatUnread: managerChatId
        ? (chatMetadataStore.get(managerChatId)?.unreadCompletedAt ?? null)
        : null
    };
  };

  const buildManagerChatView = (space: StoredTaskSpace): Record<string, unknown> | null => {
    const chatId = space.agentPool.managerChatId;
    if (!chatId) return null;
    const metadata = chatMetadataStore.get(chatId);
    return {
      chatId,
      id: chatId,
      sessionId: chatId,
      title: metadata?.title ?? `${space.title} · 项目总管`,
      running: runtimeStatus.isRunning(chatId),
      status: runtimeStatus.isRunning(chatId) ? 'running' : 'idle',
      unreadCompletedAt: metadata?.unreadCompletedAt ?? null,
      lastReadAt: metadata?.lastReadAt ?? null,
      autonomyMode: metadata?.autonomyMode ?? space.autonomyMode,
      parentChatId: metadata?.parentChatId ?? null,
      spaceId: space.spaceId,
      roleKind: 'manager'
    };
  };

  const ensureManagerChat = async (space: StoredTaskSpace): Promise<ManagerChatResult> => {
    const existingLock = managerEnsureLocks.get(space.spaceId);
    if (existingLock) return existingLock;
    const task = (async (): Promise<ManagerChatResult> => {
      const ws = requireWorkspace();
      const managerProfileId = space.agentPool.managerProfileId || 'manager';
      const profile = profiles.getProfile(managerProfileId);
      if (!profile) {
        throw notFound(`Manager profile not found: ${managerProfileId}`, 'profile_not_found');
      }
      roleMetadataStore.setStudioAuthority(managerProfileId, true);
      allowedRoots.registerRoot(space.projectPath);
      const defaults = resolveProfileExecutionDefaults(managerProfileId);
      const runtimeId = defaults.runtimeId;
      const model = defaults.model;
      const effort = defaults.effort;
      let chatId = space.agentPool.managerChatId;
      let session: AgentSession | null = null;
      if (chatId) {
        const state = await ws.sessionStore.loadSessionState(chatId);
        if (state) {
          session = await ws.openSession({ sessionId: chatId });
          if (session.state.profileId !== managerProfileId) {
            await session.setProfile(managerProfileId);
          }
          if (
            !runtimeStatus.isRunning(chatId) &&
            (session.state.runtimeId !== runtimeId ||
              (model && session.state.model !== model) ||
              (effort && session.state.effort !== effort))
          ) {
            await session.switchRuntime(runtimeId, {
              ...(model ? { model } : {}),
              ...(effort ? { effort } : {})
            });
          }
        }
      }
      let created = false;
      if (!session || !chatId) {
        created = true;
        chatId = `sess-${randomUUID()}`;
        session = await ws.createSession({
          sessionId: chatId,
          cwd: space.projectPath,
          profileId: managerProfileId,
          runtimeId,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {})
        });
        space.agentPool.managerChatId = chatId;
        space.agentPool.updatedAt = new Date().toISOString();
      }
      if (space.agentPool.managerChatId !== chatId) {
        space.agentPool.managerChatId = chatId;
        space.agentPool.updatedAt = new Date().toISOString();
      }
      const now = new Date().toISOString();
      const existingMetadata = chatMetadataStore.get(chatId);
      const title =
        existingMetadata && existingMetadata.title.trim().length > 0
          ? existingMetadata.title
          : `${space.title} · 项目总管`;
      chatMetadataStore.upsert(chatId, {
        title,
        unbound: false,
        workspaceCwd: space.projectPath,
        parentChatId: null,
        spaceId: space.spaceId,
        demandId: null,
        subtopicId: null,
        subtopic: null,
        branch: null,
        worktreePath: null,
        repoRoot: space.projectPath,
        isWorktree: false,
        roleKind: 'manager',
        autonomyMode: space.autonomyMode,
        updatedAt: now
      });
      await chatPort?.ensureAttached?.(chatId);
      space.updatedAt = now;
      saveIndex();
      const run = await ensureRun(space);
      await ensureManagerSeat(space, run, chatId, session.state);
      let summary: Record<string, unknown> | null = null;
      if (chatPort) {
        try {
          summary = await chatPort.getSummary(chatId);
        } catch {
          summary = buildManagerChatView(space);
        }
      } else {
        summary = buildManagerChatView(space);
      }
      return { chatId, session, created, summary };
    })();
    managerEnsureLocks.set(space.spaceId, task);
    try {
      return await task;
    } finally {
      managerEnsureLocks.delete(space.spaceId);
    }
  };

  const completeManagerSend = async (
    space: StoredTaskSpace,
    chatId: string,
    session: AgentSession,
    promptText: string
  ): Promise<void> => {
    const trackedTurn =
      typeof chatPort?.runTrackedTurn === 'function'
        ? chatPort.runTrackedTurn.bind(chatPort)
        : null;
    if (!trackedTurn) {
      publishChatEvent(chatId, {
        kind: 'chat_status',
        sessionId: chatId,
        running: true,
        status: 'running',
        timestamp: new Date().toISOString()
      });
    }
    try {
      if (trackedTurn) {
        const result = await trackedTurn(chatId, promptText);
        const completedAt = new Date().toISOString();
        chatMetadataStore.upsert(chatId, {
          updatedAt: completedAt,
          ...(result.outcome === 'completed' ? { unreadCompletedAt: completedAt } : {})
        });
      } else {
        const result = await session.send(promptText);
        const completedAt = new Date().toISOString();
        chatMetadataStore.upsert(chatId, {
          updatedAt: completedAt,
          unreadCompletedAt: completedAt
        });
        publishChatEvent(chatId, {
          kind: 'turn_settled',
          sessionId: chatId,
          result,
          timestamp: completedAt
        });
      }
    } catch (err) {
      const completedAt = new Date().toISOString();
      chatMetadataStore.upsert(chatId, { updatedAt: completedAt });
      if (!trackedTurn) {
        publishChatEvent(chatId, {
          kind: 'turn_failed',
          sessionId: chatId,
          error: err instanceof Error ? err.message : String(err),
          timestamp: completedAt
        });
      }
    } finally {
      if (!trackedTurn) {
        runtimeStatus.markRunning(chatId, false);
        publishChatEvent(chatId, {
          kind: 'chat_status',
          sessionId: chatId,
          running: false,
          status: 'idle',
          timestamp: new Date().toISOString()
        });
      }
      space.updatedAt = new Date().toISOString();
    }
  };

  const sendManagerPrompt = async (
    space: StoredTaskSpace,
    text: string,
    managerMode: { readonly queueIfBusy?: boolean } = {}
  ): Promise<{ readonly chatId: string; readonly mode: 'started' | 'queued' } | null> => {
    const manager = await ensureManagerChat(space);
    const { chatId, session } = manager;
    if (runtimeStatus.isRunning(chatId)) {
      if (managerMode.queueIfBusy) {
        await session.enqueue({ text });
        return { chatId, mode: 'queued' };
      }
      return null;
    }
    if (typeof chatPort?.runTrackedTurn !== 'function') {
      runtimeStatus.markRunning(chatId, true);
    }
    chatMetadataStore.upsert(chatId, { updatedAt: new Date().toISOString() });
    void completeManagerSend(space, chatId, session, text);
    return { chatId, mode: 'started' };
  };

  const buildWakeupText = (chatId: string, receipts: readonly WakeupReceipt[]): string => {
    const readableSummary = receipts
      .map((receipt) => {
        const commitPart = receipt.commit ? ` · commit ${receipt.commit.slice(0, 12)}` : '';
        const diffPart = receipt.diff
          ? ` · diff +${receipt.diff.additions} -${receipt.diff.deletions} (${receipt.diff.files} files)`
          : '';
        const questionPart = receipt.question ? ` · 提问：${receipt.question}` : '';
        return `- [${receipt.status}] ${receipt.role} · ${receipt.subtaskId ?? receipt.subtopicId ?? receipt.demandId ?? '任务'} · ${receipt.branch ?? '无分支'} · ${receipt.summary}${questionPart}${commitPart}${diffPart}`;
      })
      .join('\n');
    const payload = {
      kind: 'sidera_dispatch_wakeup',
      managerChatId: chatId,
      spaceId: receipts[0]?.spaceId ?? null,
      generatedAt: new Date().toISOString(),
      count: receipts.length,
      readableSummary,
      receipts: receipts.map((receipt) => ({
        ...receipt,
        subtaskId: receipt.subtaskId ?? receipt.subtopicId,
        subtopicId: receipt.subtopicId,
        role: receipt.role,
        profileId: receipt.profileId,
        branch: receipt.branch,
        status: receipt.status,
        summary: receipt.summary,
        ...(receipt.question !== undefined ? { question: receipt.question } : {}),
        ...(receipt.options !== undefined ? { options: receipt.options } : {}),
        commit: receipt.commit ?? null,
        diff: receipt.diff ?? null,
        occurredAt: receipt.occurredAt
      }))
    };
    return `<sidera_dispatch_wakeup>\n${JSON.stringify(payload, null, 2)}\n</sidera_dispatch_wakeup>`;
  };

  type TypingHoldState = {
    active: boolean;
    reason: string | null;
    expiresAt: string | null;
  };

  const readTypingHold = (
    map: Map<string, TypingHoldState>,
    key: string
  ): TypingHoldState => {
    const state = map.get(key);
    if (!state) return { active: false, reason: null, expiresAt: null };
    if (state.active && state.expiresAt && Date.parse(state.expiresAt) <= Date.now()) {
      const expired = { active: false, reason: null, expiresAt: null };
      map.set(key, expired);
      return expired;
    }
    return state;
  };

  const getTypingHoldForSpace = (spaceId: string): TypingHoldState =>
    readTypingHold(typingHolds, spaceId);

  const getPresenceForChat = (
    chatId: string,
    space: StoredTaskSpace | null
  ): { readonly active: boolean; readonly reason: string | null; readonly expiresAt: string | null } => {
    const hold = space
      ? getTypingHoldForSpace(space.spaceId)
      : readTypingHold(unboundTypingHolds, chatId);
    if (!hold.active) return { active: false, reason: null, expiresAt: null };
    return { active: true, reason: hold.reason, expiresAt: hold.expiresAt };
  };

  const formatSeatWakePromptForSpace = (spaceId: string): SeatWakePromptFormatter => {
    return (ctx) => {
      if (ctx.seat.seatId !== MANAGER_SEAT_ID) return ctx.defaultPrompt;
      const receiptMessages = ctx.inboxMessages.filter(
        (message) =>
          message.status === 'active' && message.subject.startsWith(RECEIPT_SUBJECT_PREFIX)
      );
      const receipts: WakeupReceipt[] = [];
      const receiptMessageIds: string[] = [];
      for (const message of receiptMessages) {
        try {
          const parsed = JSON.parse(message.body) as WakeupReceipt;
          if (parsed && typeof parsed === 'object') {
            receipts.push(parsed);
            receiptMessageIds.push(message.messageId);
          }
        } catch {
          // Ignore malformed receipt payloads.
        }
      }
      if (receipts.length === 0) return ctx.defaultPrompt;
      const inFlight = getInFlightMailIds(spaceId);
      for (const id of receiptMessageIds) inFlight.add(id);
      const managerChatId =
        ctx.seat.boundSessionId ?? spaces[spaceId]?.agentPool.managerChatId ?? '';
      if (managerChatId) {
        const remaining = ctx.inboxMessages.filter(
          (message) =>
            message.status === 'active' &&
            message.subject.startsWith(RECEIPT_SUBJECT_PREFIX) &&
            !inFlight.has(message.messageId)
        ).length;
        publishChatEvent(managerChatId, {
          kind: 'inbox_updated',
          sessionId: managerChatId,
          count: remaining,
          timestamp: new Date().toISOString()
        });
      }
      return {
        ...ctx.defaultPrompt,
        prompt: buildWakeupText(managerChatId, receipts),
        autoFiledMessageIds: receiptMessageIds,
        wakeCutoffTimestamp: Date.now() + 1
      };
    };
  };

  const listManagerReceipts = async (
    spaceId: string,
    run: OrchestrationRun
  ): Promise<{
    readonly receipts: WakeupReceipt[];
    readonly mailIds: string[];
  }> => {
    const mails = await run.bus.listInbox(MANAGER_SEAT_ID);
    const inFlight = getInFlightMailIds(spaceId);
    const receipts: WakeupReceipt[] = [];
    const mailIds: string[] = [];
    for (const message of mails) {
      if (message.status !== 'active') continue;
      if (!message.subject.startsWith(RECEIPT_SUBJECT_PREFIX)) continue;
      if (inFlight.has(message.messageId)) continue;
      try {
        const parsed = JSON.parse(message.body) as WakeupReceipt;
        if (parsed && typeof parsed === 'object') {
          receipts.push(parsed);
          mailIds.push(message.messageId);
        }
      } catch {
        // Ignore malformed receipt payloads.
      }
    }
    return { receipts, mailIds };
  };

  const broadcastManagerInboxUpdated = async (
    space: StoredTaskSpace,
    run: OrchestrationRun
  ): Promise<void> => {
    const managerChatId = space.agentPool.managerChatId;
    if (!managerChatId) return;
    try {
      const mails = await run.bus.listInbox(MANAGER_SEAT_ID);
      const inFlight = getInFlightMailIds(space.spaceId);
      const count = mails.filter(
        (message) =>
          message.status === 'active' &&
          message.subject.startsWith(RECEIPT_SUBJECT_PREFIX) &&
          !inFlight.has(message.messageId)
      ).length;
      publishChatEvent(managerChatId, {
        kind: 'inbox_updated',
        sessionId: managerChatId,
        count,
        timestamp: new Date().toISOString()
      });
    } catch {
      // Inbox notifications are best effort.
    }
  };

  const triggerManagerReceiptFlush = async (
    space: StoredTaskSpace,
    run: OrchestrationRun,
    mailIds: readonly string[]
  ): Promise<void> => {
    const inFlight = getInFlightMailIds(space.spaceId);
    for (const id of mailIds) inFlight.add(id);
    if (mailIds.length === 0) {
      await run.seats.setHold(MANAGER_SEAT_ID, false).catch(() => {});
      return;
    }
    void run
      .flushSeatWake(MANAGER_SEAT_ID, { releaseHold: true })
      .then((res) => {
        if (res !== null) return;
        void (async () => {
          try {
            if ((l3ManagerTurnDepth.get(space.spaceId) ?? 0) === 0) {
              const activeMails = await run.bus.listInbox(MANAGER_SEAT_ID);
              const activeIds = new Set(
                activeMails
                  .filter((message) => message.status === 'active')
                  .map((message) => message.messageId)
              );
              for (const id of mailIds) {
                if (activeIds.has(id)) inFlight.delete(id);
              }
            }
            await broadcastManagerInboxUpdated(space, run);
          } catch {
            // Rollback is best effort.
          }
        })();
      })
      .catch(() => {
        for (const id of mailIds) inFlight.delete(id);
        void broadcastManagerInboxUpdated(space, run).catch(() => {});
      });
  };

  const getManagerInboxSnapshot = async (chatId: string): Promise<Record<string, unknown>> => {
    const space = findSpaceByManagerChat(chatId);
    const managerRunning = runtimeStatus.isRunning(chatId);
    if (!space) {
      const presence = getPresenceForChat(chatId, null);
      return {
        chatId,
        receipts: [],
        items: [],
        count: 0,
        pendingCount: 0,
        pendingCoalesceCount: 0,
        held: Boolean(presence.active || managerRunning),
        presence,
        presenceActive: presence.active,
        managerRunning
      };
    }
    const run = await ensureRun(space);
    const seat = await run.seats.getSeat(MANAGER_SEAT_ID);
    const raw = await listManagerReceipts(space.spaceId, run);
    const wakes = await run.gates.listWakeItems(MANAGER_SEAT_ID);
    const typing = getTypingHoldForSpace(space.spaceId);
    if (!seat?.onHold && typing.active) {
      typingHolds.set(space.spaceId, { active: false, reason: null, expiresAt: null });
    }
    const effectiveTyping = getTypingHoldForSpace(space.spaceId);
    const held = Boolean(effectiveTyping.active || managerRunning);
    const inbox = held ? raw.receipts : [];
    const pendingCoalesceCount = held ? 0 : raw.receipts.length;
    const presence = getPresenceForChat(chatId, space);
    return {
      chatId,
      receipts: inbox,
      items: inbox,
      count: inbox.length,
      pendingCount: inbox.length,
      pendingCoalesceCount,
      wakePendingCount: wakes.length,
      held,
      presence,
      presenceActive: presence.active,
      managerRunning
    };
  };

  const setManagerPresenceInternal = async (
    chatId: string,
    active: boolean,
    reason: string | null
  ): Promise<{
    readonly presence: {
      readonly active: boolean;
      readonly reason: string | null;
      readonly expiresAt: string | null;
    };
    readonly inboxCount: number;
    readonly flushResult: Record<string, unknown> | null;
  }> => {
    const space = findSpaceByManagerChat(chatId);
    if (active) {
      const ttlMs = Math.max(1, presenceTtlMs ?? 15_000);
      const expiresAt = new Date(Date.now() + ttlMs).toISOString();
      if (!space) {
        unboundTypingHolds.set(chatId, { active: true, reason, expiresAt });
        return {
          presence: { active: true, reason, expiresAt },
          inboxCount: 0,
          flushResult: null
        };
      }
      const run = await ensureRun(space);
      await ensureManagerSeatIfPossible(space, run);
      let updatedSeat: SeatDefinition | null = null;
      try {
        updatedSeat = await run.seats.setHold(MANAGER_SEAT_ID, true, {
          reason: reason ?? 'typing',
          ttlMs
        });
      } catch {
        updatedSeat = null;
      }
      typingHolds.set(space.spaceId, {
        active: true,
        reason,
        expiresAt: updatedSeat?.holdExpiresAt ?? expiresAt
      });
      const snapshot = await getManagerInboxSnapshot(chatId);
      return {
        presence: getPresenceForChat(chatId, space),
        inboxCount: typeof snapshot.count === 'number' ? snapshot.count : 0,
        flushResult: null
      };
    }
    if (!space) {
      unboundTypingHolds.delete(chatId);
      const managerRunning = runtimeStatus.isRunning(chatId);
      return {
        presence: { active: false, reason: null, expiresAt: null },
        inboxCount: 0,
        flushResult: {
          chatId,
          delivered: false,
          held: managerRunning,
          count: 0,
          reason: 'presence_released',
          receipts: []
        }
      };
    }
    const run = await ensureRun(space);
    await ensureManagerSeatIfPossible(space, run);
    typingHolds.set(space.spaceId, { active: false, reason: null, expiresAt: null });
    unboundTypingHolds.delete(chatId);
    const presence = getPresenceForChat(chatId, space);
    const raw = await listManagerReceipts(space.spaceId, run);
    if (runtimeStatus.isRunning(chatId)) {
      await run.seats
        .setHold(MANAGER_SEAT_ID, true, { reason: 'chat_running' })
        .catch(() => {});
      return {
        presence,
        inboxCount: raw.receipts.length,
        flushResult: {
          chatId,
          delivered: false,
          held: true,
          count: raw.receipts.length,
          reason: 'presence_released',
          receipts: raw.receipts
        }
      };
    }
    if (raw.receipts.length > 0) {
      await triggerManagerReceiptFlush(space, run, raw.mailIds);
      return {
        presence,
        inboxCount: 0,
        flushResult: {
          chatId,
          delivered: true,
          held: false,
          count: raw.receipts.length,
          reason: 'presence_released',
          receipts: raw.receipts
        }
      };
    }
    await triggerManagerReceiptFlush(space, run, []);
    return {
      presence,
      inboxCount: 0,
      flushResult: {
        chatId,
        delivered: false,
        held: false,
        count: 0,
        reason: 'presence_released',
        receipts: []
      }
    };
  };

  const flushManagerInboxInternal = async (
    chatId: string
  ): Promise<{
    readonly chatId: string;
    readonly delivered: boolean;
    readonly held: boolean;
    readonly count: number;
    readonly reason: string;
    readonly receipts: readonly WakeupReceipt[];
    readonly message?: string;
  }> => {
    const space = findSpaceByManagerChat(chatId);
    if (!space) {
      unboundTypingHolds.delete(chatId);
      const held = runtimeStatus.isRunning(chatId);
      return { chatId, delivered: false, held, count: 0, reason: 'manual', receipts: [] };
    }
    const run = await ensureRun(space);
    await ensureManagerSeatIfPossible(space, run);
    const raw = await listManagerReceipts(space.spaceId, run);
    if (runtimeStatus.isRunning(chatId)) {
      return {
        chatId,
        delivered: false,
        held: true,
        count: raw.receipts.length,
        reason: 'manual',
        receipts: raw.receipts
      };
    }
    typingHolds.set(space.spaceId, { active: false, reason: null, expiresAt: null });
    unboundTypingHolds.delete(chatId);
    if (raw.receipts.length > 0) {
      await triggerManagerReceiptFlush(space, run, raw.mailIds);
      return {
        chatId,
        delivered: true,
        held: false,
        count: raw.receipts.length,
        reason: 'manual',
        receipts: raw.receipts,
        message: buildWakeupText(chatId, raw.receipts)
      };
    }
    await triggerManagerReceiptFlush(space, run, []);
    return { chatId, delivered: false, held: false, count: 0, reason: 'manual', receipts: [] };
  };

  const ensureManagerSeat = async (
    space: StoredTaskSpace,
    run: OrchestrationRun,
    chatId: string,
    state: {
      readonly runtimeId: string;
      readonly model?: string | null;
      readonly effort?: string | null;
    }
  ): Promise<SeatDefinition> => {
    const managerProfileId = space.agentPool.managerProfileId || 'manager';
    const profile = profiles.getProfile(managerProfileId);
    const name = profile?.name || '项目总管';
    const authority: AuthorityPolicy = {
      canDelegate: true,
      canCreateTasks: true,
      canClaimTasks: true,
      canReviewTasks: true,
      canOpenGates: true,
      canResolveGates: true,
      canSendMail: true,
      canPostChannels: true,
      canWriteBlackboard: true
    };
    const existing = await run.seats.getSeat(MANAGER_SEAT_ID);
    let seat: SeatDefinition;
    if (existing) {
      seat = await run.seats.updateSeat(MANAGER_SEAT_ID, {
        name,
        ...(profile ? { roleTitle: profile.name } : {}),
        runtimeId: state.runtimeId,
        profileId: managerProfileId,
        boundSessionId: chatId,
        model: state.model ?? null,
        effort: state.effort ?? null,
        wakeDeliveryMode: 'enqueue_if_busy',
        wakeQuietWindowMs: wakeupQuietWindowMs,
        maxConcurrent: 1,
        authority
      });
    } else {
      seat = await run.seats.registerSeat({
        seatId: MANAGER_SEAT_ID,
        name,
        roleTitle: profile?.name ?? 'manager',
        runtimeId: state.runtimeId,
        profileId: managerProfileId,
        boundSessionId: chatId,
        ...(state.model ? { model: state.model } : {}),
        ...(state.effort ? { effort: state.effort } : {}),
        wakeDeliveryMode: 'enqueue_if_busy',
        wakeQuietWindowMs: wakeupQuietWindowMs,
        maxConcurrent: 1,
        authority
      });
    }
    if (runtimeStatus.isRunning(chatId) && (l3ManagerTurnDepth.get(space.spaceId) ?? 0) === 0) {
      await run.seats.setHold(MANAGER_SEAT_ID, true, { reason: 'chat_running' });
    }
    return seat;
  };

  const ensureManagerSeatIfPossible = async (
    space: StoredTaskSpace,
    run: OrchestrationRun
  ): Promise<void> => {
    const managerChatId = space.agentPool.managerChatId;
    if (!managerChatId) return;
    const existing = await run.seats.getSeat(MANAGER_SEAT_ID);
    if (existing && existing.boundSessionId === managerChatId) return;
    try {
      const ws = requireWorkspace();
      const state = await ws.sessionStore.loadSessionState(managerChatId);
      if (!state) return;
      await ensureManagerSeat(space, run, managerChatId, state);
    } catch {
      // Manager seat registration is best effort when the session is unavailable.
    }
  };

  const registerOrUpdatePeerSeat = async (
    space: StoredTaskSpace,
    run: OrchestrationRun,
    subtopicId: string,
    profileId: string,
    peer: PeerSessionRecord,
    sessionState: {
      readonly runtimeId: string;
      readonly model?: string | null;
      readonly effort?: string | null;
    }
  ): Promise<SeatDefinition> => {
    const seatId = peerSeatIdFor(subtopicId, profileId);
    const profile = profiles.getProfile(profileId);
    const name = profile?.name ?? profileId;
    const permissions = peer.readOnly
      ? narrowPermissions(profile?.permissions, { mode: 'read-only' })
      : profile?.permissions;
    const existing = await run.seats.getSeat(seatId);
    if (existing) {
      return run.seats.updateSeat(seatId, {
        name,
        ...(profile ? { roleTitle: profile.name } : {}),
        runtimeId: sessionState.runtimeId,
        profileId,
        boundSessionId: peer.chatId,
        model: sessionState.model ?? null,
        effort: sessionState.effort ?? null,
        ...(permissions !== undefined ? { permissions } : {}),
        onHold: false,
        wakeQuietWindowMs: 0,
        maxConcurrent: 1
      });
    }
    return run.seats.registerSeat({
      seatId,
      name,
      ...(profile ? { roleTitle: profile.name } : {}),
      runtimeId: sessionState.runtimeId,
      profileId,
      boundSessionId: peer.chatId,
      ...(sessionState.model ? { model: sessionState.model } : {}),
      ...(sessionState.effort ? { effort: sessionState.effort } : {}),
      ...(permissions !== undefined ? { permissions } : {}),
      maxConcurrent: 1,
      onHold: false,
      wakeQuietWindowMs: 0
    });
  };

  const ensurePeerSeatForReceipt = async (
    run: OrchestrationRun,
    subtopic: SubtopicRecord | null,
    peer: PeerSessionRecord
  ): Promise<void> => {
    const seatId = peerSeatIdFor(subtopic?.subtopicId ?? 'space', peer.profileId);
    const existing = await run.seats.getSeat(seatId);
    if (existing) return;
    try {
      const profile = profiles.getProfile(peer.profileId);
      const permissions = peer.readOnly
        ? narrowPermissions(profile?.permissions, { mode: 'read-only' })
        : profile?.permissions;
      await run.seats.registerSeat({
        seatId,
        name: profile?.name ?? peer.profileId,
        ...(profile ? { roleTitle: profile.name } : {}),
        runtimeId: peer.runtimeId || 'claude',
        profileId: peer.profileId,
        boundSessionId: peer.chatId,
        ...(permissions !== undefined ? { permissions } : {}),
        maxConcurrent: 1,
        onHold: false,
        wakeQuietWindowMs: 0
      });
    } catch {
      // Sender seat registration is best effort; mail delivery is authoritative.
    }
  };

  const ensureSubtopicAnchorLease = async (
    space: StoredTaskSpace,
    run: OrchestrationRun,
    subtopic: SubtopicRecord
  ): Promise<WorkspaceLease> => {
    if (subtopic.worktreeLeaseId) {
      const existing = await run.worktrees.getWorkspaceLease(subtopic.worktreeLeaseId);
      if (existing) return existing;
    }
    try {
      const lease = await run.worktrees.acquireWorkspace({
        baseDir: space.projectPath,
        ownerId: subtopic.subtopicId,
        isolation: 'worktree',
        access: 'read-only',
        branchName: subtopic.branch,
        baseBranch: subtopic.baseBranch || space.conventions.baseBranch,
        reuseExistingBranch: true,
        worktreeSlug: `${slugSafePart(space.spaceId)}/${subtopic.subtopicId}`
      });
      subtopic.worktreeLeaseId = lease.leaseId;
      subtopic.worktreePath = lease.cwd;
      if (!subtopic.baseCommit && lease.baseCommit) subtopic.baseCommit = lease.baseCommit;
      saveIndex();
      return lease;
    } catch (err) {
      if (err instanceof OrchestrationValidationError) throw badRequest(err.message);
      if (err instanceof OrchestrationWorktreeError || err instanceof OrchestrationConflictError) {
        throw conflict(err.message, 'worktree_error');
      }
      throw err;
    }
  };

  const syncOpenL3DemandGate = async (
    space: StoredTaskSpace,
    demandId: string,
    gateType: string,
    input: {
      readonly question: string;
      readonly options?: readonly string[];
      readonly requestedBySeatId?: string;
      readonly askId?: string;
    }
  ): Promise<DecisionGate | null> => {
    try {
      const run = await ensureRun(space);
      const gates = await run.gates.listGates();
      const existing = gates.find(
        (gate) =>
          gate.status === 'pending' &&
          gate.metadata?.demandId === demandId &&
          gate.metadata?.gateType === gateType &&
          (input.askId === undefined || gate.metadata?.askId === input.askId)
      );
      if (existing) return existing;
      const kind: GateKind =
        gateType === 'awaiting_merge'
          ? 'review'
          : gateType === 'awaiting_plan'
            ? 'approval'
            : 'clarification';
      return await run.gates.openGate({
        kind,
        question: input.question,
        ...(input.options !== undefined ? { options: [...input.options] } : {}),
        metadata: {
          demandId,
          gateType,
          ...(input.requestedBySeatId !== undefined
            ? { requestedBySeatId: input.requestedBySeatId }
            : {}),
          ...(input.askId !== undefined ? { askId: input.askId } : {})
        }
      });
    } catch {
      return null;
    }
  };

  const syncResolveL3DemandGates = async (
    space: StoredTaskSpace,
    demandId: string,
    gateTypes: readonly string[],
    resolution: string,
    options?: { readonly askId?: string }
  ): Promise<void> => {
    try {
      const run = await ensureRun(space);
      const gates = await run.gates.listGates();
      for (const gate of gates) {
        if (gate.status !== 'pending') continue;
        if (gate.metadata?.demandId !== demandId) continue;
        const gateType = typeof gate.metadata?.gateType === 'string' ? gate.metadata.gateType : '';
        if (!gateTypes.includes(gateType)) continue;
        if (options?.askId !== undefined && gate.metadata?.askId !== options.askId) continue;
        await run.gates.resolveGate({
          gateId: gate.gateId,
          resolution,
          resolvedBy: 'human'
        });
      }
    } catch {
      // Gate mirroring is best effort.
    }
  };

  const handleRunEvent = (
    space: StoredTaskSpace,
    run: OrchestrationRun,
    event: OrchestrationEvent
  ): void => {
    const payload = event.payload ?? {};
    const seatId = typeof payload.seatId === 'string' ? payload.seatId : null;
    const spaceId = space.spaceId;
    const managerChatId = space.agentPool.managerChatId;
    const decrementManagerDepth = (): void => {
      const next = (l3ManagerTurnDepth.get(spaceId) ?? 1) - 1;
      if (next <= 0) l3ManagerTurnDepth.delete(spaceId);
      else l3ManagerTurnDepth.set(spaceId, next);
    };
    if (event.kind === 'seat_turn_started' && seatId === MANAGER_SEAT_ID) {
      l3ManagerTurnDepth.set(spaceId, (l3ManagerTurnDepth.get(spaceId) ?? 0) + 1);
      return;
    }
    if (
      (event.kind === 'seat_turn_completed' || event.kind === 'seat_turn_queued') &&
      seatId === MANAGER_SEAT_ID
    ) {
      decrementManagerDepth();
      const now = new Date().toISOString();
      if (managerChatId) {
        chatMetadataStore.upsert(managerChatId, {
          updatedAt: now,
          unreadCompletedAt: now
        });
      }
      void (async () => {
        try {
          const activeMails = await run.bus.listInbox(MANAGER_SEAT_ID);
          const activeIds = new Set(
            activeMails
              .filter(
                (message) =>
                  message.status === 'active' &&
                  message.subject.startsWith(RECEIPT_SUBJECT_PREFIX)
              )
              .map((message) => message.messageId)
          );
          const inFlight = getInFlightMailIds(spaceId);
          for (const id of [...inFlight]) {
            if (!activeIds.has(id)) inFlight.delete(id);
          }
          await broadcastManagerInboxUpdated(space, run);
          const typing = getTypingHoldForSpace(spaceId);
          if (
            managerChatId &&
            !typing.active &&
            (l3ManagerTurnDepth.get(spaceId) ?? 0) === 0 &&
            !runtimeStatus.isRunning(managerChatId)
          ) {
            await run.seats.setHold(MANAGER_SEAT_ID, false).catch(() => {});
          }
        } catch {
          // Post-turn inbox/hold sync is best effort.
        }
      })();
      return;
    }
    if (event.kind === 'seat_turn_failed' && seatId === MANAGER_SEAT_ID) {
      decrementManagerDepth();
      void (async () => {
        try {
          const activeMails = await run.bus.listInbox(MANAGER_SEAT_ID);
          const inFlight = getInFlightMailIds(spaceId);
          for (const message of activeMails) {
            if (
              message.status === 'active' &&
              message.subject.startsWith(RECEIPT_SUBJECT_PREFIX)
            ) {
              inFlight.delete(message.messageId);
            }
          }
          await broadcastManagerInboxUpdated(space, run);
        } catch {
          // Failure cleanup is best effort.
        }
      })();
      return;
    }
    if (event.kind === 'seat_hold_expired' && seatId === MANAGER_SEAT_ID) {
      typingHolds.set(spaceId, { active: false, reason: null, expiresAt: null });
      if (
        managerChatId &&
        runtimeStatus.isRunning(managerChatId) &&
        (l3ManagerTurnDepth.get(spaceId) ?? 0) === 0
      ) {
        void run.seats
          .setHold(MANAGER_SEAT_ID, true, { reason: 'chat_running' })
          .catch(() => {});
      }
      return;
    }
    if (event.kind === 'mail_sent') {
      const message = payload.message as MailMessage | undefined;
      if (
        message?.toSeatId === MANAGER_SEAT_ID &&
        typeof message.subject === 'string' &&
        message.subject.startsWith(RECEIPT_SUBJECT_PREFIX)
      ) {
        void broadcastManagerInboxUpdated(space, run);
      }
      return;
    }
    if (event.kind === 'inbox_settled') {
      if (payload.seatId === MANAGER_SEAT_ID) {
        void broadcastManagerInboxUpdated(space, run);
      }
    }
  };

  const subscribeRunEvents = (space: StoredTaskSpace, run: OrchestrationRun): void => {
    if (runEventUnsubscribers.has(space.spaceId)) return;
    const unsubscribe = run.events((event) => {
      try {
        handleRunEvent(space, run, event);
      } catch {
        // Event observers must not break orchestration execution.
      }
    });
    runEventUnsubscribers.set(space.spaceId, unsubscribe);
  };

  const unsubscribeRuntimeStatus = runtimeStatus.subscribe((chatId, running) => {
    if (disposed) return;
    const space = findSpaceByManagerChat(chatId);
    if (!space) return;
    const depth = l3ManagerTurnDepth.get(space.spaceId) ?? 0;
    if (running) {
      if (depth !== 0) return;
      const typing = getTypingHoldForSpace(space.spaceId);
      void (async () => {
        try {
          const run = await ensureRun(space);
          await ensureManagerSeatIfPossible(space, run);
          await run.seats.setHold(MANAGER_SEAT_ID, true, {
            reason: typing.active ? typing.reason : 'chat_running'
          });
        } catch {
          // External chat hold is best effort.
        }
      })();
      return;
    }
    if (depth !== 0) return;
    const typing = getTypingHoldForSpace(space.spaceId);
    if (typing.active) return;
    void (async () => {
      try {
        await flushManagerInboxInternal(chatId);
      } catch {
        // Chat idle auto-flush is best effort.
      }
    })();
  });

  const trackStream = (spaceId: string, stream: SseStream): (() => void) => {
    let set = spaceStreams.get(spaceId);
    if (!set) {
      set = new Set<SseStream>();
      spaceStreams.set(spaceId, set);
    }
    const currentSet = set;
    currentSet.add(stream);
    return () => {
      currentSet.delete(stream);
      if (currentSet.size === 0) spaceStreams.delete(spaceId);
    };
  };

  const closeSpaceStreams = (spaceId: string): void => {
    const set = spaceStreams.get(spaceId);
    if (!set) return;
    for (const stream of [...set]) stream.close();
    spaceStreams.delete(spaceId);
  };

  const ensureRun = async (space: StoredTaskSpace): Promise<OrchestrationRun> => {
    if (disposed) throw conflict('Task space module is disposed', 'disposed');
    const existing = runs.get(space.spaceId);
    if (existing) {
      subscribeRunEvents(space, existing);
      return existing;
    }
    const run = await hub.openRun(space.runId, {
      defaultCwd: space.projectPath,
      autoStart: false,
      recover: false,
      defaultWakeQuietWindowMs: wakeupQuietWindowMs,
      formatSeatWakePrompt: formatSeatWakePromptForSpace(space.spaceId)
    });
    for (const dispatch of await run.tasks.listDispatches()) {
      if (dispatch.status === 'active') {
        await run.tasks.fenceDispatch(dispatch.dispatchId, 'restart_recovery').catch(() => {});
      }
    }
    const anchorIds = new Set(
      Object.values(space.subtopics)
        .map((subtopic) => subtopic.worktreeLeaseId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
    );
    for (const lease of await run.worktrees.listWorkspaceLeases()) {
      if (lease.status !== 'active' || anchorIds.has(lease.leaseId)) continue;
      await run.worktrees
        .releaseWorkspace(lease.leaseId, { removeWorktree: false })
        .catch(() => {});
    }
    for (const subtopic of Object.values(space.subtopics)) {
      if (
        subtopic.worktreeRemoved ||
        subtopic.status === 'merged' ||
        subtopic.status === 'archived'
      ) {
        continue;
      }
      const leaseId = subtopic.worktreeLeaseId;
      if (!leaseId) continue;
      const lease = await run.worktrees.getWorkspaceLease(leaseId).catch(() => null);
      if (!lease || lease.status === 'active') continue;
      await run.worktrees.reattachWorkspace(leaseId).catch(() => {});
    }
    runs.set(space.spaceId, run);
    subscribeRunEvents(space, run);
    await run.start({ defaultCwd: space.projectPath });
    return run;
  };

  const registerSeatFromInput = async (
    run: OrchestrationRun,
    input: SeatCreateInput
  ): Promise<SeatDefinition> => {
    const profileId =
      typeof input.profileId === 'string' && input.profileId.trim().length > 0
        ? input.profileId.trim()
        : undefined;
    const profile = profileId ? profiles.getProfile(profileId) : null;
    if (profileId && !profile) {
      throw badRequest(`Unknown profile: ${profileId}`, 'profile_not_found');
    }
    const seatId = input.seatId?.trim() || profileId || `seat-${randomUUID()}`;
    const defaults = resolveProfileExecutionDefaults(profileId);
    const runtimeId = input.runtimeId?.trim() || defaults.runtimeId;
    let model = input.model?.trim() || defaults.model;
    if (!model && runtimeId === 'antigravity') model = 'gemini-4-neon';
    const effort = input.effort?.trim() || defaults.effort;
    let permissions: PermissionPolicy | undefined = input.permissions ?? profile?.permissions;
    if (profileId === 'reviewer' || profile?.permissions?.mode === 'read-only') {
      permissions = { ...(permissions ?? {}), mode: 'read-only' };
    }
    const roleTitle = input.roleTitle?.trim() || profile?.name;
    const name = input.name?.trim() || profile?.name || seatId;
    const authority: AuthorityPolicy | undefined =
      input.authority ?? (profileId === 'reviewer' ? { canReviewTasks: true } : undefined);
    return run.seats.registerSeat({
      seatId,
      name,
      ...(roleTitle !== undefined ? { roleTitle } : {}),
      runtimeId,
      ...(profileId !== undefined ? { profileId } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(input.maxConcurrent !== undefined ? { maxConcurrent: input.maxConcurrent } : {}),
      ...(input.onHold !== undefined ? { onHold: input.onHold } : {}),
      ...(permissions !== undefined ? { permissions } : {}),
      ...(authority !== undefined ? { authority } : {})
    });
  };

  const buildSnapshot = async (space: StoredTaskSpace, run: OrchestrationRun) => {
    syncSpaceAutonomyFromManager(space);
    ensureSpaceDetected(space, true);
    const runState = await run.getState();
    const [rawSeats, rawTasks, convergence, dispatches, worktreeLeases, gates, blackboard] =
      await Promise.all([
        run.seats.listSeats(),
        run.tasks.listTasks(),
        run.tasks.evaluateConvergence(),
        run.tasks.listDispatches(),
        run.worktrees.listWorkspaceLeases(),
        run.gates.listGates(),
        run.tasks.listBlackboard()
      ]);
    const seats = rawSeats.map((seat) => {
      const profile = seat.profileId ? profiles.getProfile(seat.profileId) : null;
      return {
        ...seat,
        ...(profile?.avatar !== undefined ? { avatar: profile.avatar } : {}),
        ...(profile
          ? {
              profile: {
                id: profile.id,
                name: profile.name,
                avatar: profile.avatar ?? null,
                permissions: profile.permissions ?? null
              }
            }
          : {})
      };
    });
    const tasks = rawTasks.map((task) => {
      const latestDispatch = task.latestDispatchId
        ? (runState.dispatches[task.latestDispatchId] ?? null)
        : null;
      const lease = latestDispatch?.worktreeLeaseId
        ? (runState.workspaceLeases[latestDispatch.worktreeLeaseId] ?? null)
        : null;
      return {
        ...task,
        latestDispatch,
        ...(lease ? { worktreeLease: lease, worktreeCwd: lease.cwd } : {})
      };
    });
    const demands = listEnrichedDemands(space, profiles);
    const subtopics = Object.values(space.subtopics)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((subtopic) => enrichSubtopic(subtopic));
    const decisions = demands.flatMap((demand) =>
      Array.isArray(demand.decisions) ? (demand.decisions as unknown[]) : []
    );
    const managerChatId = space.agentPool.managerChatId;
    const agentPool = publicAgentPool(space);
    const managerChat = buildManagerChatView(space);
    const inboxSnapshot = managerChatId ? await getManagerInboxSnapshot(managerChatId) : null;
    return {
      space: publicSpace(space),
      spaceId: space.spaceId,
      runId: run.runId,
      runState,
      isRunning: run.isRunning(),
      seats,
      tasks,
      convergence,
      dispatches,
      worktreeLeases,
      gates,
      blackboard,
      autonomyMode: space.autonomyMode,
      conventions: space.conventions,
      agentPool,
      managerChatId,
      managerChat,
      managerRunning: managerChatId ? runtimeStatus.isRunning(managerChatId) : false,
      inboxCount: typeof inboxSnapshot?.count === 'number' ? inboxSnapshot.count : 0,
      demands,
      subtopics,
      proposals: Object.values(space.proposals)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((proposal) => ({ ...proposal })),
      decisions,
      pendingDecisions: decisions
    };
  };

  const buildManagerDemandPrompt = (
    space: StoredTaskSpace,
    demand: DemandRecord,
    managerChatId: string,
    context: 'created' | 'promoted' | 'subtask' | 'plan_approved' | 'plan_rejected' | 'rework'
  ): string => {
    const header =
      context === 'created'
        ? '新需求已立项，请作为项目总管拆解实施安排并按放权模式推进。'
        : context === 'promoted'
          ? '人类已把备忘立项交给项目总管，请拆解实施安排并推进。'
          : context === 'subtask'
            ? '人类已把本项加为在途需求子任务，请将其纳入当前需求推进。'
            : context === 'plan_approved'
              ? '人类已批准实施方案，请继续推进子话题开发、审查与验证闭环。'
              : context === 'plan_rejected'
                ? '人类退回了实施方案，请根据反馈调整计划后重新提交 awaiting_plan 门禁。'
                : '人类退回了合入方案，请安排返工并在完成后重新提交。';
    const availableRoles = profiles
      .listProfiles()
      .filter((profile) => !profile.id.startsWith('__chat_perm__'))
      .filter((profile) => {
        const meta = roleMetadataStore.get(profile.id);
        if (meta.archived === true || meta.ephemeral?.archived === true) return false;
        if (space.agentPool.mode === 'selected') {
          return (
            space.agentPool.allowedProfileIds.includes(profile.id) ||
            demand.ephemeralProfileIds.includes(profile.id)
          );
        }
        return true;
      })
      .map((profile) => ({
        roleId: profile.id,
        name: profile.name,
        readOnly: isReadOnlyProfile(profile.id, profile)
      }));
    const exampleRole =
      availableRoles.find(
        (role) => !role.readOnly && role.roleId !== space.agentPool.managerProfileId
      ) ??
      availableRoles.find((role) => !role.readOnly) ??
      availableRoles[0];
    const roleLines =
      availableRoles.length > 0
        ? availableRoles.map(
            (role) =>
              `  - ${role.roleId} · ${role.name} · ${role.readOnly ? '只读审查' : '读写执行'}`
          )
        : ['  - （当前没有可用角色，请先在 Studio 创建或启用智能体角色）'];
    const lines = [
      header,
      `项目：${space.title}（${space.projectPath}）`,
      `需求 ID：${demand.demandId}`,
      `标题：${demand.title}`,
      `目标：${demand.goal}`,
      ...(demand.planMarkdown && context === 'plan_rejected'
        ? [`原方案：\n${demand.planMarkdown}`]
        : []),
      `当前状态：${demand.status} · 放权模式：${space.autonomyMode} · 分支策略：${space.conventions.branchPolicy} · 基础分支：${space.conventions.baseBranch}`,
      '请使用本机 `sidera` CLI 编排（默认已识别当前总管会话，也可显式加 `--as-chat ' + managerChatId + '`）：',
      `- \`sidera agent-context --json\` 查看项目规约、智能体池与需求`,
      `- \`sidera demand list --space ${space.spaceId} --json\``,
      `- \`sidera worktree ensure --space ${space.spaceId} --demand ${demand.demandId} --title "<子话题>" --json\``,
      `- \`sidera dispatch create --space ${space.spaceId} --subtopic <subtopicId> --profile ${exampleRole?.roleId ?? '<roleId>'} --prompt "<任务>"\``,
      '可用智能体池角色（--profile 请使用 roleId）：',
      ...roleLines,
      `- \`sidera demand update --space ${space.spaceId} --demand ${demand.demandId} --status awaiting_plan --plan "<方案>"\``,
      '派发完成后请立即结束当前回合进入 idle，子任务完成会通过 <sidera_dispatch_wakeup> 合并唤醒你。'
    ];
    return lines.join('\n');
  };

  const createDemandInternal = async (
    space: StoredTaskSpace,
    input: {
      readonly title: string;
      readonly goal?: string;
      readonly briefMarkdown?: string;
      readonly destination?: DemandDestination;
      readonly parentDemandId?: string | null;
    },
    optionsForDemand: { readonly callerChatId?: string } = {}
  ): Promise<Record<string, unknown>> => {
    const destination = input.destination ?? 'manager';
    const title = input.title.trim();
    if (title.length === 0) throw badRequest('title must be a non-empty string');
    let parentDemandId: string | null = null;
    if (destination === 'subtask') {
      const rawParent = input.parentDemandId?.trim();
      if (!rawParent) {
        throw badRequest(
          'parentDemandId is required for destination subtask',
          'parent_demand_required'
        );
      }
      const parent = getDemandOrThrow(space, rawParent);
      if (parent.status === 'archived' || parent.status === 'done') {
        throw conflict('Target demand is not active', 'demand_not_active');
      }
      if (parent.status === 'memo') {
        throw conflict('Memo demands must be promoted before adding subtasks', 'demand_is_memo');
      }
      parentDemandId = parent.demandId;
    }
    const now = new Date().toISOString();
    const demandId = `dmd_${randomUUID()}`;
    const goal = input.goal?.trim() || title;
    const briefMarkdown = input.briefMarkdown?.trim() || goal;
    let status: DemandStatus;
    if (destination === 'memo') {
      status = 'memo';
    } else if (destination === 'subtask') {
      status = 'in_progress';
    } else {
      status = space.autonomyMode === 'plan_then_merge_gate' ? 'awaiting_plan' : 'in_progress';
    }
    const demand: DemandRecord = {
      demandId,
      spaceId: space.spaceId,
      title,
      goal,
      briefMarkdown,
      destination,
      parentDemandId,
      status,
      planMarkdown: null,
      planSummary: null,
      ephemeralProfileIds: [],
      subtopicIds: [],
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      completedAt: null
    };
    space.demands[demandId] = demand;
    space.updatedAt = now;
    saveIndex();
    if (demand.status === 'awaiting_plan') {
      await syncOpenL3DemandGate(space, demandId, 'awaiting_plan', {
        question: demand.goal || demand.title,
        requestedBySeatId: MANAGER_SEAT_ID
      });
    }
    let managerChatId: string | null = null;
    if (destination !== 'memo') {
      const callerChatId = optionsForDemand.callerChatId?.trim();
      if (callerChatId && (!space.agentPool.managerChatId || space.agentPool.managerChatId === callerChatId)) {
        if (!space.agentPool.managerChatId) {
          space.agentPool.managerChatId = callerChatId;
          space.agentPool.updatedAt = now;
          chatMetadataStore.upsert(callerChatId, {
            spaceId: space.spaceId,
            repoRoot: space.projectPath,
            roleKind: 'manager'
          });
          saveIndex();
        }
        const run = await ensureRun(space);
        await ensureManagerSeatIfPossible(space, run);
        managerChatId = callerChatId;
      } else {
        const manager = await ensureManagerChat(space);
        managerChatId = manager.chatId;
        const prompt = buildManagerDemandPrompt(
          space,
          demand,
          manager.chatId,
          destination === 'subtask' ? 'subtask' : 'created'
        );
        await sendManagerPrompt(space, prompt, { queueIfBusy: true });
      }
    }
    notifyTaskSpaceUiChanged(space);
    return {
      demand: enrichDemand(space, demandId, profiles),
      demandId,
      spaceId: space.spaceId,
      destination,
      managerChatId
    };
  };

  const patchDemandInternal = async (
    space: StoredTaskSpace,
    demandId: string,
    body: Record<string, unknown>,
    optionsForPatch: { readonly allowPromote?: boolean } = {}
  ): Promise<Record<string, unknown>> => {
    const demand = getDemandOrThrow(space, demandId);
    if (demand.status === 'archived') {
      throw conflict('Archived demand is read-only', 'demand_archived');
    }
    const now = new Date().toISOString();
    if (body.title !== undefined) {
      if (typeof body.title !== 'string' || body.title.trim().length === 0) {
        throw badRequest('title must be a non-empty string');
      }
      demand.title = body.title.trim();
    }
    if (body.goal !== undefined) {
      if (typeof body.goal !== 'string') throw badRequest('goal must be a string');
      demand.goal = body.goal.trim();
    }
    if (body.briefMarkdown !== undefined || body.brief !== undefined) {
      const rawBrief = body.briefMarkdown ?? body.brief;
      if (typeof rawBrief !== 'string') throw badRequest('briefMarkdown must be a string');
      demand.briefMarkdown = rawBrief;
    }
    if (body.planMarkdown !== undefined || body.plan !== undefined) {
      const rawPlan = body.planMarkdown ?? body.plan;
      if (typeof rawPlan !== 'string') throw badRequest('planMarkdown must be a string');
      demand.planMarkdown = rawPlan;
      if (body.planSummary === undefined) {
        const firstLine = rawPlan.trim().split(/\r?\n/)[0] ?? rawPlan.trim();
        demand.planSummary = firstLine.slice(0, 240);
      }
    }
    if (body.planSummary !== undefined) {
      if (typeof body.planSummary !== 'string') throw badRequest('planSummary must be a string');
      demand.planSummary = body.planSummary;
    }
    let explicitNextStatus: DemandStatus | undefined;
    if (body.status !== undefined) {
      explicitNextStatus = parseDemandStatusStrict(body.status);
      if (explicitNextStatus === 'memo' && demand.status !== 'memo') {
        throw badRequest('Cannot move a demand back to memo');
      }
    }
    const promoteRequested =
      optionsForPatch.allowPromote !== false &&
      demand.status === 'memo' &&
      (body.promoteToManager === true ||
        body.promote === true ||
        body.action === 'promote' ||
        body.action === 'promote_to_manager' ||
        body.destination === 'manager' ||
        explicitNextStatus === 'awaiting_plan' ||
        explicitNextStatus === 'in_progress');
    if (explicitNextStatus !== undefined) {
      demand.status = explicitNextStatus;
      if (explicitNextStatus === 'archived') demand.archivedAt = now;
      else demand.archivedAt = null;
      if (explicitNextStatus === 'done') demand.completedAt = now;
    }
    const shouldArchiveEphemeral =
      explicitNextStatus === 'archived' || explicitNextStatus === 'done';
    if (promoteRequested) {
      demand.status =
        explicitNextStatus ??
        (space.autonomyMode === 'plan_then_merge_gate' ? 'awaiting_plan' : 'in_progress');
      demand.destination = 'manager';
      demand.archivedAt = null;
      demand.completedAt = null;
    }
    demand.updatedAt = now;
    space.updatedAt = now;
    saveIndex();
    if (shouldArchiveEphemeral) {
      archiveEphemeralForDemand(space, demand);
    }
    if (demand.status === 'awaiting_plan') {
      await syncOpenL3DemandGate(space, demandId, 'awaiting_plan', {
        question: demand.goal || demand.title,
        requestedBySeatId: MANAGER_SEAT_ID
      });
    } else if (demand.status === 'awaiting_merge') {
      await syncOpenL3DemandGate(space, demandId, 'awaiting_merge', {
        question: demand.planSummary ?? demand.goal ?? demand.title,
        requestedBySeatId: MANAGER_SEAT_ID
      });
    } else if (demand.status === 'in_progress') {
      await syncResolveL3DemandGates(
        space,
        demandId,
        ['awaiting_plan'],
        'Demand moved to in_progress'
      );
    } else if (demand.status === 'archived' || demand.status === 'done') {
      await syncResolveL3DemandGates(
        space,
        demandId,
        ['awaiting_plan', 'awaiting_merge', 'worker_ask'],
        `Demand ${demand.status}`
      );
    }
    let managerChatId: string | null = null;
    if (promoteRequested) {
      const manager = await ensureManagerChat(space);
      managerChatId = manager.chatId;
      await sendManagerPrompt(
        space,
        buildManagerDemandPrompt(space, demand, manager.chatId, 'promoted'),
        { queueIfBusy: true }
      );
    }
    notifyTaskSpaceUiChanged(space);
    return {
      demand: enrichDemand(space, demandId, profiles),
      demandId,
      spaceId: space.spaceId,
      promoted: promoteRequested,
      managerChatId
    };
  };

  const approveProposal = (space: StoredTaskSpace, proposal: RoleProposal): AgentProfile => {
    const now = new Date().toISOString();
    const existingProfile = profiles.getProfile(proposal.profileId);
    const forceReadOnly =
      proposal.profileId === 'reviewer' ||
      existingProfile?.permissions?.mode === 'read-only';
    const permissions = forceReadOnly
      ? { ...(proposal.permissions ?? existingProfile?.permissions ?? {}), mode: 'read-only' as const }
      : (proposal.permissions ?? existingProfile?.permissions);
    const profile = profiles.upsertProfile({
      id: proposal.profileId,
      name: proposal.name,
      description: proposal.description || proposal.name,
      ...(proposal.avatar !== undefined
        ? { avatar: proposal.avatar }
        : existingProfile?.avatar !== undefined
          ? { avatar: existingProfile.avatar }
          : { avatar: 'pixel:researcher' }),
      ...(proposal.systemPrompt !== undefined ? { systemPrompt: proposal.systemPrompt } : {}),
      ...(proposal.appendSystemPrompt !== undefined
        ? { appendSystemPrompt: proposal.appendSystemPrompt }
        : {}),
      skillSlugs: proposal.skillSlugs ?? existingProfile?.skillSlugs ?? [],
      mcpServerNames: proposal.mcpServerNames ?? existingProfile?.mcpServerNames ?? [],
      ...(permissions !== undefined ? { permissions } : {}),
      ...(proposal.preferredRuntimeId !== undefined
        ? { preferredRuntimeId: proposal.preferredRuntimeId }
        : existingProfile?.preferredRuntimeId !== undefined
          ? { preferredRuntimeId: existingProfile.preferredRuntimeId }
          : {})
    });
    proposal.status = 'approved';
    proposal.resolvedAt = now;
    proposal.resolvedBy = 'human';
    space.proposals[proposal.proposalId] = proposal;
    if (!space.agentPool.allowedProfileIds.includes(proposal.profileId)) {
      space.agentPool.allowedProfileIds.push(proposal.profileId);
    }
    space.agentPool.updatedAt = now;
    return profile;
  };

  const rejectProposal = (space: StoredTaskSpace, proposal: RoleProposal): void => {
    proposal.status = 'rejected';
    proposal.resolvedAt = new Date().toISOString();
    proposal.resolvedBy = 'human';
    space.proposals[proposal.proposalId] = proposal;
    space.updatedAt = new Date().toISOString();
  };

  const createProposalInternal = (
    space: StoredTaskSpace,
    input: {
      readonly demandId?: string | null;
      readonly profileId: string;
      readonly name?: string;
      readonly description?: string;
      readonly avatar?: string;
      readonly permissions?: PermissionPolicy;
      readonly appendSystemPrompt?: string;
      readonly systemPrompt?: string;
      readonly preferredRuntimeId?: string;
      readonly skillSlugs?: string[];
      readonly mcpServerNames?: string[];
    }
  ): Record<string, unknown> => {
    const profileId = input.profileId.trim();
    if (profileId.length === 0) throw badRequest('profileId must be a non-empty string');
    const demandId = input.demandId?.trim() || null;
    if (demandId !== null) getDemandOrThrow(space, demandId);
    const now = new Date().toISOString();
    const proposalId = `prp_${randomUUID()}`;
    const proposal: RoleProposal = {
      proposalId,
      demandId,
      profileId,
      name: input.name?.trim() || profileId,
      description: input.description?.trim() || input.name?.trim() || profileId,
      ...(input.avatar !== undefined ? { avatar: input.avatar } : {}),
      ...(input.permissions !== undefined ? { permissions: input.permissions } : {}),
      ...(input.appendSystemPrompt !== undefined
        ? { appendSystemPrompt: input.appendSystemPrompt }
        : {}),
      ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
      ...(input.preferredRuntimeId !== undefined
        ? { preferredRuntimeId: input.preferredRuntimeId }
        : {}),
      ...(input.skillSlugs !== undefined ? { skillSlugs: input.skillSlugs } : {}),
      ...(input.mcpServerNames !== undefined ? { mcpServerNames: input.mcpServerNames } : {}),
      status: 'pending',
      createdAt: now
    };
    space.proposals[proposalId] = proposal;
    space.updatedAt = now;
    saveIndex();
    return {
      proposal: { ...proposal },
      proposalId,
      demandId,
      spaceId: space.spaceId
    };
  };

  const openDemandGateInternal = async (
    space: StoredTaskSpace,
    demandId: string,
    body: Record<string, unknown>
  ): Promise<Record<string, unknown>> => {
    const demand = getDemandOrThrow(space, demandId);
    if (demand.status === 'archived') {
      throw conflict('Archived demand is read-only', 'demand_archived');
    }
    const rawKind =
      typeof body.kind === 'string'
        ? body.kind.trim()
        : typeof body.gate === 'string'
          ? body.gate.trim()
          : '';
    const normalizedKind =
      rawKind === 'plan' || rawKind === 'awaiting_plan'
        ? 'awaiting_plan'
        : rawKind === 'merge' || rawKind === 'awaiting_merge'
          ? 'awaiting_merge'
          : null;
    if (!normalizedKind) {
      throw badRequest('kind must be awaiting_plan/plan or awaiting_merge/merge');
    }
    const now = new Date().toISOString();
    if (body.planMarkdown !== undefined || body.plan !== undefined) {
      const rawPlan = body.planMarkdown ?? body.plan;
      if (typeof rawPlan !== 'string') throw badRequest('planMarkdown must be a string');
      demand.planMarkdown = rawPlan;
      demand.planSummary =
        typeof body.planSummary === 'string'
          ? body.planSummary
          : (rawPlan.trim().split(/\r?\n/)[0] ?? rawPlan.trim()).slice(0, 240);
    } else if (body.planSummary !== undefined) {
      if (typeof body.planSummary !== 'string') throw badRequest('planSummary must be a string');
      demand.planSummary = body.planSummary;
    }
    await syncOpenL3DemandGate(space, demandId, normalizedKind, {
      question:
        normalizedKind === 'awaiting_merge'
          ? `Awaiting merge approval for demand: ${demand.title}`
          : `Awaiting plan approval for demand: ${demand.title}`,
      options: normalizedKind === 'awaiting_merge' ? ['approve', 'archive', 'rework'] : ['approve', 'rework'],
      requestedBySeatId: MANAGER_SEAT_ID
    });
    if (normalizedKind === 'awaiting_merge') {
      const subtopics = collectDemandSubtopics(space, demandId);
      const autoTargets =
        space.autonomyMode === 'full_local_auto' &&
        space.conventions.branchPolicy !== 'isolated_no_merge'
          ? subtopics.filter(
              (subtopic) => subtopic.status !== 'merged' && subtopic.status !== 'archived'
            )
          : [];
      if (autoTargets.length > 0) {
        const mergedSubtopicIds: string[] = [];
        let mergeError: string | null = null;
        for (const target of autoTargets) {
          const finalized = await finalizeSubtopic(space, target, 'merge');
          if (!finalized.ok) {
            mergeError = finalized.error ?? 'Merge failed';
            break;
          }
          mergedSubtopicIds.push(target.subtopicId);
        }
        if (mergeError === null) {
          demand.status = 'done';
          demand.completedAt = now;
          demand.archivedAt = null;
          demand.updatedAt = now;
          space.updatedAt = now;
          archiveEphemeralForDemand(space, demand);
          saveIndex();
          await syncResolveL3DemandGates(space, demandId, [normalizedKind], 'auto_merged');
          notifyTaskSpaceUiChanged(space);
          return {
            demand: enrichDemand(space, demandId, profiles),
            demandId,
            status: demand.status,
            spaceId: space.spaceId,
            autoMerged: true,
            mergedSubtopicIds
          };
        }
        demand.status = 'awaiting_merge';
        demand.updatedAt = now;
        for (const candidate of collectDemandSubtopics(space, demandId)) {
          if (candidate.status === 'active' || candidate.status === 'done') {
            candidate.status = 'awaiting_merge';
            candidate.updatedAt = now;
          }
        }
        space.updatedAt = now;
        saveIndex();
        notifyTaskSpaceUiChanged(space);
        return {
          demand: enrichDemand(space, demandId, profiles),
          demandId,
          status: demand.status,
          spaceId: space.spaceId,
          autoMerged: false,
          mergeError
        };
      }
    }
    demand.status = normalizedKind;
    demand.updatedAt = now;
    if (normalizedKind === 'awaiting_merge') {
      for (const subtopic of collectDemandSubtopics(space, demandId)) {
        if (subtopic.status === 'active' || subtopic.status === 'done') {
          subtopic.status = 'awaiting_merge';
          subtopic.updatedAt = now;
        }
      }
    }
    space.updatedAt = now;
    saveIndex();
    notifyTaskSpaceUiChanged(space);
    return {
      demand: enrichDemand(space, demandId, profiles),
      demandId,
      status: demand.status,
      spaceId: space.spaceId
    };
  };

  const ensureSubtopicInternal = async (
    space: StoredTaskSpace,
    input: {
      readonly demandId: string;
      readonly subtopicId?: string;
      readonly title?: string;
      readonly slug?: string;
      readonly branch?: string;
      readonly description?: string;
    }
  ): Promise<Record<string, unknown>> => {
    const ws = requireWorkspace();
    const demand = getDemandOrThrow(space, input.demandId);
    if (input.subtopicId) {
      const existing = getSubtopicOrThrow(space, input.subtopicId);
      const run = await ensureRun(space);
      const anchor = await ensureSubtopicAnchorLease(space, run, existing);
      if (
        anchor.status !== 'active' ||
        existing.worktreeRemoved ||
        !fs.existsSync(path.join(existing.worktreePath, '.git'))
      ) {
        try {
          const reattached = await run.worktrees.reattachWorkspace(anchor.leaseId);
          existing.worktreePath = reattached.lease.cwd;
          existing.worktreeRemoved = false;
          existing.updatedAt = new Date().toISOString();
          saveIndex();
        } catch (err) {
          throw conflict(
            err instanceof Error ? err.message : 'Unable to reattach worktree',
            'worktree_error'
          );
        }
      }
      notifyTaskSpaceUiChanged(space);
      return {
        subtopic: enrichSubtopic(existing),
        subtopicId: existing.subtopicId,
        demandId: existing.demandId,
        branch: existing.branch,
        worktreePath: existing.worktreePath,
        worktreeCwd: existing.worktreePath,
        baseBranch: existing.baseBranch,
        baseCommit: existing.baseCommit,
        created: false,
        ensured: true
      };
    }
    if (demand.status === 'archived') {
      throw conflict('Archived demand is read-only', 'demand_archived');
    }
    const title = input.title?.trim() || demand.title;
    const baseSlug = input.slug?.trim() ? slugifySubtopic(input.slug) : slugifySubtopic(title);
    const prefix = space.conventions.branchPrefix || 'feat/';
    const existingBranches = new Set(
      Object.values(space.subtopics).map((subtopic) => subtopic.branch)
    );
    const existingMatch = collectDemandSubtopics(space, demand.demandId).find((subtopic) => {
      if (subtopic.slug !== baseSlug) return false;
      return subtopic.status === 'active' || subtopic.status === 'awaiting_merge';
    });
    if (existingMatch) {
      return ensureSubtopicInternal(space, {
        ...input,
        subtopicId: existingMatch.subtopicId
      });
    }
    let slug = baseSlug;
    let branch: string;
    if (input.branch && input.branch.trim().length > 0) {
      branch = input.branch.trim();
      if (!(await validateGitBranchFormat(space.projectPath, branch))) {
        throw badRequest(`Invalid branch name: ${branch}`);
      }
      if (existingBranches.has(branch)) {
        throw conflict(`Branch already belongs to another subtopic: ${branch}`, 'branch_already_in_use');
      }
      slug = branch.startsWith(prefix) ? slugifySubtopic(branch.slice(prefix.length)) : slugifySubtopic(branch);
    } else {
      slug = makeUniqueSlug(baseSlug, existingBranches, prefix);
      branch = `${prefix}${slug}`;
    }
    const subtopicId = `sub_${randomUUID()}`;
    const baseBranch = space.conventions.baseBranch;
    const run = await ensureRun(space);
    let lease: WorkspaceLease;
    try {
      lease = await run.worktrees.acquireWorkspace({
        baseDir: space.projectPath,
        ownerId: subtopicId,
        isolation: 'worktree',
        access: 'read-only',
        branchName: branch,
        baseBranch,
        reuseExistingBranch: false,
        worktreeSlug: `${slugSafePart(space.spaceId)}/${subtopicId}`
      });
    } catch (err) {
      if (err instanceof OrchestrationValidationError) throw badRequest(err.message);
      if (err instanceof OrchestrationWorktreeError || err instanceof OrchestrationConflictError) {
        throw conflict(err.message, 'worktree_error');
      }
      throw err;
    }
    const worktreePath = lease.cwd;
    try {
      allowedRoots.registerRoot(worktreePath);
    } catch {
      // Worktrees root is already registered.
    }
    const now = new Date().toISOString();
    const subtopic: SubtopicRecord = {
      subtopicId,
      demandId: demand.demandId,
      title,
      slug,
      branch,
      baseBranch,
      baseCommit: lease.baseCommit ?? null,
      worktreePath,
      worktreeLeaseId: lease.leaseId,
      status: 'active',
      worktreeRemoved: false,
      description: input.description?.trim() || null,
      sessions: {},
      createdAt: now,
      updatedAt: now,
      mergedAt: null,
      mergeCommit: null,
      archivedAt: null
    };
    space.subtopics[subtopicId] = subtopic;
    if (!demand.subtopicIds.includes(subtopicId)) demand.subtopicIds.push(subtopicId);
    if (demand.status === 'memo' || demand.status === 'awaiting_merge') {
      demand.status = 'in_progress';
    }
    demand.updatedAt = now;
    space.updatedAt = now;
    saveIndex();
    notifyTaskSpaceUiChanged(space);
    return {
      subtopic: enrichSubtopic(subtopic),
      subtopicId,
      demandId: demand.demandId,
      branch,
      worktreePath,
      worktreeCwd: worktreePath,
      baseBranch,
      baseCommit: lease.baseCommit ?? null,
      created: true,
      ensured: true
    };
  };

  const computePeerGitStats = async (
    space: StoredTaskSpace,
    subtopic: SubtopicRecord
  ): Promise<{ readonly commit: string | null; readonly diff: PeerDiffStats | null }> => {
    try {
      const run = await ensureRun(space);
      const anchor = await ensureSubtopicAnchorLease(space, run, subtopic);
      const patchSummary = await run.worktrees.inspectWorkspacePatch(anchor.leaseId, {
        maxBytes: 4096,
        includeCommittedBranchChanges: true
      });
      return {
        commit: patchSummary.headCommit,
        diff: {
          files: patchSummary.diffStat.changedFiles.length,
          additions: patchSummary.diffStat.totalAdditions,
          deletions: patchSummary.diffStat.totalDeletions
        }
      };
    } catch {
      return { commit: null, diff: null };
    }
  };

  const enqueueReceipt = async (
    space: StoredTaskSpace,
    demand: DemandRecord | null,
    subtopic: SubtopicRecord | null,
    peer: PeerSessionRecord,
    overrides: {
      readonly status?: string;
      readonly summary?: string;
      readonly question?: string;
      readonly options?: readonly string[];
      readonly commit?: string | null;
      readonly diff?: PeerDiffStats | null;
    } = {}
  ): Promise<WakeupReceipt | null> => {
    const managerChatId = space.agentPool.managerChatId;
    if (!managerChatId) return null;
    const occurredAt = new Date().toISOString();
    const receipt: WakeupReceipt = {
      receiptId: `rcp_${randomUUID()}`,
      spaceId: space.spaceId,
      demandId: demand?.demandId ?? null,
      subtopicId: subtopic?.subtopicId ?? null,
      subtaskId: subtopic?.subtopicId ?? null,
      chatId: peer.chatId,
      profileId: peer.profileId,
      role: peer.profileId,
      roleKind: peer.roleKind,
      branch: subtopic?.branch ?? null,
      status: overrides.status ?? peer.status,
      summary: overrides.summary ?? peer.summary ?? '',
      ...(overrides.question !== undefined
        ? { question: overrides.question }
        : peer.question !== undefined
          ? { question: peer.question }
          : {}),
      ...(overrides.options !== undefined
        ? { options: overrides.options }
        : peer.options !== undefined
          ? { options: peer.options }
          : {}),
      commit: overrides.commit ?? peer.commit ?? null,
      diff: overrides.diff ?? peer.diff ?? null,
      occurredAt
    };
    try {
      const run = await ensureRun(space);
      await ensureManagerSeatIfPossible(space, run);
      await ensurePeerSeatForReceipt(run, subtopic, peer);
      const managerSeat = await run.seats.getSeat(MANAGER_SEAT_ID);
      const depth = l3ManagerTurnDepth.get(space.spaceId) ?? 0;
      if (runtimeStatus.isRunning(managerChatId) && depth === 0) {
        const typing = getTypingHoldForSpace(space.spaceId);
        if (!managerSeat?.onHold) {
          await run.seats
            .setHold(MANAGER_SEAT_ID, true, {
              reason: typing.active ? typing.reason : 'chat_running'
            })
            .catch(() => {});
        }
      }
      const statusForAct = overrides.status ?? peer.status;
      await run.bus.sendMail({
        fromSeatId: peerSeatIdFor(subtopic?.subtopicId ?? 'space', peer.profileId),
        toSeatId: MANAGER_SEAT_ID,
        act: statusForAct === 'ask' ? 'query' : 'inform',
        subject: `${RECEIPT_SUBJECT_PREFIX}${receipt.receiptId}`,
        body: JSON.stringify(receipt),
        isHumanOrigin: true
      });
    } catch {
      // Receipt persistence is best effort; orchestration state remains authoritative.
    }
    return receipt;
  };

  const releaseOtherActiveLeasesOnWorktree = async (
    run: OrchestrationRun,
    worktreePath: string,
    keepLeaseId: string
  ): Promise<void> => {
    const targetPath = path.resolve(worktreePath);
    const leases = await run.worktrees.listWorkspaceLeases();
    for (const lease of leases) {
      if (lease.status !== 'active' || lease.leaseId === keepLeaseId) continue;
      if (path.resolve(lease.worktreeDir ?? lease.cwd) !== targetPath) continue;
      await run.worktrees
        .releaseWorkspace(lease.leaseId, { removeWorktree: false })
        .catch(() => {});
    }
  };

  const finalizeSubtopic = async (
    space: StoredTaskSpace,
    subtopic: SubtopicRecord,
    mode: 'merge' | 'archive'
  ): Promise<{ readonly ok: boolean; readonly error?: string; readonly merged: boolean }> => {
    const now = new Date().toISOString();
    const shouldMerge = mode === 'merge' && space.conventions.branchPolicy !== 'isolated_no_merge';
    const run = await ensureRun(space);
    const anchor = await ensureSubtopicAnchorLease(space, run, subtopic);
    if (shouldMerge) {
      if (fs.existsSync(path.join(subtopic.worktreePath, '.git'))) {
        const liveDiff = await run.worktrees
          .inspectWorkspaceDiff(anchor.leaseId)
          .catch(() => null);
        if (liveDiff && !liveDiff.clean) {
          const cp = await checkpointDirtyWorktreeBeforeMerge(
            subtopic.worktreePath,
            subtopic.branch
          );
          const verifyClean = await run.worktrees
            .inspectWorkspaceDiff(anchor.leaseId)
            .catch(() => null);
          if (!cp.ok || (verifyClean !== null && !verifyClean.clean)) {
            return {
              ok: false,
              error:
                cp.error ?? 'Worktree still has uncommitted changes after checkpoint attempt',
              merged: false
            };
          }
        }
      }
      await releaseOtherActiveLeasesOnWorktree(run, subtopic.worktreePath, anchor.leaseId);
      await run.worktrees
        .releaseWorkspace(anchor.leaseId, { removeWorktree: true, force: true })
        .catch(() => {});
      const targetBranch = space.conventions.baseBranch || subtopic.baseBranch;
      try {
        const merged = await run.worktrees.mergeWorkspaceBranch(anchor.leaseId, {
          targetBranch,
          commitMessage: `Merge ${subtopic.branch} into ${targetBranch}`
        });
        subtopic.status = 'merged';
        subtopic.mergedAt = now;
        subtopic.mergeCommit = merged.mergeCommit;
        subtopic.archivedAt = null;
        subtopic.worktreeRemoved = true;
        subtopic.updatedAt = now;
        return { ok: true, merged: true };
      } catch (err) {
        if (err instanceof OrchestrationWorktreeError || err instanceof OrchestrationConflictError) {
          await run.worktrees.reattachWorkspace(anchor.leaseId).catch(() => {});
          return { ok: false, error: err.message, merged: false };
        }
        throw err;
      }
    }
    await releaseOtherActiveLeasesOnWorktree(run, subtopic.worktreePath, anchor.leaseId);
    await run.worktrees
      .releaseWorkspace(anchor.leaseId, { removeWorktree: true, force: true })
      .catch(() => {});
    subtopic.status = 'archived';
    subtopic.archivedAt = now;
    subtopic.worktreeRemoved = true;
    subtopic.updatedAt = now;
    return { ok: true, merged: false };
  };

  const archiveEphemeralForDemand = (space: StoredTaskSpace, demand: DemandRecord): void => {
    const changed = roleMetadataStore.archiveEphemeralForDemand(demand.demandId);
    if (changed.length > 0) {
      space.updatedAt = new Date().toISOString();
      saveIndex();
    }
  };

  const applyVerifierCompletion = async (
    space: StoredTaskSpace,
    demand: DemandRecord,
    subtopic: SubtopicRecord,
    peer: PeerSessionRecord
  ): Promise<void> => {
    if (peer.roleKind !== 'verifier' || peer.status !== 'completed') return;
    if (demand.status === 'archived' || demand.status === 'done') return;
    const now = new Date().toISOString();
    const allSubtopics = collectDemandSubtopics(space, demand.demandId);
    const isVerified = (candidate: SubtopicRecord): boolean =>
      Object.values(candidate.sessions).some(
        (entry) => entry.roleKind === 'verifier' && entry.status === 'completed'
      );
    if (
      space.autonomyMode === 'full_local_auto' &&
      space.conventions.branchPolicy !== 'isolated_no_merge'
    ) {
      if (subtopic.status !== 'merged' && subtopic.status !== 'archived') {
        const result = await finalizeSubtopic(space, subtopic, 'merge');
        if (!result.ok) {
          demand.status = 'awaiting_merge';
          demand.updatedAt = now;
          for (const candidate of allSubtopics) {
            if (candidate.status === 'active') {
              candidate.status = 'awaiting_merge';
              candidate.updatedAt = now;
            }
          }
          saveIndex();
          await syncOpenL3DemandGate(space, demand.demandId, 'awaiting_merge', {
            question: demand.planSummary ?? demand.goal ?? demand.title,
            requestedBySeatId: MANAGER_SEAT_ID
          });
          return;
        }
      }
      const remaining = collectDemandSubtopics(space, demand.demandId).filter(
        (entry) => entry.status !== 'merged' && entry.status !== 'archived'
      );
      if (remaining.length === 0) {
        demand.status = 'done';
        demand.completedAt = now;
        demand.updatedAt = now;
        space.updatedAt = now;
        archiveEphemeralForDemand(space, demand);
      } else {
        demand.updatedAt = now;
        space.updatedAt = now;
      }
      saveIndex();
      return;
    }
    const activeSubtopics = allSubtopics.filter(
      (entry) => entry.status !== 'merged' && entry.status !== 'archived'
    );
    if (activeSubtopics.length === 0 || !activeSubtopics.every(isVerified)) {
      demand.updatedAt = now;
      space.updatedAt = now;
      saveIndex();
      return;
    }
    demand.status = 'awaiting_merge';
    demand.updatedAt = now;
    for (const candidate of activeSubtopics) {
      candidate.status = 'awaiting_merge';
      candidate.updatedAt = now;
    }
    space.updatedAt = now;
    saveIndex();
    await syncOpenL3DemandGate(space, demand.demandId, 'awaiting_merge', {
      question: demand.planSummary ?? demand.goal ?? demand.title,
      requestedBySeatId: MANAGER_SEAT_ID
    });
  };

  const syncTaskExtrasFromPeer = (
    space: StoredTaskSpace,
    subtopic: SubtopicRecord,
    peer: PeerSessionRecord,
    overrides: {
      readonly summary?: string;
      readonly commit?: string | null;
      readonly status?: string;
    } = {}
  ): boolean => {
    const now = new Date().toISOString();
    const summaryText = overrides.summary ?? peer.summary ?? '';
    const commit = overrides.commit !== undefined ? overrides.commit : peer.commit ?? null;
    const status = overrides.status ?? peer.status;
    let changed = false;
    for (const [taskId, extras] of Object.entries(space.uiTaskExtras)) {
      const activeChatMatch = extras.activeChatId === peer.chatId;
      const branchOwnerMatch =
        extras.branch === subtopic.branch && extras.ownerRoleId === peer.profileId;
      if (!activeChatMatch && !branchOwnerMatch) continue;
      if (summaryText.trim().length > 0) extras.progressSummary = summaryText;
      if (commit) extras.commitSha = commit;
      if (peer.roleKind === 'verifier' && status === 'completed') {
        extras.verificationStatus = 'passed';
        extras.verificationSummary = summaryText;
      }
      extras.updatedAt = now;
      extras.revision = (typeof extras.revision === 'number' ? extras.revision : 1) + 1;
      space.uiTaskExtras[taskId] = extras;
      changed = true;
    }
    if (changed) {
      space.revision += 1;
      space.updatedAt = now;
      saveIndex();
      notifyTaskSpaceUiChanged(space);
    }
    return changed;
  };

  const runPeerTurn = async (params: {
    readonly spaceId: string;
    readonly demandId: string;
    readonly subtopicId: string;
    readonly profileId: string;
    readonly chatId: string;
    readonly promptText: string;
    readonly seq: number;
    readonly run: OrchestrationRun;
    readonly seatId: string;
    readonly dispatchWorkspaceLease: WorkspaceLease;
  }): Promise<void> => {
    const {
      spaceId,
      demandId,
      subtopicId,
      profileId,
      chatId,
      promptText,
      seq,
      run,
      seatId,
      dispatchWorkspaceLease
    } = params;
    const externalTurnBridge = typeof chatPort?.beginExternalTurn === 'function';
    chatMetadataStore.upsert(chatId, { updatedAt: new Date().toISOString() });
    if (!externalTurnBridge) {
      runtimeStatus.markRunning(chatId, true);
      publishChatEvent(chatId, {
        kind: 'chat_status',
        sessionId: chatId,
        running: true,
        status: 'running',
        timestamp: new Date().toISOString()
      });
    }
    try {
      let result: {
        readonly outcome: string;
        readonly assistantText: string;
        readonly errorMessage?: string;
      } | null = null;
      let failure: unknown = null;
      try {
        const currentSubtopic = spaces[spaceId]?.subtopics[subtopicId] ?? null;
        const readOnly = currentSubtopic?.sessions[profileId]?.readOnly === true;
        const wakeResult = await run.wakeSeat(seatId, {
          prompt: promptText,
          ...(currentSubtopic ? { cwd: currentSubtopic.worktreePath } : {}),
          ...(readOnly ? { parentPermissions: { mode: 'read-only' } } : {})
        });
        if (wakeResult === null) {
          failure = new Error('L3 wakeSeat returned no turn result');
        } else {
          result = {
            outcome: wakeResult.outcome ?? 'completed',
            assistantText: wakeResult.assistantText,
            ...(wakeResult.errorMessage !== undefined
              ? { errorMessage: wakeResult.errorMessage }
              : {})
          };
        }
      } catch (err) {
        failure = err;
      }
      if (!externalTurnBridge) runtimeStatus.markRunning(chatId, false);
      const space = spaces[spaceId];
      if (!space) return;
      const demand = space.demands[demandId] ?? null;
      const subtopic = space.subtopics[subtopicId] ?? null;
      if (!demand || !subtopic) return;
      const peer = subtopic.sessions[profileId];
      if (!peer || peer.chatId !== chatId) return;
      const now = new Date().toISOString();
      if (peer.receiptQueuedSeq === seq) {
        peer.lastCompletedAt = now;
        peer.updatedAt = now;
        saveIndex();
        await applyVerifierCompletion(space, demand, subtopic, peer);
        if (!externalTurnBridge) {
          publishChatEvent(chatId, {
            kind: 'chat_status',
            sessionId: chatId,
            running: false,
            status: 'idle',
            timestamp: now
          });
        }
        notifyTaskSpaceUiChanged(space);
        return;
      }
      const outcomeStatus: PeerStatus =
        failure !== null
          ? 'failed'
          : result?.outcome === 'failed'
            ? 'failed'
            : 'completed';
      const errorMessage =
        failure !== null
          ? failure instanceof Error
            ? failure.message
            : String(failure)
          : result?.outcome === 'failed'
            ? result.errorMessage ?? 'Turn failed'
            : undefined;
      const summaryText = (
        outcomeStatus === 'failed'
          ? errorMessage ?? '子任务执行失败'
          : result?.assistantText?.trim() || '子任务回合已完成'
      ).slice(0, 4000);
      const gitStats = await computePeerGitStats(space, subtopic);
      const updatedPeer: PeerSessionRecord = {
        ...peer,
        status: outcomeStatus,
        summary: summaryText,
        lastCompletedAt: now,
        updatedAt: now,
        commit: gitStats.commit,
        diff: gitStats.diff
      };
      delete updatedPeer.question;
      delete updatedPeer.options;
      delete updatedPeer.askId;
      delete updatedPeer.reportedStatus;
      delete updatedPeer.receiptQueuedSeq;
      subtopic.sessions[profileId] = updatedPeer;
      subtopic.updatedAt = now;
      demand.updatedAt = now;
      space.updatedAt = now;
      if (!externalTurnBridge) {
        if (result?.outcome === 'failed' || failure !== null) {
          publishChatEvent(chatId, {
            kind: 'turn_failed',
            sessionId: chatId,
            error: errorMessage ?? 'Turn failed',
            timestamp: now
          });
        } else if (result) {
          publishChatEvent(chatId, {
            kind: 'turn_settled',
            sessionId: chatId,
            result,
            timestamp: now
          });
        }
      }
      await applyVerifierCompletion(space, demand, subtopic, updatedPeer);
      saveIndex();
      await enqueueReceipt(space, demand, subtopic, updatedPeer, {
        status: outcomeStatus,
        summary: summaryText,
        commit: gitStats.commit,
        diff: gitStats.diff
      });
      syncTaskExtrasFromPeer(space, subtopic, updatedPeer, {
        summary: summaryText,
        commit: gitStats.commit,
        status: outcomeStatus
      });
      chatMetadataStore.upsert(chatId, { updatedAt: now });
      if (!externalTurnBridge) {
        publishChatEvent(chatId, {
          kind: 'chat_status',
          sessionId: chatId,
          running: false,
          status: 'idle',
          timestamp: now
        });
      }
      notifyTaskSpaceUiChanged(space);
    } finally {
      await run.worktrees
        .releaseWorkspace(dispatchWorkspaceLease.leaseId, { removeWorktree: false })
        .catch(() => {});
    }
  };

  const dispatchPeerToSubtopic = async (
    space: StoredTaskSpace,
    demand: DemandRecord,
    subtopic: SubtopicRecord,
    input: {
      readonly profileId: string;
      readonly prompt?: string;
      readonly runtimeId?: string;
      readonly model?: string;
      readonly fresh?: boolean;
    }
  ): Promise<Record<string, unknown>> => {
    const ws = requireWorkspace();
    if (demand.status === 'archived') {
      throw conflict('Archived demand is read-only', 'demand_archived');
    }
    if (demand.status === 'done') {
      throw conflict('Demand is already completed; recall a subtopic to rework', 'demand_completed');
    }
    if (subtopic.status === 'merged' || subtopic.status === 'archived') {
      throw conflict('Subtopic is archived; recall it before dispatching', 'subtopic_archived');
    }
    const rawProfile = input.profileId.trim();
    if (rawProfile.length === 0) throw badRequest('profileId must be a non-empty string');
    let profile = resolveProfileByIdOrName(rawProfile);
    if (!profile) throw notFound(`Profile not found: ${rawProfile}`, 'profile_not_found');
    const profileId = profile.id;
    if (
      space.agentPool.mode === 'selected' &&
      !space.agentPool.allowedProfileIds.includes(profileId) &&
      !demand.ephemeralProfileIds.includes(profileId)
    ) {
      throw forbidden(`Profile is not in the agent pool: ${profileId}`, 'profile_not_in_agent_pool');
    }
    const readOnly = isReadOnlyProfile(profileId, profile);
    if (readOnly && profile.permissions?.mode !== 'read-only') {
      profile = profiles.upsertProfile({
        ...profile,
        permissions: { ...(profile.permissions ?? {}), mode: 'read-only' }
      });
    }
    const roleKind = inferRoleKind(profileId, profile, readOnly);
    const defaults = resolveProfileExecutionDefaults(profileId);
    const targetRuntimeId = input.runtimeId?.trim() || defaults.runtimeId;
    const targetModel = input.model?.trim() || defaults.model;
    const targetEffort = defaults.effort;
    const previousPeer = subtopic.sessions[profileId];
    if (previousPeer?.status === 'running' && runtimeStatus.isRunning(previousPeer.chatId)) {
      throw conflict('Role is already running in this subtopic', 'chat_busy');
    }
    const existingPeer = input.fresh === true ? undefined : previousPeer;
    const run = await ensureRun(space);
    const anchor = await ensureSubtopicAnchorLease(space, run, subtopic);
    if (
      anchor.status !== 'active' ||
      subtopic.worktreeRemoved ||
      !fs.existsSync(path.join(subtopic.worktreePath, '.git'))
    ) {
      try {
        const reattached = await run.worktrees.reattachWorkspace(anchor.leaseId);
        subtopic.worktreePath = reattached.lease.cwd;
        subtopic.worktreeRemoved = false;
        subtopic.updatedAt = new Date().toISOString();
        saveIndex();
      } catch (err) {
        throw conflict(
          err instanceof Error ? err.message : 'Unable to attach worktree',
          'worktree_error'
        );
      }
    }
    let dispatchWorkspaceLease: WorkspaceLease;
    try {
      dispatchWorkspaceLease = await run.worktrees.acquireWorkspace({
        baseDir: space.projectPath,
        ownerId: `dispatch:${subtopic.subtopicId}:${profileId}:${randomUUID()}`,
        isolation: 'worktree',
        access: readOnly ? 'read-only' : 'full-access',
        branchName: subtopic.branch,
        baseBranch: subtopic.baseBranch || space.conventions.baseBranch,
        reuseExistingBranch: true,
        worktreeSlug: `${slugSafePart(space.spaceId)}/${subtopic.subtopicId}`
      });
    } catch (err) {
      if (err instanceof OrchestrationConflictError) {
        if (/already held/i.test(err.message)) {
          throw conflict(
            `Subtopic already has a running write role: ${err.message}`,
            'subtopic_write_locked'
          );
        }
        throw conflict(err.message, 'worktree_error');
      }
      throw conflict(
        err instanceof Error ? err.message : 'Unable to acquire subtopic worktree lease',
        'worktree_error'
      );
    }
    try {
    const manager = await ensureManagerChat(space);
    const now = new Date().toISOString();
    let chatId: string;
    let session: AgentSession;
    let reusedSession = false;
    if (existingPeer) {
      reusedSession = true;
      chatId = existingPeer.chatId;
      const state = await ws.sessionStore.loadSessionState(chatId);
      if (state) {
        session = await ws.openSession({ sessionId: chatId });
        if (
          !runtimeStatus.isRunning(chatId) &&
          (session.state.runtimeId !== targetRuntimeId ||
            (targetModel && session.state.model !== targetModel) ||
            (targetEffort && session.state.effort !== targetEffort))
        ) {
          await session.switchRuntime(targetRuntimeId, {
            ...(targetModel ? { model: targetModel } : {}),
            ...(targetEffort ? { effort: targetEffort } : {})
          });
        }
      } else {
        session = await ws.createSession({
          sessionId: chatId,
          cwd: subtopic.worktreePath,
          profileId,
          runtimeId: targetRuntimeId,
          ...(targetModel ? { model: targetModel } : {}),
          ...(targetEffort ? { effort: targetEffort } : {})
        });
      }
    } else {
      chatId = `sess-${randomUUID()}`;
      session = await ws.createSession({
        sessionId: chatId,
        cwd: subtopic.worktreePath,
        profileId,
        runtimeId: targetRuntimeId,
        ...(targetModel ? { model: targetModel } : {}),
        ...(targetEffort ? { effort: targetEffort } : {})
      });
    }
    try {
      allowedRoots.registerRoot(subtopic.worktreePath);
    } catch {
      // Worktrees root is registered already.
    }
    const existingMetadata = chatMetadataStore.get(chatId);
    const title =
      existingMetadata && existingMetadata.title.trim().length > 0
        ? existingMetadata.title
        : `${profile.name} · ${subtopic.title}`;
    chatMetadataStore.upsert(chatId, {
      title,
      createdAt: existingMetadata?.createdAt ?? session.state.createdAt,
      updatedAt: now,
      unbound: false,
      workspaceCwd: subtopic.worktreePath,
      parentChatId: manager.chatId,
      spaceId: space.spaceId,
      demandId: demand.demandId,
      subtopicId: subtopic.subtopicId,
      subtopic: subtopic.title,
      branch: subtopic.branch,
      worktreePath: subtopic.worktreePath,
      repoRoot: space.projectPath,
      isWorktree: true,
      roleKind,
      autonomyMode: space.autonomyMode
    });
    await chatPort?.ensureAttached?.(chatId);
    const seq = (previousPeer?.dispatchSeq ?? 0) + 1;
    const defaultPrompt = [
      `你是项目总管派发的角色「${profile.name} (${profileId})」，当前子话题「${subtopic.title}」。`,
      `需求：${demand.title}（${demand.demandId}）`,
      `分支：${subtopic.branch} · Worktree：${subtopic.worktreePath}`,
      ...(demand.briefMarkdown ? [`需求简报：\n${demand.briefMarkdown}`] : []),
      ...(readOnly
        ? ['你当前为只读审查角色，请仅阅读与分析，不要修改文件。']
        : []),
      `可用 sidera CLI 汇报（--as-chat ${chatId}）：sidera dispatch report --status completed --summary "..."；如需人类拍板：sidera dispatch ask --question "..." --options "A,B"。`,
      '',
      input.prompt && input.prompt.trim().length > 0
        ? `任务指令：\n${input.prompt.trim()}`
        : '请直接推进并完成本子话题中的职责，随后汇报结果。'
    ].join('\n');
    const peer: PeerSessionRecord = {
      profileId,
      chatId,
      runtimeId: session.state.runtimeId,
      roleKind,
      readOnly,
      status: 'running',
      dispatchSeq: seq,
      lastPrompt: defaultPrompt,
      lastDispatchedAt: now,
      createdAt: existingPeer?.createdAt ?? previousPeer?.createdAt ?? now,
      updatedAt: now
    };
    await registerOrUpdatePeerSeat(
      space,
      run,
      subtopic.subtopicId,
      profileId,
      peer,
      session.state
    );
    subtopic.sessions[profileId] = peer;
    subtopic.updatedAt = now;
    if (
      demand.status === 'awaiting_plan' ||
      demand.status === 'memo' ||
      demand.status === 'awaiting_merge'
    ) {
      demand.status = 'in_progress';
      demand.archivedAt = null;
      demand.completedAt = null;
    }
    demand.updatedAt = now;
    space.updatedAt = now;
    saveIndex();
    notifyTaskSpaceUiChanged(space);
    void runPeerTurn({
      spaceId: space.spaceId,
      demandId: demand.demandId,
      subtopicId: subtopic.subtopicId,
      profileId,
      chatId,
      promptText: defaultPrompt,
      seq,
      run,
      seatId: peerSeatIdFor(subtopic.subtopicId, profileId),
      dispatchWorkspaceLease
    });
    return {
      dispatched: true,
      spaceId: space.spaceId,
      demandId: demand.demandId,
      subtopicId: subtopic.subtopicId,
      profileId,
      chatId,
      dispatchId: chatId,
      sessionId: chatId,
      runtimeId: session.state.runtimeId,
      roleKind,
      readOnly,
      reusedSession,
      branch: subtopic.branch,
      worktreePath: subtopic.worktreePath,
      worktreeCwd: subtopic.worktreePath,
      peer: { ...peer },
      subtopic: enrichSubtopic(subtopic),
      demand: enrichDemand(space, demand.demandId, profiles),
      status: 'running'
    };
    } catch (err) {
      await run.worktrees
        .releaseWorkspace(dispatchWorkspaceLease.leaseId, { removeWorktree: false })
        .catch(() => {});
      throw err;
    }
  };

  const recordPeerAsk = async (
    space: StoredTaskSpace,
    demand: DemandRecord,
    subtopic: SubtopicRecord,
    peer: PeerSessionRecord,
    input: { readonly question: string; readonly options: readonly string[] }
  ): Promise<Record<string, unknown>> => {
    const now = new Date().toISOString();
    const askId = `ask_${randomUUID()}`;
    const ask: WorkerAskRecord = {
      askId,
      subtopicId: subtopic.subtopicId,
      chatId: peer.chatId,
      profileId: peer.profileId,
      question: input.question,
      options: [...input.options],
      status: 'pending',
      reply: null,
      createdAt: now,
      answeredAt: null
    };
    space.workerAsks[askId] = ask;
    const updatedPeer: PeerSessionRecord = {
      ...peer,
      status: 'ask',
      question: input.question,
      options: [...input.options],
      askId,
      summary: input.question,
      receiptQueuedSeq: peer.dispatchSeq,
      updatedAt: now
    };
    subtopic.sessions[peer.profileId] = updatedPeer;
    subtopic.updatedAt = now;
    demand.updatedAt = now;
    space.updatedAt = now;
    saveIndex();
    const receipt = await enqueueReceipt(space, demand, subtopic, updatedPeer, {
      status: 'ask',
      summary: input.question,
      question: input.question,
      options: input.options
    });
    await syncOpenL3DemandGate(space, demand.demandId, 'worker_ask', {
      question: input.question,
      options: input.options,
      requestedBySeatId: peerSeatIdFor(subtopic.subtopicId, peer.profileId),
      askId
    });
    notifyTaskSpaceUiChanged(space);
    return {
      ok: true,
      askId,
      status: 'ask',
      question: input.question,
      options: [...input.options],
      chatId: peer.chatId,
      profileId: peer.profileId,
      subtopicId: subtopic.subtopicId,
      demandId: demand.demandId,
      spaceId: space.spaceId,
      receipt
    };
  };

  const recordPeerReport = async (
    space: StoredTaskSpace,
    demand: DemandRecord,
    subtopic: SubtopicRecord,
    peer: PeerSessionRecord,
    input: {
      readonly rawStatus: string;
      readonly summary: string;
      readonly commit?: string | null;
      readonly question?: string;
      readonly options?: readonly string[];
    }
  ): Promise<Record<string, unknown>> => {
    const now = new Date().toISOString();
    const lower = input.rawStatus.trim().toLowerCase();
    const normalizedStatus: PeerStatus =
      lower === 'failed' || lower === 'error' || lower === 'fail'
        ? 'failed'
        : lower === 'ask' || lower === 'question' || lower === 'needs_input'
          ? 'ask'
          : 'completed';
    const gitStats = await computePeerGitStats(space, subtopic);
    const commit = input.commit?.trim() || gitStats.commit;
    const summaryText = input.summary.trim().slice(0, 4000) || `已汇报状态：${input.rawStatus}`;
    const updatedPeer: PeerSessionRecord = {
      ...peer,
      status: normalizedStatus,
      reportedStatus: input.rawStatus.trim(),
      summary: summaryText,
      lastCompletedAt: now,
      updatedAt: now,
      commit,
      diff: gitStats.diff,
      receiptQueuedSeq: peer.dispatchSeq
    };
    if (normalizedStatus === 'ask' && input.question) {
      updatedPeer.question = input.question;
      updatedPeer.options = [...(input.options ?? [])];
    }
    subtopic.sessions[peer.profileId] = updatedPeer;
    subtopic.updatedAt = now;
    demand.updatedAt = now;
    space.updatedAt = now;
    await applyVerifierCompletion(space, demand, subtopic, updatedPeer);
    saveIndex();
    const receipt = await enqueueReceipt(space, demand, subtopic, updatedPeer, {
      status: normalizedStatus === 'completed' ? (input.rawStatus.trim() || 'completed') : normalizedStatus,
      summary: summaryText,
      ...(updatedPeer.question !== undefined ? { question: updatedPeer.question } : {}),
      ...(updatedPeer.options !== undefined ? { options: updatedPeer.options } : {}),
      commit,
      diff: gitStats.diff
    });
    notifyTaskSpaceUiChanged(space);
    return {
      ok: true,
      reported: true,
      status: normalizedStatus,
      reportedStatus: input.rawStatus.trim(),
      summary: summaryText,
      commit,
      diff: gitStats.diff,
      chatId: peer.chatId,
      profileId: peer.profileId,
      subtopicId: subtopic.subtopicId,
      demandId: demand.demandId,
      spaceId: space.spaceId,
      peer: { ...updatedPeer },
      receipt
    };
  };

  const dispatchToSubtopicInternal = async (
    space: StoredTaskSpace,
    subtopic: SubtopicRecord,
    input: {
      readonly profileId: string;
      readonly prompt?: string;
      readonly runtimeId?: string;
      readonly model?: string;
      readonly fresh?: boolean;
    }
  ): Promise<Record<string, unknown>> => {
    const demand = getDemandOrThrow(space, subtopic.demandId);
    return dispatchPeerToSubtopic(space, demand, subtopic, input);
  };

  const resolveGateInternal = async (
    space: StoredTaskSpace,
    demandId: string,
    body: Record<string, unknown>
  ): Promise<Record<string, unknown>> => {
    const demand = getDemandOrThrow(space, demandId);
    if (demand.status === 'archived') {
      throw conflict('Archived demand is read-only', 'demand_archived');
    }
    const rawDecisionSource =
      body.decision ?? body.action ?? body.gateDecision ?? body.result;
    const decisionRaw =
      typeof rawDecisionSource === 'string' ? rawDecisionSource.trim().toLowerCase() : '';
    const rawStatus = typeof body.status === 'string' ? body.status.trim().toLowerCase() : '';
    const now = new Date().toISOString();

    if (demand.status === 'awaiting_plan') {
      const rejected =
        rawStatus === 'rejected' ||
        body.rejected === true ||
        body.approved === false ||
        decisionRaw === 'reject' ||
        decisionRaw === 'rejected' ||
        decisionRaw === 'rework' ||
        decisionRaw === 'return';
      if (rejected) {
        demand.status = 'in_progress';
        demand.updatedAt = now;
        space.updatedAt = now;
        saveIndex();
        const manager = await ensureManagerChat(space);
        const feedback =
          typeof body.feedback === 'string'
            ? body.feedback
            : typeof body.resolution === 'string'
              ? body.resolution
              : typeof body.reason === 'string'
                ? body.reason
                : '人类退回了实施方案，请调整后重新提交。';
        await syncResolveL3DemandGates(space, demandId, ['awaiting_plan'], feedback);
        await sendManagerPrompt(
          space,
          `${buildManagerDemandPrompt(space, demand, manager.chatId, 'plan_rejected')}\n退回意见：${feedback}`,
          { queueIfBusy: true }
        );
        notifyTaskSpaceUiChanged(space);
        return {
          demand: enrichDemand(space, demandId, profiles),
          demandId,
          approved: false,
          decision: 'rework',
          status: demand.status,
          spaceId: space.spaceId
        };
      }
      const rawIds =
        body.approvedProposalIds ??
        body.approveProposalIds ??
        body.selectedProposalIds ??
        body.proposalIds ??
        body.proposedRoleIds ??
        body.approvedProposals;
      let selectedIds: string[] | null = null;
      if (Array.isArray(rawIds)) {
        selectedIds = rawIds
          .map((entry) =>
            typeof entry === 'string'
              ? entry
              : typeof entry === 'object' && entry !== null
                ? String((entry as Record<string, unknown>).proposalId ?? '')
                : ''
          )
          .filter((entry) => entry.length > 0);
      } else if (body.approveProposedRoles === true || body.approveAllProposedRoles === true) {
        selectedIds = Object.values(space.proposals)
          .filter((proposal) => proposal.demandId === demandId && proposal.status === 'pending')
          .map((proposal) => proposal.proposalId);
      }
      const approvedProposals: RoleProposal[] = [];
      if (selectedIds !== null) {
        for (const proposalId of selectedIds) {
          const proposal = space.proposals[proposalId];
          if (!proposal || proposal.status !== 'pending') continue;
          approveProposal(space, proposal);
          approvedProposals.push({ ...proposal });
        }
      }
      demand.status = 'in_progress';
      demand.updatedAt = now;
      space.updatedAt = now;
      saveIndex();
      await syncResolveL3DemandGates(space, demandId, ['awaiting_plan'], 'approved');
      const manager = await ensureManagerChat(space);
      await sendManagerPrompt(
        space,
        buildManagerDemandPrompt(space, demand, manager.chatId, 'plan_approved'),
        { queueIfBusy: true }
      );
      notifyTaskSpaceUiChanged(space);
      return {
        demand: enrichDemand(space, demandId, profiles),
        demandId,
        approved: true,
        decision: 'approve',
        status: demand.status,
        approvedProposals,
        spaceId: space.spaceId
      };
    }

    if (demand.status === 'awaiting_merge') {
      const archiveOnly =
        body.archiveOnly === true ||
        body.archive === true ||
        (body.merge === false &&
          rawStatus !== 'rejected' &&
          body.rejected !== true &&
          decisionRaw !== 'reject' &&
          decisionRaw !== 'rejected' &&
          decisionRaw !== 'rework') ||
        decisionRaw === 'archive' ||
        decisionRaw === 'archive_only' ||
        decisionRaw === 'archive_branch';
      const rework =
        !archiveOnly &&
        (rawStatus === 'rejected' ||
          body.rejected === true ||
          body.approved === false ||
          decisionRaw === 'reject' ||
          decisionRaw === 'rejected' ||
          decisionRaw === 'rework' ||
          decisionRaw === 'return');
      const targetSubtopicId =
        typeof body.subtopicId === 'string' && body.subtopicId.trim().length > 0
          ? body.subtopicId.trim()
          : null;
      const allSubtopics = collectDemandSubtopics(space, demandId);
      const targets = targetSubtopicId
        ? [getSubtopicOrThrow(space, targetSubtopicId)]
        : allSubtopics.filter(
            (subtopic) => subtopic.status !== 'merged' && subtopic.status !== 'archived'
          );
      if (rework) {
        for (const subtopic of targets) {
          const run = await ensureRun(space);
          const anchor = await ensureSubtopicAnchorLease(space, run, subtopic);
          if (
            anchor.status !== 'active' ||
            subtopic.worktreeRemoved ||
            !fs.existsSync(path.join(subtopic.worktreePath, '.git'))
          ) {
            try {
              const reattached = await run.worktrees.reattachWorkspace(anchor.leaseId);
              subtopic.worktreePath = reattached.lease.cwd;
              subtopic.worktreeRemoved = false;
            } catch (err) {
              throw conflict(
                err instanceof Error ? err.message : 'Unable to reattach worktree',
                'worktree_error'
              );
            }
          }
          subtopic.status = 'active';
          subtopic.updatedAt = now;
        }
        demand.status = 'in_progress';
        demand.updatedAt = now;
        space.updatedAt = now;
        saveIndex();
        const manager = await ensureManagerChat(space);
        const feedback =
          typeof body.feedback === 'string'
            ? body.feedback
            : typeof body.resolution === 'string'
              ? body.resolution
              : typeof body.reason === 'string'
                ? body.reason
                : '人类要求退回返工，请安排修复后重新验证。';
        await syncResolveL3DemandGates(space, demandId, ['awaiting_merge'], feedback);
        await sendManagerPrompt(
          space,
          `${buildManagerDemandPrompt(space, demand, manager.chatId, 'rework')}\n返工意见：${feedback}`,
          { queueIfBusy: true }
        );
        notifyTaskSpaceUiChanged(space);
        return {
          demand: enrichDemand(space, demandId, profiles),
          demandId,
          approved: false,
          decision: 'rework',
          status: demand.status,
          reworkedSubtopicIds: targets.map((entry) => entry.subtopicId),
          spaceId: space.spaceId
        };
      }
      const mergedSubtopicIds: string[] = [];
      const archivedSubtopicIds: string[] = [];
      const mergeResults: Array<Record<string, unknown>> = [];
      for (const subtopic of targets) {
        const mode =
          archiveOnly || space.conventions.branchPolicy === 'isolated_no_merge'
            ? 'archive'
            : 'merge';
        const finalized = await finalizeSubtopic(space, subtopic, mode);
        if (!finalized.ok) {
          saveIndex();
          throw conflict(finalized.error ?? 'Merge failed', 'merge_conflict');
        }
        if (finalized.merged) mergedSubtopicIds.push(subtopic.subtopicId);
        else archivedSubtopicIds.push(subtopic.subtopicId);
        mergeResults.push({
          subtopicId: subtopic.subtopicId,
          branch: subtopic.branch,
          merged: finalized.merged,
          mergeCommit: subtopic.mergeCommit
        });
      }
      if (archiveOnly) {
        demand.status = 'archived';
        demand.archivedAt = now;
      } else {
        demand.status = 'done';
        demand.completedAt = now;
        demand.archivedAt = null;
      }
      demand.updatedAt = now;
      space.updatedAt = now;
      archiveEphemeralForDemand(space, demand);
      saveIndex();
      await syncResolveL3DemandGates(
        space,
        demandId,
        ['awaiting_merge'],
        archiveOnly ? 'archive_only' : 'approved'
      );
      notifyTaskSpaceUiChanged(space);
      return {
        demand: enrichDemand(space, demandId, profiles),
        demandId,
        approved: true,
        decision: archiveOnly ? 'archive_only' : 'merge',
        status: demand.status,
        mergedSubtopicIds,
        archivedSubtopicIds,
        mergeResults,
        spaceId: space.spaceId
      };
    }

    const asks = collectDemandAsks(space, demandId).filter((ask) => ask.status === 'pending');
    const askedId =
      typeof body.askId === 'string' && body.askId.trim().length > 0
        ? body.askId.trim()
        : null;
    const pendingAsk = askedId
      ? asks.find((ask) => ask.askId === askedId) ?? null
      : asks[0] ?? null;
    if (!pendingAsk) {
      throw conflict('Demand has no open gate or pending worker question', 'demand_gate_not_open');
    }
    const replyRaw = body.reply ?? body.answer ?? body.message ?? body.resolution;
    if (typeof replyRaw !== 'string' || replyRaw.trim().length === 0) {
      throw badRequest('reply must be a non-empty string');
    }
    const subtopic = getSubtopicOrThrow(space, pendingAsk.subtopicId);
    const peer = subtopic.sessions[pendingAsk.profileId];
    if (!peer) {
      throw notFound('Worker session for question was not found', 'subtopic_session_not_found');
    }
    pendingAsk.status = 'answered';
    pendingAsk.reply = replyRaw.trim();
    pendingAsk.answeredAt = now;
    space.workerAsks[pendingAsk.askId] = pendingAsk;
    demand.updatedAt = now;
    space.updatedAt = now;
    saveIndex();
    const dispatched = await dispatchPeerToSubtopic(space, demand, subtopic, {
      profileId: pendingAsk.profileId,
      prompt: `人类回复了你的提问（${pendingAsk.askId}）：${replyRaw.trim()}\n请基于此继续推进。`
    });
    await syncResolveL3DemandGates(space, demandId, ['worker_ask'], replyRaw.trim(), {
      askId: pendingAsk.askId
    });
    notifyTaskSpaceUiChanged(space);
    return {
      demand: enrichDemand(space, demandId, profiles),
      demandId,
      replied: true,
      decision: 'reply',
      status: demand.status,
      askId: pendingAsk.askId,
      reply: pendingAsk.reply,
      dispatched,
      spaceId: space.spaceId
    };
  };

  const recallSubtopicInternal = async (
    space: StoredTaskSpace,
    subtopic: SubtopicRecord,
    input: { readonly profileId: string; readonly prompt?: string }
  ): Promise<Record<string, unknown>> => {
    const demand = getDemandOrThrow(space, subtopic.demandId);
    const profileId = input.profileId.trim();
    if (profileId.length === 0) throw badRequest('profileId must be a non-empty string');
    const peer = subtopic.sessions[profileId];
    if (!peer) {
      throw notFound(
        `No original session recorded for role ${profileId} in subtopic ${subtopic.subtopicId}`,
        'subtopic_session_not_found'
      );
    }
    if (!profiles.getProfile(profileId)) {
      throw notFound(`Profile not found: ${profileId}`, 'profile_not_found');
    }
    const now = new Date().toISOString();
    const run = await ensureRun(space);
    const anchor = await ensureSubtopicAnchorLease(space, run, subtopic);
    if (
      anchor.status !== 'active' ||
      subtopic.worktreeRemoved ||
      !fs.existsSync(path.join(subtopic.worktreePath, '.git'))
    ) {
      try {
        const reattached = await run.worktrees.reattachWorkspace(anchor.leaseId);
        subtopic.worktreePath = reattached.lease.cwd;
        subtopic.worktreeRemoved = false;
      } catch (err) {
        throw conflict(
          err instanceof Error ? err.message : 'Unable to reattach worktree',
          'worktree_error'
        );
      }
    }
    subtopic.status = 'active';
    subtopic.archivedAt = null;
    subtopic.mergedAt = null;
    subtopic.mergeCommit = null;
    subtopic.updatedAt = now;
    demand.status = 'in_progress';
    demand.archivedAt = null;
    demand.completedAt = null;
    demand.updatedAt = now;
    space.updatedAt = now;
    roleMetadataStore.unarchiveEphemeralForDemand(demand.demandId);
    saveIndex();
    const dispatchResult = await dispatchPeerToSubtopic(space, demand, subtopic, {
      profileId,
      ...(input.prompt !== undefined && input.prompt.trim().length > 0
        ? {
            prompt: `人类已通过一键捞回返工恢复分支 ${subtopic.branch} 与原会话，请继续处理。\n${input.prompt.trim()}`
          }
        : {
            prompt: `人类已通过一键捞回返工恢复分支 ${subtopic.branch}，请继续返工并汇报结果。`
          })
    });
    const updatedDemand = enrichDemand(space, demand.demandId, profiles);
    return {
      ...dispatchResult,
      recalled: true,
      chatId: peer.chatId,
      sessionId: peer.chatId,
      profileId,
      branch: subtopic.branch,
      worktreePath: subtopic.worktreePath,
      demand: updatedDemand,
      demandId: demand.demandId,
      subtopicId: subtopic.subtopicId
    };
  };

  const createRoleInternal = async (
    caller: CallerContext,
    payload: Record<string, unknown>
  ): Promise<Record<string, unknown>> => {
    requireTopLevelManager(caller, 'studio role-create');
    const readStr = (...keys: string[]): string | undefined => {
      for (const key of keys) {
        const value = payload[key];
        if (typeof value === 'string' && value.trim().length > 0) return value.trim();
      }
      return undefined;
    };
    const profileId = readStr('profileId', 'id', 'slug', 'roleId') ?? `role-${randomUUID().slice(0, 8)}`;
    const name = readStr('name', 'title') ?? profileId;
    const description = readStr('description', 'summary') ?? name;
    const avatar = readStr('avatar') ?? 'pixel:researcher';
    const appendSystemPrompt = readStr('appendSystemPrompt', 'prompt', 'instructions');
    const systemPrompt = readStr('systemPrompt');
    const preferredRuntimeId = readStr('preferredRuntimeId', 'runtimeId', 'runtime');
    const permissionsRaw = payload.permissions ?? payload.permission;
    let permissions: PermissionPolicy | undefined;
    if (typeof permissionsRaw === 'string') {
      if (permissionsRaw === 'read-only' || permissionsRaw === 'readonly') {
        permissions = { mode: 'read-only' };
      } else if (permissionsRaw === 'full-access' || permissionsRaw === 'full') {
        permissions = { mode: 'full-access' };
      } else if (permissionsRaw === 'inherit') {
        permissions = { mode: 'inherit' };
      } else {
        throw badRequest('permission must be read-only, full-access, or inherit');
      }
    } else if (
      typeof permissionsRaw === 'object' &&
      permissionsRaw !== null &&
      !Array.isArray(permissionsRaw)
    ) {
      permissions = permissionsRaw as PermissionPolicy;
    }
    const readStringList = (...keys: string[]): string[] | undefined => {
      for (const key of keys) {
        const value = payload[key];
        if (Array.isArray(value)) {
          return value.filter((entry): entry is string => typeof entry === 'string');
        }
        if (typeof value === 'string' && value.trim().length > 0) {
          return value
            .split(',')
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0);
        }
      }
      return undefined;
    };
    const skillSlugs = readStringList('skillSlugs', 'skills') ?? [];
    const mcpServerNames = readStringList('mcpServerNames', 'mcps') ?? [];
    const ephemeralDemandId = readStr('ephemeralDemandId', 'ephemeralDemand');
    let space: StoredTaskSpace | null = null;
    let demand: DemandRecord | null = null;
    if (ephemeralDemandId) {
      space = await resolveSpaceForCli(caller, payload);
      demand = getDemandOrThrow(space, ephemeralDemandId);
      if (demand.status === 'archived' || demand.status === 'done') {
        throw conflict('Cannot create an ephemeral role for a closed demand', 'demand_not_active');
      }
    }
    const profile = profiles.upsertProfile({
      id: profileId,
      name,
      description,
      avatar,
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      ...(appendSystemPrompt !== undefined ? { appendSystemPrompt } : {}),
      skillSlugs,
      mcpServerNames,
      ...(permissions !== undefined ? { permissions } : {}),
      ...(preferredRuntimeId !== undefined ? { preferredRuntimeId } : {})
    });
    let roleMetadata = roleMetadataStore.get(profileId);
    if (space && demand) {
      roleMetadataStore.setEphemeral(profileId, {
        demandId: demand.demandId,
        demandTitle: demand.title,
        spaceId: space.spaceId,
        archived: false
      });
      roleMetadata = roleMetadataStore.get(profileId);
      if (!demand.ephemeralProfileIds.includes(profileId)) {
        demand.ephemeralProfileIds.push(profileId);
        demand.updatedAt = new Date().toISOString();
        space.updatedAt = new Date().toISOString();
        saveIndex();
      }
    } else {
      roleMetadata = roleMetadataStore.get(profileId);
    }
    return {
      role: profile,
      profile,
      profileId: profile.id,
      ephemeral: Boolean(ephemeralDemandId),
      roleMetadata,
      demandId: demand?.demandId ?? null,
      spaceId: space?.spaceId ?? null
    };
  };

  const bindManagerChatToSpace = (space: StoredTaskSpace, caller: CallerContext): void => {
    if (!caller.isTopLevelManager || caller.metadata.unbound || space.agentPool.managerChatId) return;
    const callerCwd = caller.state.cwd ? canonicalPath(caller.state.cwd) : null;
    if (!callerCwd || canonicalPath(space.projectPath) !== callerCwd) return;
    const now = new Date().toISOString();
    space.agentPool.managerChatId = caller.chatId;
    space.agentPool.managerProfileId = caller.profileId;
    space.agentPool.updatedAt = now;
    space.updatedAt = now;
    chatMetadataStore.upsert(caller.chatId, {
      spaceId: space.spaceId,
      repoRoot: space.projectPath,
      roleKind: 'manager'
    });
    caller.metadata.spaceId = space.spaceId;
    caller.metadata.repoRoot = space.projectPath;
    caller.metadata.roleKind = 'manager';
    saveIndex();
    notifyTaskSpaceUiChanged(space);
  };

  const resolveSpaceForCli = async (
    caller: CallerContext,
    payload: Record<string, unknown>
  ): Promise<StoredTaskSpace> => {
    const readString = (...keys: string[]): string | undefined => {
      for (const key of keys) {
        const value = payload[key];
        if (typeof value === 'string' && value.trim().length > 0) return value.trim();
      }
      return undefined;
    };
    const finalize = (space: StoredTaskSpace): StoredTaskSpace => {
      bindManagerChatToSpace(space, caller);
      return space;
    };
    const explicitSpaceId = readString('spaceId', 'space', 'space-id', 'space_id');
    if (explicitSpaceId) return finalize(getSpaceOrThrow(explicitSpaceId));
    if (caller.metadata.spaceId) {
      const boundSpace = spaces[caller.metadata.spaceId];
      if (boundSpace) return finalize(boundSpace);
    }
    const cwdRaw = readString('cwd', 'worktreePath');
    if (cwdRaw) {
      const cwd = canonicalPath(cwdRaw);
      const matches = Object.values(spaces).filter((space) => {
        if (canonicalPath(space.projectPath) === cwd) return true;
        return Object.values(space.subtopics).some(
          (subtopic) => canonicalPath(subtopic.worktreePath) === cwd
        );
      });
      if (matches.length === 1) return finalize(matches[0]!);
      if (matches.length > 1) {
        const byManager = matches.find((space) => space.agentPool.managerChatId === caller.chatId);
        return finalize(byManager ?? matches[0]!);
      }
    }
    if (caller.metadata.worktreePath) {
      const cwd = canonicalPath(caller.metadata.worktreePath);
      for (const space of Object.values(spaces)) {
        if (
          Object.values(space.subtopics).some(
            (subtopic) => canonicalPath(subtopic.worktreePath) === cwd
          )
        ) {
          return finalize(space);
        }
      }
    }
    if (caller.metadata.repoRoot) {
      const repoRoot = canonicalPath(caller.metadata.repoRoot!);
      const matches = Object.values(spaces).filter(
        (space) => canonicalPath(space.projectPath) === repoRoot
      );
      if (matches.length > 0) return finalize(matches[0]!);
    }
    if (Object.keys(spaces).length === 1) {
      const onlySpace = Object.values(spaces)[0]!;
      const callerCwd = caller.state.cwd ? canonicalPath(caller.state.cwd) : null;
      const matchesOnlySpace =
        callerCwd !== null &&
        (canonicalPath(onlySpace.projectPath) === callerCwd ||
          Object.values(onlySpace.subtopics).some(
            (subtopic) => canonicalPath(subtopic.worktreePath) === callerCwd
          ));
      if (caller.metadata.unbound || matchesOnlySpace) return finalize(onlySpace);
    }
    if (
      caller.isTopLevelManager &&
      !caller.metadata.unbound &&
      caller.state.cwd &&
      fs.existsSync(caller.state.cwd)
    ) {
      const initialized = await resolveUiSpace(caller.state.cwd);
      bindManagerChatToSpace(initialized, caller);
      return initialized;
    }
    throw badRequest('spaceId is required', 'space_id_required');
  };

  const resolveCaller = async (
    payload: Record<string, unknown>,
    optionsForCaller: { readonly required?: boolean } = {}
  ): Promise<CallerContext | null> => {
    const ws = requireWorkspace();
    const readString = (...keys: string[]): string | undefined => {
      for (const key of keys) {
        const value = payload[key];
        if (typeof value === 'string' && value.trim().length > 0) return value.trim();
      }
      return undefined;
    };
    let chatId = readString('asChatId', 'as_chat_id', 'asChat', 'as_chat', 'chatId', 'chat');
    if (!chatId) {
      const cwdRaw = readString('cwd', 'worktreePath', 'worktree_path') ?? process.cwd();
      const cwd = canonicalPath(cwdRaw);
      const metadataList = chatMetadataStore.list();
      const worktreeMatches = metadataList.filter((metadata) => {
        if (!metadata.worktreePath) return false;
        const wt = canonicalPath(metadata.worktreePath);
        return cwd === wt || cwd.startsWith(`${wt}${path.sep}`);
      });
      if (worktreeMatches.length > 0) {
        worktreeMatches.sort((a, b) => {
          const aRunning = runtimeStatus.isRunning(a.sessionId) ? 1 : 0;
          const bRunning = runtimeStatus.isRunning(b.sessionId) ? 1 : 0;
          if (aRunning !== bRunning) return bRunning - aRunning;
          return b.updatedAt.localeCompare(a.updatedAt);
        });
        chatId = worktreeMatches[0]!.sessionId;
      } else {
        const managerCandidates = new Set<string>();
        for (const space of Object.values(spaces)) {
          if (canonicalPath(space.projectPath) !== cwd) continue;
          if (space.agentPool.managerChatId) managerCandidates.add(space.agentPool.managerChatId);
        }
        if (managerCandidates.size === 1) {
          chatId = [...managerCandidates][0]!;
        } else if (managerCandidates.size === 0) {
          // Fallback: a manager-profile chat already bound to this project directory
          // via POST /api/chats before open-manager linked agentPool.managerChatId.
          const sessions = await ws.listSessions();
          const managerStates = sessions.filter(
            (state) =>
              canonicalPath(state.cwd) === cwd &&
              state.profileId !== undefined &&
              roleMetadataStore.get(state.profileId).studioAuthority === true
          );
          if (managerStates.length === 1) {
            chatId = managerStates[0]!.sessionId;
          }
        }
      }
    }
    if (!chatId) {
      if (optionsForCaller.required !== false) {
        throw new HttpError(
          401,
          'caller_not_identified',
          'Unable to identify caller chat from --as-chat, SIDERA_CHAT_ID, or cwd'
        );
      }
      return null;
    }
    const state = await ws.sessionStore.loadSessionState(chatId);
    if (!state) {
      throw notFound(`Caller chat session not found: ${chatId}`, 'caller_chat_not_found');
    }
    let metadata = chatMetadataStore.get(chatId);
    if (!metadata) {
      metadata = chatMetadataStore.ensureDefault(chatId, { workspaceCwd: state.cwd });
    }
    const profileId = state.profileId ?? 'assistant';
    const profile = profiles.getProfile(profileId);
    const studioAuthority = roleMetadataStore.get(profileId).studioAuthority === true;
    const isTopLevelManager =
      studioAuthority &&
      !metadata.parentChatId &&
      !metadata.subtopicId &&
      metadata.roleKind !== 'worker' &&
      metadata.roleKind !== 'reviewer' &&
      metadata.roleKind !== 'verifier';
    return {
      chatId,
      state,
      metadata,
      profileId,
      profile,
      studioAuthority,
      isTopLevelManager,
      roleKind: metadata.roleKind
    };
  };

  const requireTopLevelManager = (caller: CallerContext, action: string): void => {
    if (!caller.studioAuthority || !caller.isTopLevelManager) {
      if (caller.metadata.parentChatId || caller.metadata.subtopicId) {
        throw forbidden(
          `Subtopic peer sessions cannot perform recursive orchestration: ${action}`,
          'recursive_dispatch_forbidden'
        );
      }
      throw forbidden(
        `Top-level studio authority is required for ${action}`,
        'authority_denied'
      );
    }
  };

  const resolveSubtopicForCli = (
    space: StoredTaskSpace,
    caller: CallerContext,
    payload: Record<string, unknown>
  ): SubtopicRecord => {
    const readString = (...keys: string[]): string | undefined => {
      for (const key of keys) {
        const value = payload[key];
        if (typeof value === 'string' && value.trim().length > 0) return value.trim();
      }
      return undefined;
    };
    const explicit = readString('subtopicId', 'subtopic', 'subtopic-id', 'subtopic_id');
    if (explicit) {
      const byId = space.subtopics[explicit];
      if (byId) return byId;
      const byBranch = Object.values(space.subtopics).find((subtopic) => subtopic.branch === explicit);
      if (byBranch) return byBranch;
      throw notFound(`Subtopic not found: ${explicit}`, 'subtopic_not_found');
    }
    if (caller.metadata.subtopicId) {
      const byCaller = space.subtopics[caller.metadata.subtopicId];
      if (byCaller) return byCaller;
    }
    const branch = readString('branch');
    if (branch) {
      const byBranch = Object.values(space.subtopics).find((subtopic) => subtopic.branch === branch);
      if (byBranch) return byBranch;
    }
    const worktree = readString('worktreePath', 'worktree', 'cwd');
    if (worktree) {
      const byWorktree = Object.values(space.subtopics).find(
        (subtopic) => path.resolve(subtopic.worktreePath) === path.resolve(worktree)
      );
      if (byWorktree) return byWorktree;
    }
    const demandId = readString('demandId', 'demand');
    if (demandId) {
      const subtopics = collectDemandSubtopics(space, demandId).filter(
        (subtopic) => subtopic.status !== 'merged' && subtopic.status !== 'archived'
      );
      if (subtopics.length > 0) return subtopics[subtopics.length - 1]!;
    }
    throw badRequest('subtopicId is required', 'subtopic_id_required');
  };

  const resolvePeerForCli = (
    space: StoredTaskSpace,
    subtopic: SubtopicRecord,
    caller: CallerContext,
    payload: Record<string, unknown>,
    optionsForPeer: { readonly allowManagerTarget?: boolean }
  ): PeerSessionRecord => {
    const direct = Object.values(subtopic.sessions).find(
      (peer) => peer.chatId === caller.chatId
    );
    if (direct) return direct;
    const profileTargetRaw =
      payload.profileId ?? payload.profile ?? payload.role;
    if (
      optionsForPeer.allowManagerTarget !== false &&
      caller.isTopLevelManager &&
      typeof profileTargetRaw === 'string' &&
      profileTargetRaw.trim().length > 0
    ) {
      const resolvedProfile = resolveProfileByIdOrName(profileTargetRaw);
      const target =
        (resolvedProfile ? subtopic.sessions[resolvedProfile.id] : undefined) ??
        subtopic.sessions[profileTargetRaw.trim()];
      if (target) return target;
    }
    if (caller.isTopLevelManager) {
      const chatTarget = payload.chatId ?? payload.chat;
      if (typeof chatTarget === 'string' && chatTarget.trim().length > 0) {
        const target = Object.values(subtopic.sessions).find(
          (peer) => peer.chatId === chatTarget.trim()
        );
        if (target) return target;
      }
    }
    throw forbidden(
      'Caller is not a peer session assigned to this subtopic',
      'not_subtopic_peer'
    );
  };

  const collectBranchChatsInternal = async (input: {
    readonly project?: unknown;
    readonly branch: string;
    readonly subtopic?: string | null;
    readonly chatIds?: unknown;
    readonly profileId?: string | null;
  }): Promise<{
    readonly space: StoredTaskSpace | null;
    readonly subtopic: SubtopicRecord | null;
    readonly chatIds: string[];
    readonly worktreePath: string | null;
  }> => {
    const projectKey =
      typeof input.project === 'string' && input.project.trim().length > 0
        ? canonicalProjectKey(input.project.trim())
        : null;
    let space: StoredTaskSpace | null = null;
    let subtopic: SubtopicRecord | null = null;
    for (const candidate of Object.values(spaces)) {
      if (projectKey && canonicalProjectKey(candidate.projectPath) !== projectKey) continue;
      for (const entry of Object.values(candidate.subtopics)) {
        if (entry.branch !== input.branch) continue;
        if (input.subtopic && entry.title !== input.subtopic) continue;
        space = candidate;
        subtopic = entry;
        break;
      }
      if (subtopic) break;
    }
    const explicitIds = Array.isArray(input.chatIds)
      ? (input.chatIds as unknown[]).filter(
          (entry): entry is string => typeof entry === 'string' && entry.length > 0
        )
      : null;
    const ids = new Set<string>();
    if (explicitIds && explicitIds.length > 0) {
      for (const id of explicitIds) ids.add(id);
    } else {
      for (const metadata of chatMetadataStore.list()) {
        if (metadata.branch !== input.branch) continue;
        if (input.subtopic && metadata.subtopic !== input.subtopic) continue;
        if (projectKey) {
          const repo = metadata.repoRoot ? canonicalProjectKey(metadata.repoRoot) : null;
          const cwd = metadata.workspaceCwd ? canonicalProjectKey(metadata.workspaceCwd) : null;
          if (repo !== projectKey && cwd !== projectKey) continue;
        }
        ids.add(metadata.sessionId);
      }
      if (subtopic) {
        for (const peer of Object.values(subtopic.sessions)) ids.add(peer.chatId);
      }
    }
    const profileRaw = input.profileId?.trim();
    if (profileRaw && profileRaw.length > 0 && !(explicitIds && explicitIds.length > 0)) {
      const resolvedProfile = resolveProfileByIdOrName(profileRaw);
      const targetProfileId = resolvedProfile?.id ?? profileRaw;
      const matched = new Set<string>();
      if (subtopic) {
        for (const peer of Object.values(subtopic.sessions)) {
          if (peer.profileId === targetProfileId) matched.add(peer.chatId);
        }
      }
      for (const metadata of chatMetadataStore.list()) {
        if (metadata.branch !== input.branch) continue;
        if (metadata.baseProfileId === targetProfileId) matched.add(metadata.sessionId);
      }
      ids.clear();
      for (const id of matched) ids.add(id);
    }
    return {
      space,
      subtopic,
      chatIds: [...ids],
      worktreePath: subtopic?.worktreePath ?? null
    };
  };

  const archiveBranchInternal = async (input: {
    readonly project?: unknown;
    readonly branch: string;
    readonly subtopic?: string | null;
    readonly chatIds?: unknown;
    readonly releaseWorktree?: boolean;
  }): Promise<Record<string, unknown>> => {
    const branch = input.branch.trim();
    if (!branch) throw badRequest('branch is required');
    const target = await collectBranchChatsInternal({
      project: input.project,
      branch,
      subtopic: input.subtopic ?? null,
      chatIds: input.chatIds
    });
    const now = new Date().toISOString();
    const archivedChatIds: string[] = [];
    for (const chatId of target.chatIds) {
      const metadata = chatMetadataStore.get(chatId);
      if (!metadata) continue;
      if (!metadata.archived) {
        chatMetadataStore.upsert(chatId, {
          archived: true,
          revision: metadata.revision + 1,
          updatedAt: now
        });
      }
      publishChatEvent(chatId, {
        kind: 'chat_updated',
        sessionId: chatId,
        timestamp: now
      });
      publishUiEvent('chats.changed', { chatId });
      archivedChatIds.push(chatId);
    }
    let worktreeReleased = false;
    let releaseSkipReason: string | undefined;
    if (input.releaseWorktree === true) {
      const subtopic = target.subtopic;
      const worktreePath = target.worktreePath;
      if (subtopic && target.space && worktreePath) {
        const busy =
          Object.values(subtopic.sessions).some((peer) => runtimeStatus.isRunning(peer.chatId)) ||
          [...target.chatIds].some((chatId) => runtimeStatus.isRunning(chatId));
        if (busy) {
          releaseSkipReason = 'worktree_busy';
        } else {
          const run = await ensureRun(target.space);
          const anchor = await ensureSubtopicAnchorLease(target.space, run, subtopic);
          await releaseOtherActiveLeasesOnWorktree(run, subtopic.worktreePath, anchor.leaseId);
          const released = await run.worktrees.releaseWorkspace(anchor.leaseId, {
            removeWorktree: true,
            force: false
          });
          if (released.worktreeFate === 'kept_dirty') {
            releaseSkipReason = 'worktree_dirty';
          } else if (released.worktreeFate === 'removed') {
            worktreeReleased = true;
            subtopic.worktreeRemoved = true;
            subtopic.updatedAt = now;
          } else if (released.worktreeFate === 'kept') {
            releaseSkipReason = 'worktree_busy';
          }
        }
        if (worktreeReleased || releaseSkipReason) {
          target.space.revision += 1;
          target.space.updatedAt = now;
          saveIndex();
        }
      }
    }
    publishUiEvent('task_space.updated', {
      ...(target.space ? { projectKey: canonicalProjectKey(target.space.projectPath) } : {})
    });
    return {
      archivedChatIds,
      worktreeReleased,
      ...(releaseSkipReason ? { releaseSkipReason } : {})
    };
  };

  const recallBranchInternal = async (input: {
    readonly project?: unknown;
    readonly branch: string;
    readonly subtopic?: string | null;
    readonly chatIds?: unknown;
    readonly profileId?: string | null;
    readonly prompt?: string | null;
  }): Promise<Record<string, unknown>> => {
    const branch = input.branch.trim();
    if (!branch) throw badRequest('branch is required');
    const target = await collectBranchChatsInternal({
      project: input.project,
      branch,
      subtopic: input.subtopic ?? null,
      chatIds: input.chatIds,
      profileId: input.profileId ?? null
    });
    if (input.profileId && target.chatIds.length === 0) {
      throw notFound(
        `No recalled peer session found for role ${input.profileId} on branch ${branch}`,
        'subtopic_session_not_found'
      );
    }
    const now = new Date().toISOString();
    let rehydrated = false;
    if (target.subtopic && target.space) {
      const subtopic = target.subtopic;
      const run = await ensureRun(target.space);
      const anchor = await ensureSubtopicAnchorLease(target.space, run, subtopic);
      if (
        anchor.status !== 'active' ||
        subtopic.worktreeRemoved ||
        !fs.existsSync(path.join(subtopic.worktreePath, '.git'))
      ) {
        try {
          const reattached = await run.worktrees.reattachWorkspace(anchor.leaseId);
          rehydrated = reattached.recreated || subtopic.worktreeRemoved;
          subtopic.worktreePath = reattached.lease.cwd;
          subtopic.worktreeRemoved = false;
          subtopic.status = 'active';
          subtopic.archivedAt = null;
          subtopic.updatedAt = now;
        } catch (err) {
          throw conflict(
            err instanceof Error ? err.message : 'Unable to reattach worktree',
            'worktree_error'
          );
        }
      }
      if (target.space.demands[subtopic.demandId]) {
        const demand = target.space.demands[subtopic.demandId]!;
        if (demand.status === 'archived' || demand.status === 'done') {
          demand.status = 'in_progress';
          demand.archivedAt = null;
          demand.completedAt = null;
          demand.updatedAt = now;
          roleMetadataStore.unarchiveEphemeralForDemand(demand.demandId);
        }
      }
      target.space.revision += 1;
      target.space.updatedAt = now;
      saveIndex();
    }
    const recalledChatIds: string[] = [];
    for (const chatId of target.chatIds) {
      const metadata = chatMetadataStore.get(chatId);
      if (!metadata) continue;
      const nextWorktreePath = metadata.worktreePath ?? target.worktreePath ?? null;
      chatMetadataStore.upsert(chatId, {
        archived: false,
        revision: metadata.revision + 1,
        updatedAt: now,
        ...(nextWorktreePath
          ? {
              unbound: false,
              workspaceCwd: nextWorktreePath,
              worktreePath: nextWorktreePath,
              branch: metadata.branch ?? branch,
              repoRoot:
                metadata.repoRoot ??
                (target.space ? canonicalProjectKey(target.space.projectPath) : metadata.repoRoot),
              isWorktree: metadata.isWorktree || target.subtopic !== null
            }
          : {})
      });
      if (nextWorktreePath && workspace) {
        try {
          const state = await workspace.sessionStore.loadSessionState(chatId);
          if (state) {
            await workspace.sessionStore.saveSessionState(chatId, {
              ...state,
              cwd: nextWorktreePath,
              updatedAt: now
            });
          }
        } catch {
          // Best-effort session cwd sync.
        }
      }
      publishChatEvent(chatId, {
        kind: 'chat_updated',
        sessionId: chatId,
        timestamp: now
      });
      publishUiEvent('chats.changed', { chatId });
      recalledChatIds.push(chatId);
    }
    const primaryChatId = recalledChatIds[0] ?? null;
    if (
      recalledChatIds.length === 1 &&
      typeof input.prompt === 'string' &&
      input.prompt.trim().length > 0
    ) {
      try {
        await chatPort?.ensureAttached?.(recalledChatIds[0]!);
        await chatPort?.sendMessage(recalledChatIds[0]!, input.prompt.trim(), {
          deliveryMode: 'send'
        });
      } catch {
        // Prompt wakeup is best effort.
      }
    }
    publishUiEvent('task_space.updated', {
      ...(target.space ? { projectKey: canonicalProjectKey(target.space.projectPath) } : {})
    });
    return {
      recalledChatIds,
      primaryChatId,
      worktreePath: target.worktreePath,
      rehydrated
    };
  };

  const getAgentContext = async (
    caller: CallerContext,
    payload: Record<string, unknown>
  ): Promise<Record<string, unknown>> => {
    let space: StoredTaskSpace | null = null;
    try {
      space = await resolveSpaceForCli(caller, payload);
    } catch {
      space = null;
    }
    if (space) {
      ensureSpaceDetected(space, true);
      syncSpaceAutonomyFromManager(space);
    }
    const demands = space ? listEnrichedDemands(space, profiles) : [];
    const subtopics = space
      ? Object.values(space.subtopics)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
          .map(enrichSubtopic)
      : [];
    const agentPool = space ? publicAgentPool(space) : null;
    return {
      caller: {
        chatId: caller.chatId,
        profileId: caller.profileId,
        roleKind: caller.roleKind,
        studioAuthority: caller.studioAuthority,
        isTopLevelManager: caller.isTopLevelManager,
        parentChatId: caller.metadata.parentChatId,
        spaceId: caller.metadata.spaceId,
        demandId: caller.metadata.demandId,
        subtopicId: caller.metadata.subtopicId,
        branch: caller.metadata.branch,
        worktreePath: caller.metadata.worktreePath,
        cwd: caller.state.cwd
      },
      chatId: caller.chatId,
      profileId: caller.profileId,
      studioAuthority: caller.studioAuthority,
      isTopLevelManager: caller.isTopLevelManager,
      space: space ? publicSpace(space) : null,
      spaceId: space?.spaceId ?? null,
      projectPath: space?.projectPath ?? null,
      conventions: space?.conventions ?? null,
      autonomyMode: space?.autonomyMode ?? null,
      agentPool,
      managerChatId: space?.agentPool.managerChatId ?? null,
      demands,
      subtopics,
      allowedProfileIds: space
        ? space.agentPool.mode === 'all'
          ? profiles.listProfiles().map((profile) => profile.id)
          : [...space.agentPool.allowedProfileIds]
        : [],
      allowedProfiles: profiles.listProfiles().map((profile) => {
        const metadata = roleMetadataStore.get(profile.id);
        return {
          ...profile,
          studioAuthority: metadata.studioAuthority,
          ...(metadata.ephemeral ? { ephemeral: metadata.ephemeral } : { ephemeral: null })
        };
      }),
      cliTokenPresent: false,
      generatedAt: new Date().toISOString()
    };
  };

  const readCliString = (
    payload: Record<string, unknown>,
    ...keys: string[]
  ): string | undefined => {
    for (const key of keys) {
      const value = payload[key];
      if (typeof value === 'string' && value.trim().length > 0) return value.trim();
    }
    return undefined;
  };

  const readCliStringList = (
    payload: Record<string, unknown>,
    ...keys: string[]
  ): string[] | undefined => {
    for (const key of keys) {
      const value = payload[key];
      if (Array.isArray(value)) {
        const strings = value.filter((entry): entry is string => typeof entry === 'string');
        if (strings.length > 0) return strings;
      } else if (typeof value === 'string' && value.trim().length > 0) {
        return value
          .split(',')
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0);
      }
    }
    return undefined;
  };

  const readCliBoolean = (
    payload: Record<string, unknown>,
    keys: readonly string[],
    defaultValue = false
  ): boolean => {
    for (const key of keys) {
      const value = payload[key];
      if (value === undefined) continue;
      if (typeof value === 'boolean') return value;
      if (typeof value === 'string') {
        const lower = value.trim().toLowerCase();
        if (lower === 'true' || lower === '1' || lower === 'yes' || lower === 'on') return true;
        if (lower === 'false' || lower === '0' || lower === 'no' || lower === 'off') return false;
      }
    }
    return defaultValue;
  };

  const latestNonArchivedDemand = (
    space: StoredTaskSpace,
    predicate?: (demand: DemandRecord) => boolean
  ): DemandRecord | null => {
    const demands = Object.values(space.demands)
      .filter((demand) => demand.status !== 'archived' && (!predicate || predicate(demand)))
      .sort((a, b) => (a.updatedAt || a.createdAt).localeCompare(b.updatedAt || b.createdAt));
    return demands.at(-1) ?? null;
  };

  const createActiveDemandForCli = async (
    space: StoredTaskSpace,
    caller: CallerContext,
    input: {
      readonly title?: string;
      readonly goal?: string;
      readonly briefMarkdown?: string;
      readonly titleFallback?: string;
    }
  ): Promise<DemandRecord> => {
    const title = (input.title?.trim() || input.titleFallback?.trim() || '任务推进').trim();
    const created = await createDemandInternal(
      space,
      {
        title,
        ...(input.goal?.trim() ? { goal: input.goal.trim() } : {}),
        ...(input.briefMarkdown?.trim() ? { briefMarkdown: input.briefMarkdown.trim() } : {}),
        destination: 'manager'
      },
      { callerChatId: caller.chatId }
    );
    const demandId = String(created.demandId);
    const demand = getDemandOrThrow(space, demandId);
    if (demand.status === 'awaiting_plan') {
      const now = new Date().toISOString();
      demand.status = 'in_progress';
      demand.updatedAt = now;
      space.updatedAt = now;
      saveIndex();
      notifyTaskSpaceUiChanged(space);
    }
    return demand;
  };

  const handleCli = async (
    route: string,
    payload: Record<string, unknown>
  ): Promise<unknown> => {
    if (route === 'skills/list') {
      const ws = requireWorkspace();
      return { skills: ws.skills.listSkills() };
    }
    if (route === 'skills/get') {
      const ws = requireWorkspace();
      const slug = readCliString(payload, 'slug', 'id', 'name');
      if (!slug) throw badRequest('slug is required');
      const skill = ws.skills.getSkill(slug);
      if (!skill) throw notFound(`Skill not found: ${slug}`, 'skill_not_found');
      let content = '';
      try {
        content = fs.readFileSync(path.join(skill.sourceDir, 'SKILL.md'), 'utf8');
      } catch {
        content = '';
      }
      return { skill, content };
    }
    if (route === 'share/create') {
      if (!options.sharePort) {
        throw conflict('Share service is unavailable', 'share_unavailable');
      }
      let chatId = readCliString(payload, 'chatId', 'sourceChatId', 'sourceChat', 'chat');
      if (!chatId) {
        const caller = await resolveCaller(payload, { required: false });
        chatId = caller?.chatId;
      }
      if (!chatId) throw badRequest('chatId is required');
      const modeRaw = readCliString(payload, 'mode') ?? 'selected_turns';
      const mode = modeRaw === 'summary_and_index' ? 'summary_and_index' : 'selected_turns';
      const targetKindRaw = readCliString(payload, 'targetKind', 'target_kind') ?? 'chat';
      const targetKind = targetKindRaw === 'demand_brief' ? 'demand_brief' : 'chat';
      const deliveryRaw = readCliString(payload, 'deliveryMode', 'delivery_mode') ?? 'stage_draft';
      const deliveryMode = deliveryRaw === 'send_now' ? 'send_now' : 'stage_draft';
      const turnNumbers = readCliStringList(payload, 'turnNumbers', 'turns', 'selectedTurns');
      const parsedTurns = turnNumbers?.map((entry) => Number(entry)).filter((n) => Number.isInteger(n) && n > 0);
      return await options.sharePort.createShare({
        chatId,
        mode,
        ...(parsedTurns && parsedTurns.length > 0 ? { turnNumbers: parsedTurns } : {}),
        targetKind,
        ...(readCliString(payload, 'targetChatId', 'targetChat', 'target_chat') !== undefined
          ? { targetChatId: readCliString(payload, 'targetChatId', 'targetChat', 'target_chat') }
          : {}),
        ...(readCliString(payload, 'targetId', 'target') !== undefined
          ? { targetId: readCliString(payload, 'targetId', 'target') }
          : {}),
        ...(readCliString(payload, 'demandId', 'demand', 'targetDemandId') !== undefined
          ? { demandId: readCliString(payload, 'demandId', 'demand', 'targetDemandId') }
          : {}),
        ...(readCliString(payload, 'spaceId', 'space') !== undefined
          ? { spaceId: readCliString(payload, 'spaceId', 'space') }
          : {}),
        deliveryMode,
        ...(readCliString(payload, 'title') !== undefined
          ? { title: readCliString(payload, 'title') }
          : {}),
        ...(payload.generateSummary === true ? { generateSummary: true } : {})
      });
    }

    const caller = await resolveCaller(payload);
    if (!caller) {
      throw new HttpError(401, 'caller_not_identified', 'Caller could not be identified');
    }

    switch (route) {
      case 'agent-context':
        return getAgentContext(caller, payload);

      case 'task/board': {
        const space = await resolveSpaceForCli(caller, payload);
        const board = await buildUiBoard(space);
        return { ...board, spaceId: space.spaceId };
      }

      case 'task/conventions': {
        const space = await resolveSpaceForCli(caller, payload);
        const mutationKeys = [
          'branchPolicy',
          'baseBranch',
          'branchPrefix',
          'docPaths',
          'protectedPaths',
          'verificationCommands',
          'reviewPolicy',
          'autonomyMode'
        ] as const;
        const hasMutation = mutationKeys.some((key) => payload[key] !== undefined);
        if (hasMutation) {
          requireTopLevelManager(caller, 'task conventions');
          const patch: Record<string, unknown> = {};
          if (payload.branchPolicy !== undefined) patch.branchPolicy = payload.branchPolicy;
          if (payload.baseBranch !== undefined) patch.baseBranch = payload.baseBranch;
          if (payload.branchPrefix !== undefined) patch.branchPrefix = payload.branchPrefix;
          if (payload.reviewPolicy !== undefined) patch.reviewPolicy = payload.reviewPolicy;
          const protectedPaths = readCliStringList(payload, 'protectedPaths', 'protected');
          if (protectedPaths !== undefined) patch.protectedPaths = protectedPaths;
          let verificationCommands: string[] | undefined;
          if (Array.isArray(payload.verificationCommands)) {
            verificationCommands = payload.verificationCommands
              .filter((entry): entry is string => typeof entry === 'string')
              .map((entry) => entry.trim())
              .filter((entry) => entry.length > 0);
          } else if (typeof payload.verificationCommands === 'string') {
            verificationCommands = payload.verificationCommands
              .split(/\r?\n/)
              .map((entry) => entry.trim())
              .filter((entry) => entry.length > 0);
          }
          if (verificationCommands !== undefined) {
            patch.verificationCommands = verificationCommands;
          }
          try {
            space.conventions = applyConventionsPatch(space.conventions, patch);
          } catch (err) {
            throw badRequest(err instanceof Error ? err.message : String(err));
          }
          const docPaths = readCliStringList(payload, 'docPaths', 'docs');
          if (docPaths !== undefined) {
            space.conventions.documents = docPaths;
            space.conventions.detectedDocuments = [...docPaths];
          }
          if (payload.autonomyMode !== undefined) {
            const mode = parseAutonomyModeStrict(payload.autonomyMode);
            space.autonomyMode = mode;
            if (space.agentPool.managerChatId) {
              chatMetadataStore.upsert(space.agentPool.managerChatId, { autonomyMode: mode });
            }
          }
          space.updatedAt = new Date().toISOString();
          saveIndex();
          notifyTaskSpaceUiChanged(space);
        }
        return {
          spaceId: space.spaceId,
          conventions: {
            ...space.conventions,
            docPaths: [...space.conventions.documents],
            autonomyMode: space.autonomyMode
          },
          agentPool: buildUiAgentPool(space)
        };
      }

      case 'task/blackboard': {
        const space = await resolveSpaceForCli(caller, payload);
        const hasWrite =
          payload.set !== undefined ||
          payload.brief !== undefined ||
          payload.briefMarkdown !== undefined ||
          payload.append !== undefined ||
          payload.nextStepText !== undefined ||
          payload.nextStepOwner !== undefined ||
          payload.proposeRole !== undefined ||
          payload.gate !== undefined;
        if (hasWrite) requireTopLevelManager(caller, 'task blackboard');
        const demandRaw = readCliString(payload, 'demandId', 'demand', 'id');
        let demand: DemandRecord;
        if (demandRaw === 'new') {
          requireTopLevelManager(caller, 'task blackboard');
          demand = await createActiveDemandForCli(space, caller, {
            title: readCliString(payload, 'title', 'name'),
            goal: readCliString(payload, 'goal', 'objective'),
            briefMarkdown: readCliString(payload, 'briefMarkdown', 'brief'),
            titleFallback: '任务推进'
          });
        } else if (demandRaw) {
          demand = getDemandOrThrow(space, demandRaw);
        } else {
          const latest = latestNonArchivedDemand(space);
          if (latest) {
            demand = latest;
          } else if (hasWrite) {
            demand = await createActiveDemandForCli(space, caller, {
              title: readCliString(payload, 'title', 'name'),
              goal: readCliString(payload, 'goal', 'objective'),
              titleFallback: '任务推进'
            });
          } else {
            throw notFound('No active demand found', 'demand_not_found');
          }
        }
        const now = new Date().toISOString();
        const briefRaw = readCliString(payload, 'brief', 'briefMarkdown');
        let setText: string | undefined;
        if (typeof payload.set === 'string' && payload.set.trim().length > 0 && payload.set !== 'true') {
          setText = payload.set.trim();
        } else if (payload.set === true || payload.set === 'true') {
          setText = briefRaw;
        }
        if (setText === undefined && briefRaw !== undefined) setText = briefRaw;
        if (setText !== undefined) {
          demand.briefMarkdown = setText;
          demand.updatedAt = now;
        }
        let appendText: string | undefined;
        if (
          typeof payload.append === 'string' &&
          payload.append.trim().length > 0 &&
          payload.append !== 'true'
        ) {
          appendText = payload.append;
        } else if (payload.append === true || payload.append === 'true') {
          appendText = briefRaw;
        }
        if (appendText !== undefined) {
          demand.briefMarkdown = `${demand.briefMarkdown}${demand.briefMarkdown.endsWith('\n') ? '' : '\n'}${appendText}`;
          demand.updatedAt = now;
        }
        if (payload.nextStepText !== undefined || payload.nextStepOwner !== undefined) {
          const extras = space.uiDemandExtras[demand.demandId] ?? { revision: 1 };
          if (payload.nextStepText !== undefined) {
            extras.nextStepText = String(payload.nextStepText);
          }
          if (payload.nextStepOwner !== undefined) {
            extras.nextStepOwner = String(payload.nextStepOwner);
          }
          extras.nextStepUpdatedAt = now;
          space.uiDemandExtras[demand.demandId] = extras;
        }
        if (payload.proposeRole !== undefined) {
          let parsedProposal: Record<string, unknown>;
          if (typeof payload.proposeRole === 'string') {
            try {
              parsedProposal = asRecord(JSON.parse(payload.proposeRole));
            } catch {
              throw badRequest('proposeRole must be valid JSON');
            }
          } else {
            parsedProposal = asRecord(payload.proposeRole);
          }
          const profileId =
            readCliString(parsedProposal, 'profileId', 'id', 'slug') ??
            `role-${randomUUID().slice(0, 8)}`;
          const name = readCliString(parsedProposal, 'name', 'title') ?? profileId;
          const description = readCliString(parsedProposal, 'description', 'summary') ?? name;
          const skillSlugs = readCliStringList(parsedProposal, 'skillSlugs', 'skills');
          const mcpServerNames = readCliStringList(parsedProposal, 'mcpServerNames', 'mcps');
          const avatar = readCliString(parsedProposal, 'avatar');
          const appendSystemPrompt = readCliString(
            parsedProposal,
            'appendSystemPrompt',
            'prompt',
            'instructions'
          );
          const systemPrompt = readCliString(parsedProposal, 'systemPrompt');
          const preferredRuntimeId = readCliString(
            parsedProposal,
            'preferredRuntimeId',
            'runtimeId'
          );
          createProposalInternal(space, {
            demandId: demand.demandId,
            profileId,
            name,
            description,
            ...(avatar !== undefined ? { avatar } : {}),
            ...(appendSystemPrompt !== undefined ? { appendSystemPrompt } : {}),
            ...(systemPrompt !== undefined ? { systemPrompt } : {}),
            ...(preferredRuntimeId !== undefined ? { preferredRuntimeId } : {}),
            ...(skillSlugs !== undefined ? { skillSlugs } : {}),
            ...(mcpServerNames !== undefined ? { mcpServerNames } : {})
          });
        }
        if (payload.gate !== undefined) {
          const gate = readCliString(payload, 'gate')?.toLowerCase();
          if (gate === 'request_plan' || gate === 'request_merge') {
            const planMarkdown = readCliString(payload, 'planMarkdown', 'plan');
            const planSummary = readCliString(payload, 'planSummary');
            await openDemandGateInternal(space, demand.demandId, {
              kind: gate === 'request_plan' ? 'awaiting_plan' : 'awaiting_merge',
              ...(planMarkdown !== undefined ? { planMarkdown } : {}),
              ...(planSummary !== undefined ? { planSummary } : {})
            });
          } else if (gate === 'approve_plan' || gate === 'approve_merge') {
            await resolveGateInternal(space, demand.demandId, { decision: 'approve' });
          } else {
            throw badRequest('gate must be request_plan, request_merge, approve_plan, or approve_merge');
          }
        }
        if (hasWrite) {
          space.updatedAt = now;
          saveIndex();
          notifyTaskSpaceUiChanged(space);
        }
        return {
          spaceId: space.spaceId,
          demandId: demand.demandId,
          status: demand.status,
          briefMarkdown: demand.briefMarkdown
        };
      }

      case 'task/create': {
        requireTopLevelManager(caller, 'task create');
        const space = await resolveSpaceForCli(caller, payload);
        const titleRaw = readCliString(payload, 'title', 'name');
        const goalRaw = readCliString(payload, 'goal', 'objective', 'description');
        const demandRaw = readCliString(payload, 'demandId', 'demand');
        let demand: DemandRecord;
        if (demandRaw === 'new') {
          demand = await createActiveDemandForCli(space, caller, {
            title: titleRaw,
            goal: goalRaw,
            briefMarkdown: readCliString(payload, 'briefMarkdown', 'brief'),
            titleFallback: '任务推进'
          });
        } else if (demandRaw) {
          demand = getDemandOrThrow(space, demandRaw);
        } else {
          const latest = latestNonArchivedDemand(space);
          demand =
            latest ??
            (await createActiveDemandForCli(space, caller, {
              title: titleRaw,
              goal: goalRaw,
              titleFallback: '任务推进'
            }));
        }
        const demandId = demand.demandId;
        const demandOnly = readCliBoolean(payload, ['demandOnly'], false);
        if (demandOnly) {
          return {
            spaceId: space.spaceId,
            demandId,
            demand: enrichDemand(space, demandId, profiles)
          };
        }
        const now = new Date().toISOString();
        const taskId = `tsk_${randomUUID()}`;
        const lane = readCliString(payload, 'subtopic', 'subtopicId', 'subtopic-id', 'subtopic_id');
        const dependsOnTaskIds = readCliStringList(payload, 'dependsOnTaskIds', 'dependsOn') ?? [];
        const extras: Record<string, unknown> = {
          taskId,
          projectKey: canonicalProjectKey(space.projectPath),
          title: titleRaw ?? '未命名任务',
          category: readCliString(payload, 'category') ?? 'feature',
          status: 'backlog',
          effectiveStatus: 'backlog',
          needsMeReason: null,
          effectiveNeedsMeReason: null,
          goalSummary: goalRaw ?? demand.goal ?? '',
          progressSummary: '',
          ownerRoleId: null,
          activeChatId: null,
          activeDispatchId: null,
          worktreePath: null,
          branch: null,
          subtopic: lane ?? null,
          demandId,
          dependsOnTaskIds,
          commitSha: null,
          verificationStatus: 'unverified',
          verificationSummary: '',
          sortOrder: Date.now(),
          revision: 1,
          archivedAt: null,
          createdAt: now,
          updatedAt: now
        };
        space.uiTaskExtras[taskId] = extras;
        if (readCliBoolean(payload, ['isolated'], false)) {
          const demandExtras = space.uiDemandExtras[demandId] ?? { revision: 1 };
          demandExtras.isolatedExperiment = true;
          space.uiDemandExtras[demandId] = demandExtras;
        }
        space.revision += 1;
        space.updatedAt = now;
        saveIndex();
        notifyTaskSpaceUiChanged(space);
        const tasks = await buildUiTasks(space);
        const task = tasks.find((entry) => entry.taskId === taskId) ?? extras;
        return { spaceId: space.spaceId, demandId, taskId, task };
      }

      case 'task/list': {
        const space = await resolveSpaceForCli(caller, payload);
        ensureSpaceDetected(space, true);
        return {
          spaceId: space.spaceId,
          demands: listEnrichedDemands(space, profiles),
          tasks: await buildUiTasks(space)
        };
      }

      case 'task/update': {
        const space = await resolveSpaceForCli(caller, payload);
        const taskId = readCliString(payload, 'taskId', 'task', 'id');
        if (!taskId) throw badRequest('taskId is required');
        const now = new Date().toISOString();
        let extras = space.uiTaskExtras[taskId];
        if (!extras) {
          const subtopic = space.subtopics[taskId];
          if (subtopic) {
            const peers = [...Object.values(subtopic.sessions)].sort((a, b) =>
              (b.updatedAt || '').localeCompare(a.updatedAt || '')
            );
            const latestPeer = peers[0] ?? null;
            const verifierCompleted = peers.some(
              (peer) => peer.roleKind === 'verifier' && peer.status === 'completed'
            );
            extras = {
              taskId,
              projectKey: canonicalProjectKey(space.projectPath),
              title: subtopic.title,
              category: 'feature',
              status: 'in_progress',
              effectiveStatus: 'in_progress',
              needsMeReason: null,
              effectiveNeedsMeReason: null,
              goalSummary: subtopic.description ?? '',
              progressSummary: latestPeer?.summary ?? subtopic.description ?? '',
              ownerRoleId: latestPeer?.profileId ?? null,
              activeChatId: latestPeer?.chatId ?? null,
              activeDispatchId: null,
              worktreePath: subtopic.worktreePath,
              branch: subtopic.branch,
              subtopic: subtopic.title,
              demandId: subtopic.demandId,
              dependsOnTaskIds: [],
              commitSha: subtopic.mergeCommit ?? latestPeer?.commit ?? null,
              verificationStatus: verifierCompleted ? 'passed' : 'unverified',
              verificationSummary: '',
              sortOrder: 1000,
              revision: 1,
              archivedAt: null,
              createdAt: subtopic.createdAt,
              updatedAt: subtopic.updatedAt
            };
          } else {
            extras = {
              taskId,
              projectKey: canonicalProjectKey(space.projectPath),
              title: '未命名任务',
              category: 'feature',
              status: 'backlog',
              effectiveStatus: 'backlog',
              needsMeReason: null,
              effectiveNeedsMeReason: null,
              goalSummary: '',
              progressSummary: '',
              ownerRoleId: null,
              activeChatId: null,
              activeDispatchId: null,
              worktreePath: null,
              branch: null,
              subtopic: null,
              demandId: null,
              dependsOnTaskIds: [],
              commitSha: null,
              verificationStatus: 'unverified',
              verificationSummary: '',
              sortOrder: Date.now(),
              revision: 1,
              archivedAt: null,
              createdAt: now,
              updatedAt: now
            };
          }
        }
        if (payload.status !== undefined) {
          if (
            payload.status !== 'backlog' &&
            payload.status !== 'in_progress' &&
            payload.status !== 'done' &&
            payload.status !== 'needs_me'
          ) {
            throw badRequest('status must be backlog, in_progress, done, or needs_me');
          }
          extras.status = payload.status;
          extras.effectiveStatus = payload.status;
          if (payload.status !== 'needs_me' && payload.needsMeReason === undefined) {
            extras.needsMeReason = null;
            extras.effectiveNeedsMeReason = null;
          }
        }
        if (payload.needsMeReason !== undefined) {
          const value = payload.needsMeReason === null ? null : String(payload.needsMeReason);
          extras.needsMeReason = value;
          extras.effectiveNeedsMeReason = value;
        }
        if (payload.commitSha !== undefined || payload.commit !== undefined) {
          const rawCommit = payload.commitSha ?? payload.commit;
          extras.commitSha =
            typeof rawCommit === 'string' && rawCommit.trim().length > 0
              ? rawCommit.trim()
              : null;
        }
        if (payload.verificationStatus !== undefined || payload.verification !== undefined) {
          const rawVerification = payload.verificationStatus ?? payload.verification;
          if (typeof rawVerification === 'string') {
            extras.verificationStatus = rawVerification.trim();
          }
        }
        if (payload.verificationSummary !== undefined) {
          if (typeof payload.verificationSummary === 'string') {
            extras.verificationSummary = payload.verificationSummary;
          }
        }
        if (payload.progressSummary !== undefined || payload.progress !== undefined) {
          const rawProgress = payload.progressSummary ?? payload.progress;
          if (typeof rawProgress === 'string') extras.progressSummary = rawProgress;
        }
        extras.revision = (typeof extras.revision === 'number' ? extras.revision : 1) + 1;
        extras.updatedAt = now;
        space.uiTaskExtras[taskId] = extras;
        space.revision += 1;
        space.updatedAt = now;
        saveIndex();
        notifyTaskSpaceUiChanged(space);
        const tasks = await buildUiTasks(space);
        const task = tasks.find((entry) => entry.taskId === taskId) ?? extras;
        return { spaceId: space.spaceId, taskId, task };
      }

      case 'demand/list': {
        const space = await resolveSpaceForCli(caller, payload);
        ensureSpaceDetected(space, true);
        const statusFilterRaw = readCliString(payload, 'status');
        const demands = listEnrichedDemands(space, profiles).filter((demand) => {
          if (!statusFilterRaw) return true;
          return demand.status === statusFilterRaw;
        });
        return {
          spaceId: space.spaceId,
          space: publicSpace(space),
          conventions: space.conventions,
          autonomyMode: space.autonomyMode,
          agentPool: publicAgentPool(space),
          demands
        };
      }

      case 'demand/create': {
        requireTopLevelManager(caller, 'demand create');
        const space = await resolveSpaceForCli(caller, payload);
        const destination = parseDestinationStrict(
          readCliString(payload, 'destination', 'target') ?? 'manager'
        );
        const title = readCliString(payload, 'title', 'name');
        if (!title) throw badRequest('title is required');
        return createDemandInternal(
          space,
          {
            title,
            ...(readCliString(payload, 'goal', 'objective') !== undefined
              ? { goal: readCliString(payload, 'goal', 'objective') }
              : {}),
            ...(readCliString(payload, 'briefMarkdown', 'brief', 'prompt') !== undefined
              ? { briefMarkdown: readCliString(payload, 'briefMarkdown', 'brief', 'prompt') }
              : {}),
            destination,
            ...(readCliString(payload, 'parentDemandId', 'parentDemand', 'demandId', 'demand') !== undefined
              ? {
                  parentDemandId: readCliString(
                    payload,
                    'parentDemandId',
                    'parentDemand',
                    'demandId',
                    'demand'
                  )
                }
              : {})
          },
          { callerChatId: caller.chatId }
        );
      }

      case 'demand/update': {
        requireTopLevelManager(caller, 'demand update');
        const space = await resolveSpaceForCli(caller, payload);
        const demandId = readCliString(payload, 'demandId', 'demand', 'id');
        if (!demandId) throw badRequest('demandId is required');
        const body: Record<string, unknown> = {};
        const title = readCliString(payload, 'title', 'name');
        if (title) body.title = title;
        const goal = readCliString(payload, 'goal', 'objective');
        if (goal !== undefined) body.goal = goal;
        const brief = readCliString(payload, 'briefMarkdown', 'brief');
        if (brief !== undefined) body.briefMarkdown = brief;
        const plan = readCliString(payload, 'planMarkdown', 'plan');
        if (plan !== undefined) {
          body.planMarkdown = plan;
          body.planSummary = readCliString(payload, 'planSummary', 'summary') ?? plan.trim().split(/\r?\n/)[0] ?? plan;
        }
        const planSummary = readCliString(payload, 'planSummary');
        if (planSummary !== undefined && plan === undefined) body.planSummary = planSummary;
        const statusRaw = readCliString(payload, 'status');
        if (statusRaw !== undefined) body.status = statusRaw;
        return patchDemandInternal(space, demandId, body, { allowPromote: true });
      }

      case 'demand/propose-role': {
        requireTopLevelManager(caller, 'demand propose-role');
        const space = await resolveSpaceForCli(caller, payload);
        const demandId = readCliString(payload, 'demandId', 'demand');
        const profileId =
          readCliString(payload, 'profileId', 'profile', 'id', 'slug') ??
          `role-${randomUUID().slice(0, 8)}`;
        const name = readCliString(payload, 'name', 'title') ?? profileId;
        const description = readCliString(payload, 'description', 'summary') ?? name;
        const skillSlugs = readCliStringList(payload, 'skillSlugs', 'skills');
        const mcpServerNames = readCliStringList(payload, 'mcpServerNames', 'mcps');
        return createProposalInternal(space, {
          demandId: demandId ?? null,
          profileId,
          name,
          description,
          ...(readCliString(payload, 'avatar') !== undefined
            ? { avatar: readCliString(payload, 'avatar') }
            : {}),
          ...(readCliString(payload, 'appendSystemPrompt', 'prompt', 'instructions') !== undefined
            ? {
                appendSystemPrompt: readCliString(
                  payload,
                  'appendSystemPrompt',
                  'prompt',
                  'instructions'
                )
              }
            : {}),
          ...(readCliString(payload, 'systemPrompt') !== undefined
            ? { systemPrompt: readCliString(payload, 'systemPrompt') }
            : {}),
          ...(readCliString(payload, 'preferredRuntimeId', 'runtimeId') !== undefined
            ? {
                preferredRuntimeId: readCliString(
                  payload,
                  'preferredRuntimeId',
                  'runtimeId'
                )
              }
            : {}),
          ...(skillSlugs !== undefined ? { skillSlugs } : {}),
          ...(mcpServerNames !== undefined ? { mcpServerNames } : {})
        });
      }

      case 'demand/open-gate': {
        requireTopLevelManager(caller, 'demand open-gate');
        const space = await resolveSpaceForCli(caller, payload);
        const demandId = readCliString(payload, 'demandId', 'demand');
        if (!demandId) throw badRequest('demandId is required');
        return await openDemandGateInternal(space, demandId, payload);
      }

      case 'demand/resolve-gate': {
        requireTopLevelManager(caller, 'demand resolve-gate');
        const space = await resolveSpaceForCli(caller, payload);
        const demandId = readCliString(payload, 'demandId', 'demand', 'id');
        if (!demandId) throw badRequest('demandId is required');
        const decision = readCliString(payload, 'decision', 'action', 'result') ?? 'approve';
        const feedback = readCliString(payload, 'feedback', 'reason', 'note');
        const archiveOnly = readCliBoolean(payload, ['archiveOnly', 'archive'], false);
        const result = await resolveGateInternal(space, demandId, {
          decision,
          ...(feedback !== undefined ? { feedback } : {}),
          ...(archiveOnly ? { archiveOnly: true } : {})
        });
        return { ...result, spaceId: space.spaceId };
      }

      case 'worktree/ensure': {
        requireTopLevelManager(caller, 'worktree ensure');
        const space = await resolveSpaceForCli(caller, payload);
        const demandId = readCliString(payload, 'demandId', 'demand');
        const subtopicId = readCliString(payload, 'subtopicId', 'subtopic');
        if (!demandId && !subtopicId) throw badRequest('demandId or subtopicId is required');
        let resolvedDemandId = demandId;
        if (!resolvedDemandId && subtopicId) {
          const existing = getSubtopicOrThrow(space, subtopicId);
          resolvedDemandId = existing.demandId;
        }
        return await ensureSubtopicInternal(space, {
          demandId: resolvedDemandId!,
          ...(subtopicId !== undefined ? { subtopicId } : {}),
          ...(readCliString(payload, 'title', 'name', 'subtopicTitle') !== undefined
            ? { title: readCliString(payload, 'title', 'name', 'subtopicTitle') }
            : {}),
          ...(readCliString(payload, 'slug') !== undefined
            ? { slug: readCliString(payload, 'slug') }
            : {}),
          ...(readCliString(payload, 'branch', 'branchName') !== undefined
            ? { branch: readCliString(payload, 'branch', 'branchName') }
            : {}),
          ...(readCliString(payload, 'description', 'spec', 'instructions') !== undefined
            ? { description: readCliString(payload, 'description', 'spec', 'instructions') }
            : {})
        });
      }

      case 'worktree/archive-branch': {
        const explicitSpace = readCliString(payload, 'spaceId', 'space');
        const project = explicitSpace
          ? getSpaceOrThrow(explicitSpace).projectPath
          : readCliString(payload, 'project');
        const branch = readCliString(payload, 'branch', 'branchName');
        if (!branch) throw badRequest('branch is required');
        const chatIdRaw = readCliString(payload, 'chatId', 'chat');
        const chatIds =
          payload.chatIds !== undefined
            ? payload.chatIds
            : chatIdRaw
              ? [chatIdRaw]
              : undefined;
        const releaseWorktree =
          payload.releaseWorktree === undefined
            ? true
            : readCliBoolean(payload, ['releaseWorktree'], true);
        return await archiveBranchInternal({
          project,
          branch,
          subtopic:
            readCliString(payload, 'subtopic', 'subtopicId', 'subtopic-id', 'subtopic_id') ?? null,
          chatIds,
          releaseWorktree
        });
      }

      case 'worktree/recall': {
        const explicitSpace = readCliString(payload, 'spaceId', 'space');
        const project = explicitSpace
          ? getSpaceOrThrow(explicitSpace).projectPath
          : readCliString(payload, 'project');
        const branch = readCliString(payload, 'branch', 'branchName');
        if (!branch) throw badRequest('branch is required');
        const chatIdRaw = readCliString(payload, 'chatId', 'chat');
        const chatIds =
          payload.chatIds !== undefined
            ? payload.chatIds
            : chatIdRaw
              ? [chatIdRaw]
              : undefined;
        const profileRaw = readCliString(payload, 'profileId', 'profile', 'role');
        return await recallBranchInternal({
          project,
          branch,
          subtopic:
            readCliString(payload, 'subtopic', 'subtopicId', 'subtopic-id', 'subtopic_id') ?? null,
          chatIds,
          profileId: profileRaw ?? null,
          prompt: readCliString(payload, 'prompt', 'spec', 'instructions', 'message') ?? null
        });
      }

      case 'dispatch/create': {
        requireTopLevelManager(caller, 'dispatch create');
        const space = await resolveSpaceForCli(caller, payload);
        const rawProfile = readCliString(payload, 'profileId', 'profile', 'role');
        if (!rawProfile) throw badRequest('profileId is required');
        const resolvedProfile = resolveProfileByIdOrName(rawProfile);
        if (!resolvedProfile) throw notFound(`Profile not found: ${rawProfile}`, 'profile_not_found');
        const profileId = resolvedProfile.id;
        const taskIdRaw = readCliString(payload, 'taskId', 'task');
        const taskExtras = taskIdRaw ? space.uiTaskExtras[taskIdRaw] ?? null : null;
        const laneRaw = readCliString(
          payload,
          'subtopic',
          'subtopicId',
          'subtopic-id',
          'subtopic_id'
        );
        const titleRaw = readCliString(payload, 'title', 'name');
        const branchRaw = readCliString(payload, 'branch', 'branchName');
        const worktreeRaw = readCliString(payload, 'worktreePath', 'worktree');
        const fresh = readCliBoolean(payload, ['fresh'], false);
        const specRaw = readCliString(payload, 'prompt', 'spec', 'instructions', 'message');
        const findExistingSubtopic = (): SubtopicRecord | null => {
          const candidates = Object.values(space.subtopics);
          if (laneRaw) {
            const matched = candidates.find(
              (entry) =>
                entry.subtopicId === laneRaw ||
                entry.branch === laneRaw ||
                entry.title === laneRaw
            );
            if (matched) return matched;
          }
          if (branchRaw && branchRaw !== 'new') {
            const matched = candidates.find((entry) => entry.branch === branchRaw);
            if (matched) return matched;
          }
          if (worktreeRaw && worktreeRaw !== 'new') {
            const targetPath = canonicalPath(worktreeRaw);
            const matched = candidates.find(
              (entry) => canonicalPath(entry.worktreePath) === targetPath
            );
            if (matched) return matched;
          }
          if (taskExtras) {
            const taskBranch = typeof taskExtras.branch === 'string' ? taskExtras.branch : null;
            const taskDemand = typeof taskExtras.demandId === 'string' ? taskExtras.demandId : null;
            const taskSubtopicId =
              typeof taskExtras.subtopicId === 'string' ? taskExtras.subtopicId : null;
            const taskLane = typeof taskExtras.subtopic === 'string' ? taskExtras.subtopic : null;
            const matched = candidates.find(
              (entry) =>
                (taskSubtopicId !== null && entry.subtopicId === taskSubtopicId) ||
                (taskBranch !== null &&
                  entry.branch === taskBranch &&
                  (taskDemand === null || entry.demandId === taskDemand)) ||
                (taskLane !== null &&
                  entry.title === taskLane &&
                  (taskDemand === null || entry.demandId === taskDemand))
            );
            if (matched) return matched;
          }
          if (titleRaw && !laneRaw && !branchRaw && !worktreeRaw) {
            const matched = candidates.find((entry) => entry.title === titleRaw);
            if (matched) return matched;
          }
          return null;
        };
        let subtopic = findExistingSubtopic();
        let demand: DemandRecord;
        if (subtopic) {
          demand = getDemandOrThrow(space, subtopic.demandId);
        } else {
          const demandRaw =
            readCliString(payload, 'demandId', 'demand') ??
            (taskExtras && typeof taskExtras.demandId === 'string'
              ? taskExtras.demandId
              : undefined);
          if (demandRaw === 'new') {
            demand = await createActiveDemandForCli(space, caller, {
              title: titleRaw ?? laneRaw,
              goal: readCliString(payload, 'goal', 'objective'),
              briefMarkdown: readCliString(payload, 'briefMarkdown', 'brief'),
              titleFallback: titleRaw ?? laneRaw ?? '任务推进'
            });
          } else if (demandRaw) {
            demand = getDemandOrThrow(space, demandRaw);
          } else {
            const latest = latestNonArchivedDemand(
              space,
              (candidate) =>
                candidate.status === 'in_progress' || candidate.status === 'awaiting_plan'
            );
            demand =
              latest ??
              (await createActiveDemandForCli(space, caller, {
                title: titleRaw ?? laneRaw,
                titleFallback: titleRaw ?? laneRaw ?? '任务推进'
              }));
          }
          const activeSubtopics = collectDemandSubtopics(space, demand.demandId).filter(
            (entry) => entry.status !== 'merged' && entry.status !== 'archived'
          );
          const wantsNewWorktree =
            worktreeRaw === 'new' ||
            Boolean(branchRaw) ||
            Boolean(laneRaw) ||
            Boolean(titleRaw);
          if (activeSubtopics.length > 0 && !wantsNewWorktree) {
            subtopic = activeSubtopics[activeSubtopics.length - 1]!;
          } else {
            const subtopicTitle =
              laneRaw ??
              (taskExtras && typeof taskExtras.subtopic === 'string'
                ? taskExtras.subtopic
                : undefined) ??
              titleRaw ??
              demand.title;
            const ensured = await ensureSubtopicInternal(space, {
              demandId: demand.demandId,
              title: subtopicTitle,
              ...(branchRaw && branchRaw !== 'new' ? { branch: branchRaw } : {}),
              ...(specRaw ? { description: specRaw } : {})
            });
            subtopic = getSubtopicOrThrow(space, String(ensured.subtopicId));
          }
          demand = getDemandOrThrow(space, subtopic.demandId);
        }
        const promptParts: string[] = [];
        const allowPathsRaw = payload.allowPaths;
        let allowPathsText = '';
        if (Array.isArray(allowPathsRaw)) {
          allowPathsText = allowPathsRaw
            .filter((entry): entry is string => typeof entry === 'string')
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0)
            .join(', ');
        } else if (typeof allowPathsRaw === 'string' && allowPathsRaw.trim().length > 0) {
          allowPathsText = allowPathsRaw.trim();
        }
        if (allowPathsText.length > 0) {
          promptParts.push(`允许修改路径白名单：${allowPathsText}`);
        }
        if (taskExtras) {
          if (typeof taskExtras.title === 'string' && taskExtras.title.trim().length > 0) {
            promptParts.push(`任务标题：${taskExtras.title.trim()}`);
          }
          if (
            typeof taskExtras.goalSummary === 'string' &&
            taskExtras.goalSummary.trim().length > 0
          ) {
            promptParts.push(`任务目标：${taskExtras.goalSummary.trim()}`);
          }
        }
        if (specRaw) promptParts.push(specRaw);
        const prompt = promptParts.length > 0 ? promptParts.join('\n\n') : undefined;
        const result = await dispatchPeerToSubtopic(space, demand, subtopic, {
          profileId,
          ...(prompt !== undefined ? { prompt } : {}),
          ...(readCliString(payload, 'runtimeId', 'runtime') !== undefined
            ? { runtimeId: readCliString(payload, 'runtimeId', 'runtime') }
            : {}),
          ...(readCliString(payload, 'model') !== undefined
            ? { model: readCliString(payload, 'model') }
            : {}),
          ...(fresh ? { fresh: true } : {})
        });
        const chatId = String(result.chatId ?? '');
        if (taskIdRaw && taskExtras) {
          const now = new Date().toISOString();
          taskExtras.status = 'in_progress';
          taskExtras.effectiveStatus = 'in_progress';
          taskExtras.ownerRoleId = profileId;
          taskExtras.subtopic = subtopic.title;
          taskExtras.subtopicId = subtopic.subtopicId;
          taskExtras.branch = subtopic.branch;
          taskExtras.worktreePath = subtopic.worktreePath;
          taskExtras.demandId = demand.demandId;
          taskExtras.activeChatId = chatId;
          taskExtras.activeDispatchId = chatId;
          taskExtras.updatedAt = now;
          taskExtras.revision =
            (typeof taskExtras.revision === 'number' ? taskExtras.revision : 1) + 1;
          space.uiTaskExtras[taskIdRaw] = taskExtras;
          space.revision += 1;
          space.updatedAt = now;
          saveIndex();
          notifyTaskSpaceUiChanged(space);
        }
        return { ...result, dispatchId: chatId };
      }

      case 'dispatch/status': {
        const space = await resolveSpaceForCli(caller, payload);
        const dispatchId = readCliString(payload, 'dispatchId', 'dispatch', 'id');
        if (dispatchId) {
          for (const subtopic of Object.values(space.subtopics)) {
            const demand = getDemandOrThrow(space, subtopic.demandId);
            if (subtopic.subtopicId === dispatchId) {
              const peers = Object.values(subtopic.sessions).map((peer) => ({ ...peer }));
              const callerPeer = peers.find((peer) => peer.chatId === caller.chatId) ?? null;
              return {
                spaceId: space.spaceId,
                dispatchId,
                demandId: demand.demandId,
                subtopicId: subtopic.subtopicId,
                branch: subtopic.branch,
                worktreePath: subtopic.worktreePath,
                worktreeRemoved: subtopic.worktreeRemoved,
                status: callerPeer?.status ?? subtopic.status,
                subtopicStatus: subtopic.status,
                peer: callerPeer,
                peers,
                sessions: subtopic.sessions,
                participants: Object.keys(subtopic.sessions),
                subtopic: enrichSubtopic(subtopic),
                demand: enrichDemand(space, demand.demandId, profiles)
              };
            }
            const peer = Object.values(subtopic.sessions).find(
              (entry) => entry.chatId === dispatchId
            );
            if (peer) {
              return {
                spaceId: space.spaceId,
                dispatchId,
                chatId: peer.chatId,
                demandId: demand.demandId,
                subtopicId: subtopic.subtopicId,
                profileId: peer.profileId,
                roleKind: peer.roleKind,
                readOnly: peer.readOnly,
                branch: subtopic.branch,
                worktreePath: subtopic.worktreePath,
                status: peer.status,
                reportedStatus: peer.reportedStatus ?? null,
                summary: peer.summary ?? '',
                commit: peer.commit ?? null,
                diff: peer.diff ?? null,
                lastDispatchedAt: peer.lastDispatchedAt ?? null,
                lastCompletedAt: peer.lastCompletedAt ?? null,
                peer: { ...peer },
                subtopic: enrichSubtopic(subtopic),
                demand: enrichDemand(space, demand.demandId, profiles)
              };
            }
          }
          throw notFound(`Dispatch not found: ${dispatchId}`, 'dispatch_not_found');
        }
        const explicitSubtopicId = readCliString(
          payload,
          'subtopicId',
          'subtopic',
          'subtopic-id',
          'subtopic_id',
          'branch',
          'worktreePath'
        );
        if (explicitSubtopicId || caller.metadata.subtopicId) {
          const subtopic = resolveSubtopicForCli(space, caller, payload);
          const demand = getDemandOrThrow(space, subtopic.demandId);
          const peers = Object.values(subtopic.sessions).map((peer) => ({ ...peer }));
          const callerPeer = peers.find((peer) => peer.chatId === caller.chatId) ?? null;
          return {
            spaceId: space.spaceId,
            demandId: demand.demandId,
            subtopicId: subtopic.subtopicId,
            branch: subtopic.branch,
            worktreePath: subtopic.worktreePath,
            worktreeRemoved: subtopic.worktreeRemoved,
            status: callerPeer?.status ?? subtopic.status,
            subtopicStatus: subtopic.status,
            peer: callerPeer,
            peers,
            sessions: subtopic.sessions,
            participants: Object.keys(subtopic.sessions),
            subtopic: enrichSubtopic(subtopic),
            demand: enrichDemand(space, demand.demandId, profiles)
          };
        }
        const demandId = readCliString(payload, 'demandId', 'demand');
        if (demandId) {
          const demand = getDemandOrThrow(space, demandId);
          const subtopics = collectDemandSubtopics(space, demandId).map(enrichSubtopic);
          return {
            spaceId: space.spaceId,
            demandId,
            status: demand.status,
            subtopics,
            demand: enrichDemand(space, demandId, profiles)
          };
        }
        return {
          spaceId: space.spaceId,
          demands: listEnrichedDemands(space, profiles),
          agentPool: publicAgentPool(space)
        };
      }

      case 'dispatch/ask': {
        const space = await resolveSpaceForCli(caller, payload);
        const subtopic = resolveSubtopicForCli(space, caller, payload);
        const demand = getDemandOrThrow(space, subtopic.demandId);
        const peer = resolvePeerForCli(space, subtopic, caller, payload, {
          allowManagerTarget: true
        });
        const question = readCliString(payload, 'question', 'prompt', 'message');
        if (!question) throw badRequest('question is required');
        const options = readCliStringList(payload, 'options', 'choices') ?? [];
        return recordPeerAsk(space, demand, subtopic, peer, { question, options });
      }

      case 'dispatch/report': {
        const space = await resolveSpaceForCli(caller, payload);
        const subtopic = resolveSubtopicForCli(space, caller, payload);
        const demand = getDemandOrThrow(space, subtopic.demandId);
        const peer = resolvePeerForCli(space, subtopic, caller, payload, {
          allowManagerTarget: true
        });
        const rawStatus =
          readCliString(payload, 'status', 'outcome', 'result') ?? 'completed';
        const summary =
          readCliString(payload, 'summary', 'message', 'report', 'note') ?? '';
        const question = readCliString(payload, 'question');
        const options = readCliStringList(payload, 'options', 'choices');
        const result = await recordPeerReport(space, demand, subtopic, peer, {
          rawStatus,
          summary,
          ...(readCliString(payload, 'commit', 'commitSha') !== undefined
            ? { commit: readCliString(payload, 'commit', 'commitSha') }
            : {}),
          ...(question !== undefined ? { question } : {}),
          ...(options !== undefined ? { options } : {})
        });
        const updatedPeer = result.peer as PeerSessionRecord | undefined;
        const resultStatus = typeof result.status === 'string' ? result.status : '';
        const resultSummary = typeof result.summary === 'string' ? result.summary : summary;
        const resultCommit = typeof result.commit === 'string' ? result.commit : null;
        if (updatedPeer) {
          syncTaskExtrasFromPeer(space, subtopic, updatedPeer, {
            summary: resultSummary,
            commit: resultCommit,
            status: resultStatus
          });
        }
        return result;
      }

      case 'studio/role-list': {
        const activeRoles = profiles
          .listProfiles()
          .filter((profile) => {
            if (profile.id.startsWith('__chat_perm__')) return false;
            const metadata = roleMetadataStore.get(profile.id);
            return metadata.archived !== true && metadata.ephemeral?.archived !== true;
          })
          .map((profile) => {
            const metadata = roleMetadataStore.get(profile.id);
            return {
              roleId: profile.id,
              id: profile.id,
              name: profile.name,
              description: profile.description,
              avatar: profile.avatar ?? null,
              permissionMode:
                profile.permissions?.mode === 'read-only'
                  ? 'plan'
                  : profile.permissions?.mode ?? null,
              studioAuthority: metadata.studioAuthority === true,
              runtimeId: profile.preferredRuntimeId ?? null,
              model: profile.preferredModel ?? null,
              readOnly: isReadOnlyProfile(profile.id, profile),
              ephemeral: metadata.ephemeral ?? null
            };
          });
        return { roles: activeRoles, count: activeRoles.length };
      }

      case 'studio/mcp-list': {
        const ws = requireWorkspace();
        const servers = [...(await Promise.resolve(ws.mcps.listServers()))];
        return { servers, mcpServers: servers };
      }

      case 'studio/runtimes-list': {
        const ws = requireWorkspace();
        const descriptors = ws.runtime.listDescriptors();
        let probes: readonly { readonly runtimeId: string; readonly installed: boolean; readonly version?: string }[] = [];
        try {
          probes = await ws.runtime.probeAll();
        } catch {
          probes = [];
        }
        const probeById = new Map(probes.map((probe) => [probe.runtimeId, probe]));
        const runtimes = descriptors.map((descriptor) => {
          const probe = probeById.get(descriptor.id);
          return {
            id: descriptor.id,
            runtimeId: descriptor.id,
            name: descriptor.brand?.name ?? descriptor.id,
            brand: descriptor.brand ?? null,
            ...(probe
              ? {
                  installed: probe.installed,
                  version: probe.version ?? null
                }
              : {})
          };
        });
        return { runtimes, count: runtimes.length };
      }

      case 'studio/runtimes-models': {
        const ws = requireWorkspace();
        const runtimeId = readCliString(payload, 'runtimeId', 'runtime', 'id');
        if (!runtimeId) throw badRequest('runtimeId is required');
        if (!ws.runtime.getDescriptor(runtimeId)) {
          throw notFound(`Runtime not found: ${runtimeId}`, 'runtime_not_found');
        }
        const models = await ws.runtime.listModels(runtimeId);
        return { runtimeId, models };
      }

      case 'studio/role-create':
        return await createRoleInternal(caller, payload);

      default:
        throw notFound(`Unknown CLI route: ${route}`, 'unknown_cli_route');
    }
  };

  const appendShareToDemand = async (
    input: DemandBriefShareAttachment
  ): Promise<DemandBriefShareResult> => {
    let space: StoredTaskSpace | null = null;
    if (input.spaceId) {
      space = getSpaceOrThrow(input.spaceId);
    } else {
      const matches = Object.values(spaces).filter(
        (candidate) => candidate.demands[input.demandId] !== undefined
      );
      if (matches.length === 1) space = matches[0]!;
      else if (matches.length > 1) {
        throw badRequest(
          'spaceId is required when demandId exists in multiple spaces',
          'space_id_required'
        );
      }
    }
    if (!space) throw notFound(`Demand not found: ${input.demandId}`, 'demand_not_found');
    const demand = getDemandOrThrow(space, input.demandId);
    if (demand.status === 'archived') {
      throw conflict('Archived demand is read-only', 'demand_archived');
    }
    const now = new Date().toISOString();
    const header = `\n\n<!-- sidera_conversation_share id="${input.shareId}" -->\n`;
    demand.briefMarkdown = `${demand.briefMarkdown.trim().length > 0 ? `${demand.briefMarkdown.trim()}\n\n` : ''}${header}${input.envelope}`;
    demand.updatedAt = now;
    space.updatedAt = now;
    saveIndex();
    return {
      spaceId: space.spaceId,
      demandId: demand.demandId,
      title: demand.title,
      briefMarkdown: demand.briefMarkdown
    };
  };

  const canonicalProjectKey = (projectPath: string): string => canonicalPath(projectPath);

  const resolveUiSpace = async (
    rawProject: unknown,
    request?: import('fastify').FastifyRequest
  ): Promise<StoredTaskSpace> => {
    if (typeof rawProject !== 'string' || rawProject.trim().length === 0) {
      throw badRequest('project is required');
    }
    const projectPath = canonicalProjectKey(rawProject.trim());
    const existing = Object.values(spaces).find(
      (space) => canonicalProjectKey(space.projectPath) === projectPath
    );
    if (existing) return existing;
    if (
      request?.accessContext?.authMode !== undefined &&
      request.accessContext.authMode !== 'local_loopback' &&
      !allowedRoots.isAllowedRoot(projectPath)
    ) {
      throw forbidden(
        'Remote callers may only open task spaces inside registered workspace roots',
        'local_owner_required'
      );
    }
    const now = new Date().toISOString();
    const title = path.basename(projectPath) || projectPath;
    const spaceId = `space-${randomUUID()}`;
    const run = await hub.createRun({
      objective: title,
      defaultCwd: projectPath,
      autoStart: true,
      defaultWakeQuietWindowMs: wakeupQuietWindowMs,
      formatSeatWakePrompt: formatSeatWakePromptForSpace(spaceId)
    });
    const space: StoredTaskSpace = {
      spaceId,
      title,
      projectPath,
      runId: run.runId,
      archived: false,
      createdAt: now,
      updatedAt: now,
      autonomyMode: 'plan_then_merge_gate',
      conventions: createDefaultConventions(projectPath),
      agentPool: {
        managerProfileId: 'manager',
        managerChatId: null,
        mode: 'all',
        allowedProfileIds: [...DEFAULT_ALLOWED_PROFILE_IDS],
        updatedAt: now
      },
      demands: {},
      subtopics: {},
      proposals: {},
      workerAsks: {},
      revision: 1,
      projectOverview: { summary: '', milestones: [], notes: [], workstreams: [] },
      uiDemandExtras: {},
      uiTaskExtras: {},
      uiHandoffs: {},
      uiAgentPool: {
        recruitingPolicy: 'confirm_permanent_allow_ephemeral',
        defaultReviewerRoleId: null,
        defaultVerifierRoleId: null
      }
    };
    try {
      allowedRoots.registerRoot(projectPath);
    } catch {
      // Ignore registration errors.
    }
    spaces[spaceId] = space;
    runs.set(spaceId, run);
    subscribeRunEvents(space, run);
    saveIndex();
    return space;
  };

  const findUiSpaceByProject = (rawProject: unknown): StoredTaskSpace | null => {
    if (typeof rawProject !== 'string' || rawProject.trim().length === 0) return null;
    const key = canonicalProjectKey(rawProject.trim());
    return (
      Object.values(spaces).find((space) => canonicalProjectKey(space.projectPath) === key) ??
      null
    );
  };

  const findUiSpaceForDemand = (
    demandId: string,
    project?: unknown
  ): { readonly space: StoredTaskSpace; readonly demand: DemandRecord } => {
    if (typeof project === 'string' && project.trim().length > 0) {
      const space = findUiSpaceByProject(project);
      if (space?.demands[demandId]) return { space, demand: space.demands[demandId]! };
    }
    for (const space of Object.values(spaces)) {
      if (space.demands[demandId]) return { space, demand: space.demands[demandId]! };
    }
    throw notFound(`Demand not found: ${demandId}`, 'demand_not_found');
  };

  const findUiSpaceForTask = (
    taskId: string,
    project?: unknown
  ): { readonly space: StoredTaskSpace; readonly extras: Record<string, unknown> | null } => {
    if (typeof project === 'string' && project.trim().length > 0) {
      const space = findUiSpaceByProject(project);
      if (space) {
        const extras = space.uiTaskExtras[taskId] ?? null;
        if (extras || space.subtopics[taskId]) return { space, extras };
      }
    }
    for (const space of Object.values(spaces)) {
      const extras = space.uiTaskExtras[taskId] ?? null;
      if (extras || space.subtopics[taskId]) return { space, extras };
    }
    throw notFound(`Task not found: ${taskId}`, 'task_not_found');
  };

  const mapDemandStatusToUi = (status: DemandStatus): string => {
    if (status === 'memo') return 'inbox';
    if (status === 'in_progress') return 'active';
    if (status === 'done' || status === 'archived') return 'archived';
    if (status === 'awaiting_plan') return 'awaiting_plan';
    if (status === 'awaiting_merge') return 'awaiting_merge';
    return 'active';
  };

  const mapUiDemandStatusToInternal = (raw: unknown): DemandStatus | null => {
    if (raw === 'inbox' || raw === 'memo') return 'memo';
    if (raw === 'active' || raw === 'in_progress') return 'in_progress';
    if (raw === 'awaiting_plan') return 'awaiting_plan';
    if (raw === 'awaiting_merge') return 'awaiting_merge';
    if (raw === 'archived' || raw === 'done') return 'archived';
    if (raw === 'blocked') return 'in_progress';
    return null;
  };

  const mapPermissionMode = (profile: AgentProfile | null): string | null => {
    const mode = profile?.permissions?.mode;
    if (mode === 'read-only') return 'plan';
    if (mode === 'full-access' || mode === 'inherit') return mode;
    return null;
  };

  const buildUiAgentPool = (space: StoredTaskSpace): Record<string, unknown> => {
    const demandList = Object.values(space.demands);
    const activeDemandIds = new Set(
      demandList
        .filter((demand) => demand.status !== 'archived' && demand.status !== 'done')
        .map((demand) => demand.demandId)
    );
    const ephemeralEntries = roleMetadataStore
      .list()
      .filter((entry) => entry.ephemeral !== undefined);
    const ephemeralMap = new Map<string, Record<string, unknown>>();
    for (const entry of ephemeralEntries) {
      const ephemeral = entry.ephemeral!;
      const profile = profiles.getProfile(entry.profileId);
      ephemeralMap.set(entry.profileId, {
        roleId: entry.profileId,
        name: profile?.name ?? entry.profileId,
        avatar: profile?.avatar ?? null,
        demandId: ephemeral.demandId,
        demandTitle: ephemeral.demandTitle,
        archived: ephemeral.archived === true
      });
    }
    const activeLoad = new Map<string, number>();
    for (const demand of demandList) {
      if (!activeDemandIds.has(demand.demandId)) continue;
      const roleIds = new Set<string>(demand.ephemeralProfileIds);
      for (const subtopic of collectDemandSubtopics(space, demand.demandId)) {
        for (const peer of Object.values(subtopic.sessions)) roleIds.add(peer.profileId);
      }
      for (const roleId of roleIds) activeLoad.set(roleId, (activeLoad.get(roleId) ?? 0) + 1);
    }
    const members = profiles
      .listProfiles()
      .filter((profile) => !profile.id.startsWith('__chat_perm__'))
      .map((profile) => {
        const metadata = roleMetadataStore.get(profile.id);
        const ephemeral = ephemeralMap.get(profile.id) as
          | { readonly demandId?: string; readonly archived?: boolean }
          | undefined;
        return {
          roleId: profile.id,
          name: profile.name,
          avatar: profile.avatar ?? null,
          permissionMode: mapPermissionMode(profile),
          studioAuthority: metadata.studioAuthority === true,
          archived: metadata.archived === true || metadata.ephemeral?.archived === true,
          isEphemeral: metadata.ephemeral !== undefined,
          ephemeralDemandId: metadata.ephemeral?.demandId ?? ephemeral?.demandId ?? null,
          activeDemandCount: activeLoad.get(profile.id) ?? 0
        };
      });
    const config = {
      mode: space.agentPool.mode === 'selected' ? 'selected' : 'all_active',
      allowedRoleIds: [...space.agentPool.allowedProfileIds],
      recruitingPolicy: space.uiAgentPool.recruitingPolicy,
      defaultReviewerRoleId: space.uiAgentPool.defaultReviewerRoleId,
      defaultVerifierRoleId: space.uiAgentPool.defaultVerifierRoleId
    };
    return {
      config,
      members,
      ephemeralRoles: [...ephemeralMap.values()]
    };
  };

  const buildManagerChatPulse = (space: StoredTaskSpace): Record<string, unknown> | null => {
    const chatId = space.agentPool.managerChatId;
    if (!chatId) return null;
    const metadata = chatMetadataStore.get(chatId);
    if (!metadata) {
      return {
        chatId,
        exists: false,
        archived: false,
        title: '',
        runState: 'idle',
        sessionDetached: true
      };
    }
    const archived = metadata.archived === true;
    return {
      chatId,
      exists: true,
      archived,
      title: metadata.title || 'Manager',
      runState: archived
        ? 'idle'
        : runtimeStatus.isRunning(chatId)
          ? 'running'
          : metadata.queuePaused
            ? 'queued'
            : 'idle',
      sessionDetached: archived
    };
  };

  const buildUiTasks = async (space: StoredTaskSpace): Promise<Record<string, unknown>[]> => {
    let rawRunTasks: readonly Record<string, unknown>[] = [];
    try {
      const run = await ensureRun(space);
      rawRunTasks = (await run.tasks.listTasks()) as unknown as Record<string, unknown>[];
    } catch {
      rawRunTasks = [];
    }
    const mapRunStatus = (status: unknown): string => {
      if (status === 'completed') return 'done';
      if (status === 'in_progress' || status === 'in_review' || status === 'ready') return 'in_progress';
      if (status === 'failed' || status === 'blocked') return 'needs_me';
      if (status === 'cancelled') return 'done';
      return 'backlog';
    };
    const merged = new Map<string, Record<string, unknown>>();
    for (const rawTask of rawRunTasks) {
      const taskId = typeof rawTask.taskId === 'string' ? rawTask.taskId : '';
      if (!taskId) continue;
      const extras = space.uiTaskExtras[taskId] ?? {};
      const baseStatus = mapRunStatus(rawTask.status);
      merged.set(taskId, {
        taskId,
        projectKey: canonicalProjectKey(space.projectPath),
        title: extras.title ?? rawTask.title ?? '未命名任务',
        category: extras.category ?? 'feature',
        status: extras.status ?? baseStatus,
        effectiveStatus: extras.effectiveStatus ?? extras.status ?? baseStatus,
        needsMeReason: extras.needsMeReason ?? null,
        effectiveNeedsMeReason: extras.effectiveNeedsMeReason ?? extras.needsMeReason ?? null,
        goalSummary: extras.goalSummary ?? rawTask.spec ?? '',
        progressSummary: extras.progressSummary ?? rawTask.summary ?? '',
        ownerRoleId: extras.ownerRoleId ?? null,
        activeChatId: extras.activeChatId ?? null,
        activeDispatchId: extras.activeDispatchId ?? rawTask.activeDispatchId ?? null,
        worktreePath: extras.worktreePath ?? null,
        branch: extras.branch ?? null,
        subtopic: extras.subtopic ?? null,
        demandId: extras.demandId ?? null,
        dependsOnTaskIds: extras.dependsOnTaskIds ?? rawTask.deps ?? [],
        commitSha: extras.commitSha ?? null,
        verificationStatus: extras.verificationStatus ?? 'unverified',
        verificationSummary: extras.verificationSummary ?? '',
        sortOrder: extras.sortOrder ?? 1000,
        revision: extras.revision ?? rawTask.revision ?? 1,
        archivedAt: extras.archivedAt ?? null,
        createdAt: extras.createdAt ?? rawTask.createdAt ?? new Date().toISOString(),
        updatedAt: extras.updatedAt ?? rawTask.updatedAt ?? new Date().toISOString(),
        ...extras
      });
    }
    for (const [taskId, extras] of Object.entries(space.uiTaskExtras)) {
      if (merged.has(taskId)) continue;
      const now = new Date().toISOString();
      merged.set(taskId, {
        taskId,
        projectKey: canonicalProjectKey(space.projectPath),
        title: '未命名任务',
        category: 'feature',
        status: 'backlog',
        effectiveStatus: 'backlog',
        needsMeReason: null,
        effectiveNeedsMeReason: null,
        goalSummary: '',
        progressSummary: '',
        ownerRoleId: null,
        activeChatId: null,
        activeDispatchId: null,
        worktreePath: null,
        branch: null,
        subtopic: null,
        demandId: null,
        dependsOnTaskIds: [],
        commitSha: null,
        verificationStatus: 'unverified',
        verificationSummary: '',
        sortOrder: 1000,
        revision: 1,
        archivedAt: null,
        createdAt: now,
        updatedAt: now,
        ...extras
      });
    }
    for (const subtopic of Object.values(space.subtopics)) {
      const alreadyProjected = [...merged.values()].some((task) => {
        const taskSubtopicId = typeof task.subtopicId === 'string' ? task.subtopicId : null;
        return (
          taskSubtopicId === subtopic.subtopicId ||
          task.taskId === subtopic.subtopicId ||
          (task.branch === subtopic.branch && task.demandId === subtopic.demandId)
        );
      });
      if (alreadyProjected) continue;
      const peers = Object.values(subtopic.sessions);
      const sortedPeers = [...peers].sort((a, b) => {
        const aActive = a.status === 'running' || runtimeStatus.isRunning(a.chatId);
        const bActive = b.status === 'running' || runtimeStatus.isRunning(b.chatId);
        if (aActive !== bActive) return aActive ? -1 : 1;
        return (b.updatedAt || '').localeCompare(a.updatedAt || '');
      });
      const latestPeer = sortedPeers[0] ?? null;
      const verifierCompleted = peers.some(
        (peer) => peer.roleKind === 'verifier' && peer.status === 'completed'
      );
      const anyAsk = peers.some((peer) => peer.status === 'ask');
      const anyFailed = peers.some((peer) => peer.status === 'failed');
      const status =
        subtopic.status === 'merged' || subtopic.status === 'done' || verifierCompleted
          ? 'done'
          : anyAsk || anyFailed
            ? 'needs_me'
            : 'in_progress';
      const verifierPeer = sortedPeers.find(
        (peer) => peer.roleKind === 'verifier' && peer.status === 'completed'
      );
      const needsMeReason =
        status === 'needs_me' ? (anyAsk ? 'question' : 'blocked') : null;
      merged.set(subtopic.subtopicId, {
        taskId: subtopic.subtopicId,
        subtopicId: subtopic.subtopicId,
        projectKey: canonicalProjectKey(space.projectPath),
        title: subtopic.title,
        category: 'feature',
        status,
        effectiveStatus: status,
        needsMeReason,
        effectiveNeedsMeReason: needsMeReason,
        goalSummary: subtopic.description ?? '',
        progressSummary: latestPeer?.summary?.trim() || subtopic.description || '',
        ownerRoleId: latestPeer?.profileId ?? null,
        activeChatId: latestPeer?.chatId ?? null,
        activeDispatchId: null,
        worktreePath: subtopic.worktreePath,
        branch: subtopic.branch,
        subtopic: subtopic.title,
        demandId: subtopic.demandId,
        dependsOnTaskIds: [],
        commitSha: subtopic.mergeCommit ?? latestPeer?.commit ?? null,
        verificationStatus: verifierCompleted ? 'passed' : 'unverified',
        verificationSummary: verifierPeer?.summary?.trim() ?? '',
        sortOrder: 1000,
        revision: 1,
        archivedAt:
          subtopic.status === 'archived' ? (subtopic.archivedAt ?? subtopic.updatedAt) : null,
        createdAt: subtopic.createdAt,
        updatedAt: subtopic.updatedAt
      });
    }
    const list = [...merged.values()];
    const byId = new Map(list.map((task) => [String(task.taskId), task]));
    return list.map((task) => {
      const taskId = String(task.taskId);
      const statusRaw = typeof task.status === 'string' ? task.status : 'backlog';
      const status =
        statusRaw === 'backlog' ||
        statusRaw === 'in_progress' ||
        statusRaw === 'done' ||
        statusRaw === 'needs_me'
          ? statusRaw
          : 'backlog';
      const reason =
        status === 'needs_me'
          ? typeof task.needsMeReason === 'string' && task.needsMeReason.length > 0
            ? task.needsMeReason
            : 'manual'
          : null;
      const effectiveStatus =
        typeof task.effectiveStatus === 'string' && task.effectiveStatus.length > 0
          ? task.effectiveStatus
          : status;
      const depIds = Array.isArray(task.dependsOnTaskIds)
        ? task.dependsOnTaskIds.filter((entry): entry is string => typeof entry === 'string')
        : [];
      const blockingTitles: string[] = [];
      let completedDeps = 0;
      for (const depId of depIds) {
        const dep = byId.get(depId);
        const depEff = dep ? String(dep.effectiveStatus ?? dep.status ?? '') : '';
        if (depEff === 'done') completedDeps += 1;
        else blockingTitles.push(dep ? String(dep.title ?? depId) : depId);
      }
      const activeChatId =
        typeof task.activeChatId === 'string' && task.activeChatId.length > 0
          ? task.activeChatId
          : null;
      let pulse: Record<string, unknown> | null = null;
      let sessionDetached = false;
      if (activeChatId) {
        const metadata = chatMetadataStore.get(activeChatId);
        if (metadata && !metadata.archived) {
          pulse = {
            chatId: activeChatId,
            exists: true,
            archived: false,
            title: metadata.title || '对话',
            runState: runtimeStatus.isRunning(activeChatId)
              ? 'running'
              : metadata.queuePaused
                ? 'queued'
                : 'idle',
            sessionDetached: false
          };
        } else {
          sessionDetached = true;
        }
      }
      return {
        taskId,
        projectKey: canonicalProjectKey(space.projectPath),
        title: typeof task.title === 'string' ? task.title : '未命名任务',
        category: typeof task.category === 'string' ? task.category : 'feature',
        status,
        effectiveStatus,
        needsMeReason: reason,
        effectiveNeedsMeReason: reason,
        goalSummary: typeof task.goalSummary === 'string' ? task.goalSummary : '',
        progressSummary: typeof task.progressSummary === 'string' ? task.progressSummary : '',
        ownerRoleId: typeof task.ownerRoleId === 'string' ? task.ownerRoleId : null,
        activeChatId,
        activeDispatchId:
          typeof task.activeDispatchId === 'string' ? task.activeDispatchId : null,
        worktreePath: typeof task.worktreePath === 'string' ? task.worktreePath : null,
        branch: typeof task.branch === 'string' ? task.branch : null,
        subtopic: typeof task.subtopic === 'string' ? task.subtopic : null,
        demandId: typeof task.demandId === 'string' ? task.demandId : null,
        dependsOnTaskIds: depIds,
        commitSha: typeof task.commitSha === 'string' ? task.commitSha : null,
        verificationStatus:
          typeof task.verificationStatus === 'string' ? task.verificationStatus : 'unverified',
        verificationSummary:
          typeof task.verificationSummary === 'string' ? task.verificationSummary : '',
        sortOrder: typeof task.sortOrder === 'number' ? task.sortOrder : 1000,
        revision:
          typeof task.revision === 'number' && Number.isInteger(task.revision) && task.revision >= 1
            ? task.revision
            : 1,
        archivedAt: typeof task.archivedAt === 'string' ? task.archivedAt : null,
        createdAt: typeof task.createdAt === 'string' ? task.createdAt : new Date().toISOString(),
        updatedAt: typeof task.updatedAt === 'string' ? task.updatedAt : new Date().toISOString(),
        pulse,
        sessionDetached,
        dependencyState: {
          total: depIds.length,
          completed: completedDeps,
          ready: blockingTitles.length === 0,
          blockingTitles
        }
      };
    });
  };

  const buildUiDemand = (
    space: StoredTaskSpace,
    demand: DemandRecord,
    allTasks: readonly Record<string, unknown>[]
  ): Record<string, unknown> => {
    const extras = space.uiDemandExtras[demand.demandId] ?? {};
    const subtopics = collectDemandSubtopics(space, demand.demandId);
    const proposals = collectDemandProposals(space, demand.demandId).filter(
      (proposal) => proposal.status === 'pending'
    );
    const pendingAsks = collectDemandAsks(space, demand.demandId).filter(
      (ask) => ask.status === 'pending'
    );
    const boundTasks = allTasks.filter((task) => task.demandId === demand.demandId);
    const uiStatus = mapDemandStatusToUi(demand.status);
    let effectiveStatus = uiStatus;
    if (uiStatus !== 'archived') {
      if (pendingAsks.length > 0) effectiveStatus = 'blocked';
      else if (
        boundTasks.some(
          (task) =>
            task.effectiveStatus === 'needs_me' &&
            (task.effectiveNeedsMeReason === 'question' ||
              task.effectiveNeedsMeReason === 'blocked')
        )
      ) {
        effectiveStatus = 'blocked';
      }
    }
    const branches = [
      ...new Set([
        ...subtopics.map((subtopic) => subtopic.branch),
        ...(Array.isArray(extras.branches)
          ? extras.branches.filter((entry): entry is string => typeof entry === 'string')
          : [])
      ])
    ];
    const worktreePaths = subtopics.map((subtopic) => subtopic.worktreePath);
    const leadRoleId =
      typeof extras.leadRoleId === 'string' && extras.leadRoleId.length > 0
        ? extras.leadRoleId
        : demand.destination === 'manager'
          ? space.agentPool.managerProfileId || null
          : null;
    const leadProfile = leadRoleId ? profiles.getProfile(leadRoleId) : null;
    const participantMap = new Map<
      string,
      {
        readonly roleId: string;
        readonly roleName: string;
        readonly roleAvatar: string | null;
        readonly permissionMode: string | null;
        readonly isLead: boolean;
        readonly isEphemeral: boolean;
        readonly duties: Set<string>;
        readonly sessions: Array<Record<string, unknown>>;
      }
    >();
    const ensureParticipant = (roleId: string) => {
      let entry = participantMap.get(roleId);
      if (!entry) {
        const profile = profiles.getProfile(roleId);
        const metadata = roleMetadataStore.get(roleId);
        const assigned = boundTasks.filter((task) => task.ownerRoleId === roleId);
        const duties = new Set<string>();
        if (assigned.length > 0) duties.add(`执行子任务 (${assigned.length})`);
        else duties.add('参与协作');
        entry = {
          roleId,
          roleName: profile?.name ?? roleId,
          roleAvatar: profile?.avatar ?? null,
          permissionMode: mapPermissionMode(profile),
          isLead: roleId === leadRoleId,
          isEphemeral:
            demand.ephemeralProfileIds.includes(roleId) ||
            metadata.ephemeral?.demandId === demand.demandId,
          duties,
          sessions: []
        };
        participantMap.set(roleId, entry);
      }
      return entry;
    };
    for (const roleId of demand.ephemeralProfileIds) ensureParticipant(roleId);
    for (const subtopic of subtopics) {
      for (const peer of Object.values(subtopic.sessions)) {
        const entry = ensureParticipant(peer.profileId);
        const metadata = chatMetadataStore.get(peer.chatId);
        const archived = metadata?.archived === true;
        const runState = archived
          ? 'idle'
          : runtimeStatus.isRunning(peer.chatId)
            ? 'running'
            : peer.status === 'ask'
              ? 'waiting_answer'
              : metadata?.queuePaused
                ? 'queued'
                : 'idle';
        if (!entry.sessions.some((session) => session.chatId === peer.chatId)) {
          entry.sessions.push({
            chatId: peer.chatId,
            title: metadata?.title || `${entry.roleName} · ${subtopic.title}`,
            branch: subtopic.branch,
            archived,
            runState,
            updatedAt: metadata?.updatedAt ?? peer.updatedAt
          });
        }
      }
    }
    const participants = [...participantMap.values()]
      .map((entry) => {
        const assigned = boundTasks.filter((task) => task.ownerRoleId === entry.roleId);
        const completed = assigned.filter((task) => task.effectiveStatus === 'done').length;
        const liveSessions = entry.sessions.filter((session) => session.archived !== true);
        const activeState =
          uiStatus === 'archived'
            ? 'archived'
            : liveSessions.some((session) => session.runState === 'waiting_answer')
              ? 'waiting_answer'
              : liveSessions.some(
                    (session) => session.runState === 'running' || session.runState === 'queued'
                  )
                ? 'running'
                : liveSessions.length > 0
                  ? 'idle'
                  : entry.sessions.length > 0
                    ? 'archived'
                    : 'idle';
        return {
          roleId: entry.roleId,
          roleName: entry.roleName,
          roleAvatar: entry.roleAvatar,
          permissionMode: entry.permissionMode,
          isLead: entry.isLead,
          isEphemeral: entry.isEphemeral,
          duties: [...entry.duties],
          activeState,
          assignedTaskCount: assigned.length,
          completedTaskCount: completed,
          sessions: entry.sessions
        };
      })
      .sort((a, b) => {
        if (a.isLead !== b.isLead) return a.isLead ? -1 : 1;
        return a.roleName.localeCompare(b.roleName);
      });
    const taskStats = {
      total: boundTasks.length,
      completed: boundTasks.filter((task) => task.effectiveStatus === 'done').length,
      inProgress: boundTasks.filter((task) => task.effectiveStatus === 'in_progress').length,
      needsMe: boundTasks.filter((task) => task.effectiveStatus === 'needs_me').length,
      verified: boundTasks.filter((task) => task.verificationStatus === 'passed').length
    };
    const latestMergeCommit =
      subtopics
        .map((subtopic) => subtopic.mergeCommit)
        .filter((value): value is string => typeof value === 'string' && value.length > 0)
        .at(-1) ?? null;
    const nextStepOwner =
      typeof extras.nextStepOwner === 'string'
        ? extras.nextStepOwner
        : effectiveStatus === 'awaiting_plan' ||
            effectiveStatus === 'awaiting_merge' ||
            effectiveStatus === 'blocked'
          ? 'human'
          : uiStatus === 'archived' || uiStatus === 'inbox'
            ? 'none'
            : 'manager';
    const nextStepText =
      typeof extras.nextStepText === 'string'
        ? extras.nextStepText
        : effectiveStatus === 'awaiting_plan'
          ? '等待确认安排'
          : effectiveStatus === 'awaiting_merge'
            ? '等待确认合入'
            : effectiveStatus === 'blocked'
              ? '存在待答复子任务'
              : uiStatus === 'inbox'
                ? '待整理'
                : '';
    return {
      demandId: demand.demandId,
      projectKey: canonicalProjectKey(space.projectPath),
      title: demand.title,
      status: uiStatus,
      effectiveStatus,
      nextStepText,
      nextStepOwner,
      nextStepUpdatedAt:
        typeof extras.nextStepUpdatedAt === 'string'
          ? extras.nextStepUpdatedAt
          : demand.updatedAt,
      briefMarkdown: demand.briefMarkdown,
      planSummary: demand.planSummary ?? '',
      mergeSummary:
        typeof extras.mergeSummary === 'string'
          ? extras.mergeSummary
          : demand.planSummary ?? '',
      leadRoleId,
      leadRoleName: leadProfile?.name ?? null,
      branches,
      worktreePaths,
      allowPaths: Array.isArray(extras.allowPaths)
        ? extras.allowPaths.filter((entry): entry is string => typeof entry === 'string')
        : [],
      isolatedExperiment: extras.isolatedExperiment === true,
      autonomyModeOverride:
        typeof extras.autonomyModeOverride === 'string' ? extras.autonomyModeOverride : null,
      proposedRoles: proposals.map((proposal) => ({
        draftId: proposal.proposalId,
        name: proposal.name,
        description: proposal.description,
        avatar: proposal.avatar,
        instructions: proposal.appendSystemPrompt ?? proposal.systemPrompt,
        runtimeKind: proposal.preferredRuntimeId,
        permissionMode:
          proposal.permissions?.mode === 'read-only'
            ? 'plan'
            : proposal.permissions?.mode ?? null
      })),
      ephemeralRoleIds: [...demand.ephemeralProfileIds],
      mergeCommitSha: latestMergeCommit ?? (typeof extras.mergeCommitSha === 'string' ? extras.mergeCommitSha : null),
      latestCommitSha:
        latestMergeCommit ?? (typeof extras.latestCommitSha === 'string' ? extras.latestCommitSha : null),
      participants,
      taskStats,
      taskIds: boundTasks.map((task) => task.taskId),
      revision:
        typeof extras.revision === 'number' && Number.isInteger(extras.revision) && extras.revision >= 1
          ? extras.revision
          : 1,
      archivedAt: demand.archivedAt,
      createdAt: demand.createdAt,
      updatedAt: demand.updatedAt
    };
  };

  const buildUiBoard = async (space: StoredTaskSpace): Promise<Record<string, unknown>> => {
    ensureSpaceDetected(space, true);
    const tasks = await buildUiTasks(space);
    const demands = Object.values(space.demands)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((demand) => buildUiDemand(space, demand, tasks));
    const agentPool = buildUiAgentPool(space);
    const managerChatPulse = buildManagerChatPulse(space);
    const conventions = {
      ...space.conventions,
      docPaths: [...space.conventions.documents],
      autonomyMode: space.autonomyMode
    };
    const currentBranch =
      readGitHeadBranchSync(space.projectPath) ?? space.conventions.baseBranch ?? 'main';
    const stats = {
      total: tasks.length,
      backlog: tasks.filter((task) => (task.effectiveStatus ?? task.status) === 'backlog').length,
      inProgress: tasks.filter((task) => (task.effectiveStatus ?? task.status) === 'in_progress').length,
      needsMe: tasks.filter((task) => (task.effectiveStatus ?? task.status) === 'needs_me').length,
      done: tasks.filter((task) => (task.effectiveStatus ?? task.status) === 'done').length
    };
    return {
      space: {
        spaceId: space.spaceId,
        projectKey: canonicalProjectKey(space.projectPath),
        displayName: space.title,
        revision: space.revision,
        managerRoleId: space.agentPool.managerProfileId || null,
        managerChatId: space.agentPool.managerChatId || null,
        conventions,
        projectOverview: space.projectOverview,
        agentPool: {
          ...space.agentPool,
          mode: space.agentPool.mode === 'selected' ? 'selected' : 'all_active',
          allowedRoleIds: [...space.agentPool.allowedProfileIds],
          recruitingPolicy: space.uiAgentPool.recruitingPolicy,
          defaultReviewerRoleId: space.uiAgentPool.defaultReviewerRoleId,
          defaultVerifierRoleId: space.uiAgentPool.defaultVerifierRoleId
        },
        roster: {
          executorRoleId: null,
          designerRoleId: null,
          reviewerRoleId: space.uiAgentPool.defaultReviewerRoleId,
          verifierRoleId: space.uiAgentPool.defaultVerifierRoleId
        },
        createdAt: space.createdAt,
        updatedAt: space.updatedAt
      },
      currentBranch,
      isWorktree: false,
      stats,
      detectedDocPaths: [...space.conventions.detectedDocuments],
      projectOverview: space.projectOverview,
      agentPool,
      managerChatPulse,
      demands,
      tasks
    };
  };

  const bumpSpaceRevision = (space: StoredTaskSpace): void => {
    space.revision += 1;
    space.updatedAt = new Date().toISOString();
  };

  const createTaskFromShare = async (input: {
    readonly project: string;
    readonly title: string;
    readonly category?: string;
    readonly goalSummary?: string;
    readonly sourceChatId?: string;
    readonly shareId?: string;
    readonly envelope?: string;
  }): Promise<Record<string, unknown>> => {
    const space = await resolveUiSpace(input.project);
    const now = new Date().toISOString();
    const taskId = `tsk_${randomUUID()}`;
    const extras: Record<string, unknown> = {
      taskId,
      projectKey: canonicalProjectKey(space.projectPath),
      title: input.title.trim() || '分享任务',
      category: input.category ?? 'feature',
      status: 'backlog',
      effectiveStatus: 'backlog',
      needsMeReason: null,
      effectiveNeedsMeReason: null,
      goalSummary: input.goalSummary ?? input.envelope ?? input.title,
      progressSummary: '',
      ownerRoleId: null,
      activeChatId: null,
      activeDispatchId: null,
      worktreePath: null,
      branch: null,
      subtopic: null,
      demandId: null,
      dependsOnTaskIds: [],
      commitSha: null,
      verificationStatus: 'unverified',
      verificationSummary: '',
      sortOrder: Date.now(),
      revision: 1,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
      ...(input.shareId ? { shareIds: [input.shareId] } : {}),
      ...(input.sourceChatId ? { sourceChatId: input.sourceChatId } : {})
    };
    space.uiTaskExtras[taskId] = extras;
    bumpSpaceRevision(space);
    saveIndex();
    publishUiEvent('task_space.updated', { projectKey: canonicalProjectKey(space.projectPath) });
    const tasks = await buildUiTasks(space);
    const task = tasks.find((entry) => entry.taskId === taskId) ?? extras;
    return { task, taskId, spaceId: space.spaceId };
  };

  return {
    name: 'task-space',
    appendShareToDemand,
    createTaskFromShare,

    register(app: FastifyInstance): void {
      app.get('/api/task-spaces', async () => {
        const list: Array<Record<string, unknown>> = [];
        for (const space of Object.values(spaces)) {
          syncSpaceAutonomyFromManager(space);
          ensureSpaceDetected(space, false);
          const cached = runs.get(space.spaceId);
          const state = cached ? cached.state : await hub.store.loadRunState(space.runId);
          const tasks = state ? Object.values(state.tasks) : [];
          const gates = state ? Object.values(state.gates) : [];
          const counts = {
            totalTasks: tasks.length,
            inProgress: tasks.filter((task) => task.status === 'in_progress').length,
            inReview: tasks.filter((task) => task.status === 'in_review').length,
            openGates: gates.filter((gate) => gate.status === 'pending').length,
            completed: tasks.filter((task) => task.status === 'completed').length
          };
          const demandCount = Object.keys(space.demands).length;
          const awaitingDecisions = listEnrichedDemands(space, profiles).reduce(
            (sum, demand) =>
              sum + (Array.isArray(demand.decisions) ? (demand.decisions as unknown[]).length : 0),
            0
          );
          list.push({
            ...publicSpace(space),
            ...counts,
            counts,
            running: cached?.isRunning() ?? false,
            demandCount,
            awaitingDecisions,
            managerChatRunning: space.agentPool.managerChatId
              ? runtimeStatus.isRunning(space.agentPool.managerChatId)
              : false
          });
        }
        list.sort(
          (a, b) => Date.parse(String(b.updatedAt)) - Date.parse(String(a.updatedAt))
        );
        return { spaces: list };
      });

      app.post('/api/task-spaces', async (request, reply) => {
        const body = asRecord(request.body);
        if (typeof body.title !== 'string' || body.title.trim().length === 0) {
          throw badRequest('title must be a non-empty string');
        }
        if (typeof body.projectPath !== 'string' || body.projectPath.trim().length === 0) {
          throw badRequest('projectPath must be a non-empty string');
        }
        if (body.objective !== undefined && typeof body.objective !== 'string') {
          throw badRequest('objective must be a string');
        }
        const autonomyMode =
          body.autonomyMode !== undefined
            ? parseAutonomyModeStrict(body.autonomyMode)
            : 'plan_then_merge_gate';
        const projectPath = path.resolve(body.projectPath.trim());
        let stat: fs.Stats;
        try {
          stat = fs.statSync(projectPath);
        } catch {
          throw badRequest(`projectPath does not exist: ${projectPath}`, 'invalid_project_path');
        }
        if (!stat.isDirectory()) {
          throw badRequest('projectPath must be a directory', 'invalid_project_path');
        }
        if (
          request.accessContext?.authMode !== 'local_loopback' &&
          !allowedRoots.isAllowedRoot(projectPath)
        ) {
          throw forbidden(
            'Remote callers may only create task spaces inside registered workspace roots',
            'local_owner_required'
          );
        }
        const initialSeatsRaw = body.initialSeats;
        if (initialSeatsRaw !== undefined && !Array.isArray(initialSeatsRaw)) {
          throw badRequest('initialSeats must be an array');
        }
        const initialSeats: SeatCreateInput[] = [];
        if (Array.isArray(initialSeatsRaw)) {
          initialSeatsRaw.forEach((entry, index) => {
            initialSeats.push(
              parseSeatCreateInput(
                asRecord(entry, `initialSeats[${index}]`),
                `initialSeats[${index}]`
              )
            );
          });
        }
        const objective =
          typeof body.objective === 'string' && body.objective.trim().length > 0
            ? body.objective.trim()
            : body.title.trim();
        const now = new Date().toISOString();
        const spaceId = `space-${randomUUID()}`;
        const run = await hub.createRun({
          objective,
          defaultCwd: projectPath,
          autoStart: true,
          defaultWakeQuietWindowMs: wakeupQuietWindowMs,
          formatSeatWakePrompt: formatSeatWakePromptForSpace(spaceId)
        });
        try {
          for (const seatInput of initialSeats) {
            await registerSeatFromInput(run, seatInput);
          }
        } catch (err) {
          try {
            await hub.deleteRun(run.runId);
          } catch {
            // Best-effort rollback of the failed task space creation.
          }
          throw err;
        }
        const space: StoredTaskSpace = {
          spaceId,
          title: body.title.trim(),
          projectPath,
          runId: run.runId,
          archived: false,
          createdAt: now,
          updatedAt: now,
          autonomyMode,
          conventions: createDefaultConventions(projectPath),
          agentPool: {
            managerProfileId: 'manager',
            managerChatId: null,
            mode: 'all',
            allowedProfileIds: [...DEFAULT_ALLOWED_PROFILE_IDS],
            updatedAt: now
          },
          demands: {},
          subtopics: {},
          proposals: {},
          workerAsks: {},
          revision: 1,
          projectOverview: { summary: '', milestones: [], notes: [], workstreams: [] },
          uiDemandExtras: {},
          uiTaskExtras: {},
          uiHandoffs: {},
          uiAgentPool: {
            recruitingPolicy: 'confirm_permanent_allow_ephemeral',
            defaultReviewerRoleId: null,
            defaultVerifierRoleId: null
          }
        };
        allowedRoots.registerRoot(projectPath);
        spaces[spaceId] = space;
        saveIndex();
        runs.set(spaceId, run);
        subscribeRunEvents(space, run);
        const snapshot = await buildSnapshot(space, run);
        return reply.code(201).send(snapshot);
      });

      app.get('/api/task-spaces/:spaceId', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const space = getSpaceOrThrow(spaceId);
        const run = await ensureRun(space);
        return buildSnapshot(space, run);
      });

      app.patch('/api/task-spaces/:spaceId', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const space = getSpaceOrThrow(spaceId);
        const body = optionalRecord(request.body);
        if (body.title !== undefined) {
          if (typeof body.title !== 'string' || body.title.trim().length === 0) {
            throw badRequest('title must be a non-empty string');
          }
          space.title = body.title.trim();
        }
        if (body.archived !== undefined) {
          if (typeof body.archived !== 'boolean') throw badRequest('archived must be a boolean');
          space.archived = body.archived;
        }
        if (body.autonomyMode !== undefined) {
          const mode = parseAutonomyModeStrict(body.autonomyMode);
          space.autonomyMode = mode;
          if (space.agentPool.managerChatId) {
            chatMetadataStore.upsert(space.agentPool.managerChatId, { autonomyMode: mode });
            publishChatEvent(space.agentPool.managerChatId, {
              kind: 'chat_updated',
              sessionId: space.agentPool.managerChatId,
              timestamp: new Date().toISOString()
            });
          }
        }
        if (body.start !== undefined && typeof body.start !== 'boolean') {
          throw badRequest('start must be a boolean');
        }
        if (body.stop !== undefined && typeof body.stop !== 'boolean') {
          throw badRequest('stop must be a boolean');
        }
        if (body.action !== undefined && body.action !== 'start' && body.action !== 'stop') {
          throw badRequest('action must be start or stop');
        }
        const wantsStart = body.start === true || body.action === 'start';
        const wantsStop = body.stop === true || body.action === 'stop';
        if (wantsStart && wantsStop) {
          throw badRequest('Cannot start and stop a task space in the same request');
        }
        space.updatedAt = new Date().toISOString();
        saveIndex();
        const run = await ensureRun(space);
        if (wantsStart && !run.isRunning()) {
          await run.start({ defaultCwd: space.projectPath });
        }
        if (wantsStop && run.isRunning()) {
          await run.stop();
        }
        return buildSnapshot(space, run);
      });

      app.delete('/api/task-spaces/:spaceId', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const space = getSpaceOrThrow(spaceId);
        const run = runs.get(spaceId) ?? (await ensureRun(space));
        try {
          const leases = await run.worktrees.listWorkspaceLeases();
          for (const lease of leases) {
            if (lease.isolation !== 'worktree') continue;
            await run.worktrees
              .releaseWorkspace(lease.leaseId, { removeWorktree: true, force: true })
              .catch(() => {});
          }
        } catch {
          // Best-effort worktree cleanup.
        }
        const unsubscribe = runEventUnsubscribers.get(spaceId);
        if (unsubscribe) {
          try {
            unsubscribe();
          } catch {
            // Best-effort unsubscribe.
          }
          runEventUnsubscribers.delete(spaceId);
        }
        closeSpaceStreams(spaceId);
        runs.delete(spaceId);
        typingHolds.delete(spaceId);
        l3ManagerTurnDepth.delete(spaceId);
        inFlightReceiptMailIdsBySpace.delete(spaceId);
        await hub.deleteRun(space.runId);
        delete spaces[spaceId];
        saveIndex();
        return { deleted: true, spaceId };
      });

      app.patch('/api/task-spaces/:spaceId/conventions', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const space = getSpaceOrThrow(spaceId);
        const body = optionalRecord(request.body);
        if (body.branchPolicy !== undefined) parseBranchPolicyStrict(body.branchPolicy);
        try {
          space.conventions = applyConventionsPatch(space.conventions, body);
        } catch (err) {
          throw badRequest(err instanceof Error ? err.message : String(err));
        }
        space.updatedAt = new Date().toISOString();
        saveIndex();
        const run = await ensureRun(space);
        return buildSnapshot(space, run);
      });

      app.patch('/api/task-spaces/:spaceId/autonomy', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const space = getSpaceOrThrow(spaceId);
        const body = optionalRecord(request.body);
        const mode = parseAutonomyModeStrict(body.autonomyMode);
        space.autonomyMode = mode;
        space.updatedAt = new Date().toISOString();
        saveIndex();
        if (space.agentPool.managerChatId) {
          chatMetadataStore.upsert(space.agentPool.managerChatId, {
            autonomyMode: mode,
            updatedAt: new Date().toISOString()
          });
          publishChatEvent(space.agentPool.managerChatId, {
            kind: 'chat_updated',
            sessionId: space.agentPool.managerChatId,
            timestamp: new Date().toISOString()
          });
        }
        const run = await ensureRun(space);
        const snapshot = await buildSnapshot(space, run);
        return { ...snapshot, autonomyMode: mode };
      });

      app.patch('/api/task-spaces/:spaceId/agent-pool', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const space = getSpaceOrThrow(spaceId);
        const body = optionalRecord(request.body);
        const now = new Date().toISOString();
        if (body.managerProfileId !== undefined) {
          if (typeof body.managerProfileId !== 'string' || body.managerProfileId.trim().length === 0) {
            throw badRequest('managerProfileId must be a non-empty string');
          }
          const id = body.managerProfileId.trim();
          if (!profiles.getProfile(id)) {
            throw notFound(`Profile not found: ${id}`, 'profile_not_found');
          }
          space.agentPool.managerProfileId = id;
          roleMetadataStore.setStudioAuthority(id, true);
        }
        if (body.managerChatId !== undefined) {
          if (body.managerChatId !== null && typeof body.managerChatId !== 'string') {
            throw badRequest('managerChatId must be a string or null');
          }
          space.agentPool.managerChatId =
            typeof body.managerChatId === 'string' && body.managerChatId.trim().length > 0
              ? body.managerChatId.trim()
              : null;
        }
        if (body.mode !== undefined) {
          if (body.mode !== 'all' && body.mode !== 'selected') {
            throw badRequest('mode must be all or selected');
          }
          space.agentPool.mode = body.mode;
        }
        if (body.allowedProfileIds !== undefined) {
          if (
            !Array.isArray(body.allowedProfileIds) ||
            body.allowedProfileIds.some((entry) => typeof entry !== 'string')
          ) {
            throw badRequest('allowedProfileIds must be an array of profile ids');
          }
          const ids = [...new Set((body.allowedProfileIds as string[]).map((entry) => entry.trim()).filter(Boolean))];
          for (const id of ids) {
            if (!profiles.getProfile(id)) {
              throw notFound(`Profile not found: ${id}`, 'profile_not_found');
            }
          }
          space.agentPool.allowedProfileIds = ids;
        }
        space.agentPool.updatedAt = now;
        space.updatedAt = now;
        saveIndex();
        const run = await ensureRun(space);
        const snapshot = await buildSnapshot(space, run);
        return { ...snapshot, agentPool: publicAgentPool(space) };
      });

      app.post('/api/task-spaces/:spaceId/open-manager', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const space = getSpaceOrThrow(spaceId);
        const manager = await ensureManagerChat(space);
        const metadata = chatMetadataStore.get(manager.chatId);
        return {
          opened: true,
          created: manager.created,
          spaceId: space.spaceId,
          chatId: manager.chatId,
          managerChatId: manager.chatId,
          sessionId: manager.chatId,
          chat: manager.summary,
          state: manager.session.state,
          chatMetadata: metadata,
          agentPool: publicAgentPool(space)
        };
      });

      app.post('/api/task-spaces/:spaceId/proposed-roles/:proposalId/resolve', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const proposalId = requireParam(request.params, 'proposalId');
        const space = getSpaceOrThrow(spaceId);
        const proposal = space.proposals[proposalId];
        if (!proposal) throw notFound(`Role proposal not found: ${proposalId}`, 'proposal_not_found');
        const body = optionalRecord(request.body);
        const decisionRaw =
          typeof body.decision === 'string'
            ? body.decision.trim().toLowerCase()
            : typeof body.status === 'string'
              ? body.status.trim().toLowerCase()
              : typeof body.action === 'string'
                ? body.action.trim().toLowerCase()
                : typeof body.approved === 'boolean'
                  ? body.approved
                    ? 'approved'
                    : 'rejected'
                  : '';
        if (proposal.status !== 'pending') {
          return {
            proposal: { ...proposal },
            proposalId,
            status: proposal.status,
            approved: proposal.status === 'approved',
            spaceId: space.spaceId
          };
        }
        if (decisionRaw === 'approved' || decisionRaw === 'approve') {
          const profile = approveProposal(space, proposal);
          space.updatedAt = new Date().toISOString();
          saveIndex();
          return {
            proposal: { ...proposal },
            proposalId,
            status: proposal.status,
            approved: true,
            role: profile,
            profile,
            agentPool: publicAgentPool(space),
            spaceId: space.spaceId
          };
        }
        if (decisionRaw === 'rejected' || decisionRaw === 'reject') {
          rejectProposal(space, proposal);
          saveIndex();
          return {
            proposal: { ...proposal },
            proposalId,
            status: proposal.status,
            approved: false,
            agentPool: publicAgentPool(space),
            spaceId: space.spaceId
          };
        }
        throw badRequest('decision must be approved or rejected');
      });

      app.post('/api/task-spaces/:spaceId/demands', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const space = getSpaceOrThrow(spaceId);
        const body = asRecord(request.body);
        if (typeof body.title !== 'string' || body.title.trim().length === 0) {
          throw badRequest('title must be a non-empty string');
        }
        if (body.goal !== undefined && typeof body.goal !== 'string') {
          throw badRequest('goal must be a string');
        }
        if (body.briefMarkdown !== undefined && typeof body.briefMarkdown !== 'string') {
          throw badRequest('briefMarkdown must be a string');
        }
        if (body.brief !== undefined && typeof body.brief !== 'string') {
          throw badRequest('brief must be a string');
        }
        const destination =
          body.destination !== undefined ? parseDestinationStrict(body.destination) : 'manager';
        const parentCandidate =
          body.parentDemandId ?? body.demandId ?? body.targetDemandId;
        if (parentCandidate !== undefined && typeof parentCandidate !== 'string') {
          throw badRequest('parentDemandId must be a string');
        }
        return createDemandInternal(space, {
          title: body.title,
          ...(typeof body.goal === 'string' ? { goal: body.goal } : {}),
          ...(typeof body.briefMarkdown === 'string'
            ? { briefMarkdown: body.briefMarkdown }
            : typeof body.brief === 'string'
              ? { briefMarkdown: body.brief }
              : {}),
          destination,
          ...(typeof parentCandidate === 'string' ? { parentDemandId: parentCandidate } : {})
        });
      });

      app.patch('/api/task-spaces/:spaceId/demands/:demandId', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const demandId = requireParam(request.params, 'demandId');
        const space = getSpaceOrThrow(spaceId);
        const body = optionalRecord(request.body);
        return patchDemandInternal(space, demandId, body, { allowPromote: true });
      });

      app.post('/api/task-spaces/:spaceId/demands/:demandId/resolve-gate', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const demandId = requireParam(request.params, 'demandId');
        const space = getSpaceOrThrow(spaceId);
        const body = optionalRecord(request.body);
        return resolveGateInternal(space, demandId, body);
      });

      app.post('/api/task-spaces/:spaceId/subtopics', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const space = getSpaceOrThrow(spaceId);
        const body = asRecord(request.body);
        const demandIdRaw = body.demandId ?? body.demand;
        if (typeof demandIdRaw !== 'string' || demandIdRaw.trim().length === 0) {
          throw badRequest('demandId must be a non-empty string');
        }
        if (body.title !== undefined && typeof body.title !== 'string') {
          throw badRequest('title must be a string');
        }
        if (body.slug !== undefined && typeof body.slug !== 'string') {
          throw badRequest('slug must be a string');
        }
        if (body.branch !== undefined && typeof body.branch !== 'string') {
          throw badRequest('branch must be a string');
        }
        const description =
          typeof body.description === 'string'
            ? body.description
            : typeof body.spec === 'string'
              ? body.spec
              : typeof body.instructions === 'string'
                ? body.instructions
                : undefined;
        return await ensureSubtopicInternal(space, {
          demandId: demandIdRaw.trim(),
          ...(typeof body.title === 'string' ? { title: body.title } : {}),
          ...(typeof body.slug === 'string' ? { slug: body.slug } : {}),
          ...(typeof body.branch === 'string' ? { branch: body.branch } : {}),
          ...(description !== undefined ? { description } : {})
        });
      });

      app.post('/api/task-spaces/:spaceId/subtopics/:subtopicId/dispatch', async (request, reply) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const subtopicId = requireParam(request.params, 'subtopicId');
        const space = getSpaceOrThrow(spaceId);
        const subtopic = getSubtopicOrThrow(space, subtopicId);
        const body = asRecord(request.body);
        const profileRaw = body.profileId ?? body.profile ?? body.role;
        if (typeof profileRaw !== 'string' || profileRaw.trim().length === 0) {
          throw badRequest('profileId must be a non-empty string');
        }
        if (body.prompt !== undefined && typeof body.prompt !== 'string') {
          throw badRequest('prompt must be a string');
        }
        if (body.instructions !== undefined && typeof body.instructions !== 'string') {
          throw badRequest('instructions must be a string');
        }
        if (body.runtimeId !== undefined && typeof body.runtimeId !== 'string') {
          throw badRequest('runtimeId must be a string');
        }
        if (body.model !== undefined && typeof body.model !== 'string') {
          throw badRequest('model must be a string');
        }
        const demand = getDemandOrThrow(space, subtopic.demandId);
        const prompt =
          typeof body.prompt === 'string'
            ? body.prompt
            : typeof body.instructions === 'string'
              ? body.instructions
              : undefined;
        const result = await dispatchPeerToSubtopic(space, demand, subtopic, {
          profileId: profileRaw.trim(),
          ...(prompt !== undefined ? { prompt } : {}),
          ...(typeof body.runtimeId === 'string' ? { runtimeId: body.runtimeId } : {}),
          ...(typeof body.model === 'string' ? { model: body.model } : {})
        });
        return reply.code(202).send(result);
      });

      app.get('/api/task-spaces/:spaceId/subtopics/:subtopicId/diff', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const subtopicId = requireParam(request.params, 'subtopicId');
        const space = getSpaceOrThrow(spaceId);
        const subtopic = getSubtopicOrThrow(space, subtopicId);
        const run = await ensureRun(space);
        const anchor = await ensureSubtopicAnchorLease(space, run, subtopic);
        let patchSummary;
        try {
          patchSummary = await run.worktrees.inspectWorkspacePatch(anchor.leaseId, {
            maxBytes: MAX_PATCH_BYTES,
            includeCommittedBranchChanges: true
          });
        } catch (err) {
          if (
            err instanceof OrchestrationWorktreeError ||
            err instanceof OrchestrationNotFoundError
          ) {
            return {
              diffStat: {
                leaseId: subtopic.subtopicId,
                cwd: null,
                changedFiles: [],
                totalAdditions: 0,
                totalDeletions: 0,
                clean: true
              },
              patch: '',
              diff: '',
              patchTruncated: false,
              baseCommit: subtopic.baseCommit,
              headCommit: null,
              mergeBase: null,
              cwd: null,
              branch: subtopic.branch,
              subtopicId,
              demandId: subtopic.demandId
            };
          }
          throw err;
        }
        return {
          diffStat: {
            ...patchSummary.diffStat,
            leaseId: subtopic.subtopicId,
            cwd: patchSummary.cwd
          },
          patch: patchSummary.patch,
          diff: patchSummary.patch,
          patchTruncated: patchSummary.patchTruncated,
          baseCommit: patchSummary.baseCommit,
          headCommit: patchSummary.headCommit,
          mergeBase: patchSummary.mergeBase,
          cwd: patchSummary.cwd,
          branch: subtopic.branch,
          subtopicId,
          demandId: subtopic.demandId
        };
      });

      app.post('/api/task-spaces/:spaceId/subtopics/:subtopicId/recall', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const subtopicId = requireParam(request.params, 'subtopicId');
        const space = getSpaceOrThrow(spaceId);
        const subtopic = getSubtopicOrThrow(space, subtopicId);
        const body = asRecord(request.body);
        if (typeof body.profileId !== 'string' || body.profileId.trim().length === 0) {
          throw badRequest('profileId must be a non-empty string');
        }
        if (body.prompt !== undefined && typeof body.prompt !== 'string') {
          throw badRequest('prompt must be a string');
        }
        return await recallSubtopicInternal(space, subtopic, {
          profileId: body.profileId.trim(),
          ...(typeof body.prompt === 'string' ? { prompt: body.prompt } : {})
        });
      });

      app.post('/api/task-spaces/presence', async (request) => {
        const body = asRecord(request.body);
        if (typeof body.chatId !== 'string' || body.chatId.trim().length === 0) {
          throw badRequest('chatId must be a non-empty string');
        }
        if (typeof body.active !== 'boolean') {
          throw badRequest('active must be a boolean');
        }
        if (
          body.reason !== undefined &&
          body.reason !== null &&
          typeof body.reason !== 'string'
        ) {
          throw badRequest('reason must be a string');
        }
        const chatId = body.chatId.trim();
        const reason = typeof body.reason === 'string' ? body.reason : null;
        const result = await setManagerPresenceInternal(chatId, body.active, reason);
        return {
          ok: true,
          chatId,
          active: body.active,
          presence: result.presence,
          inboxCount: result.inboxCount,
          ...(result.flushResult !== null
            ? {
                flushed: result.flushResult.delivered,
                delivered: result.flushResult.delivered,
                held: result.flushResult.held,
                count: result.flushResult.count,
                receipts: result.flushResult.receipts,
                result: result.flushResult
              }
            : {})
        };
      });

      app.get('/api/task-spaces/inbox', async (request) => {
        const query = optionalRecord(request.query, 'Query parameters');
        if (typeof query.chatId !== 'string' || query.chatId.trim().length === 0) {
          throw badRequest('chatId query parameter is required');
        }
        const chatId = query.chatId.trim();
        return getManagerInboxSnapshot(chatId);
      });

      app.post('/api/task-spaces/inbox/flush', async (request) => {
        const body = asRecord(request.body);
        if (typeof body.chatId !== 'string' || body.chatId.trim().length === 0) {
          throw badRequest('chatId must be a non-empty string');
        }
        const chatId = body.chatId.trim();
        const result = await flushManagerInboxInternal(chatId);
        const snapshot = await getManagerInboxSnapshot(chatId);
        const inbox = Array.isArray(snapshot.receipts)
          ? (snapshot.receipts as WakeupReceipt[])
          : [];
        return {
          chatId,
          flushed: result.delivered,
          delivered: result.delivered,
          held: result.held,
          count: result.count,
          message: result.message ?? null,
          inbox,
          inboxCount: inbox.length,
          presence: snapshot.presence,
          result
        };
      });

      // ---- L4 UI U2 project-keyed task-space bridge routes ----

      app.get('/api/task-space/summaries', async () => {
        const summaries: Array<Record<string, unknown>> = [];
        for (const space of Object.values(spaces)) {
          const tasks = await buildUiTasks(space);
          const demands = Object.values(space.demands).map((demand) =>
            buildUiDemand(space, demand, tasks)
          );
          const taskNeedsMe = tasks.filter(
            (task) => (task.effectiveStatus ?? task.status) === 'needs_me'
          ).length;
          const demandNeedsMe = demands.filter(
            (demand) =>
              demand.effectiveStatus === 'awaiting_plan' ||
              demand.effectiveStatus === 'awaiting_merge' ||
              demand.effectiveStatus === 'blocked'
          ).length;
          summaries.push({
            projectKey: canonicalProjectKey(space.projectPath),
            displayName: space.title,
            total: tasks.length,
            inProgress: tasks.filter((task) => (task.effectiveStatus ?? task.status) === 'in_progress').length,
            needsMe: taskNeedsMe + demandNeedsMe,
            activeDemands: demands.filter(
              (demand) => demand.status !== 'inbox' && demand.status !== 'archived'
            ).length,
            updatedAt: space.updatedAt
          });
        }
        summaries.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
        return { ok: true, data: summaries };
      });

      app.get('/api/task-space/board', async (request) => {
        const query = optionalRecord(request.query, 'Query parameters');
        const space = await resolveUiSpace(query.project, request);
        return { ok: true, data: await buildUiBoard(space) };
      });

      app.patch('/api/task-space/board', async (request) => {
        const body = asRecord(request.body);
        const space = await resolveUiSpace(body.project, request);
        if (body.expectedRevision !== undefined) {
          if (
            typeof body.expectedRevision !== 'number' ||
            !Number.isInteger(body.expectedRevision) ||
            body.expectedRevision < 1
          ) {
            throw badRequest('expectedRevision must be a positive integer');
          }
          if (body.expectedRevision !== space.revision) {
            throw conflict(
              `Board revision conflict: expected ${body.expectedRevision}, current ${space.revision}`,
              'revision_conflict'
            );
          }
        }
        const now = new Date().toISOString();
        if (body.conventions !== undefined) {
          if (typeof body.conventions !== 'object' || body.conventions === null || Array.isArray(body.conventions)) {
            throw badRequest('conventions must be an object');
          }
          const rawConv = body.conventions as Record<string, unknown>;
          if (rawConv.autonomyMode !== undefined) {
            const mode = parseAutonomyModeStrict(rawConv.autonomyMode);
            space.autonomyMode = mode;
            if (space.agentPool.managerChatId) {
              chatMetadataStore.upsert(space.agentPool.managerChatId, { autonomyMode: mode });
            }
          }
          const convPatch: Record<string, unknown> = { ...rawConv };
          delete convPatch.autonomyMode;
          if (Array.isArray(rawConv.docPaths)) {
            convPatch.documents = rawConv.docPaths;
          }
          delete convPatch.docPaths;
          try {
            space.conventions = applyConventionsPatch(space.conventions, convPatch);
          } catch (err) {
            throw badRequest(err instanceof Error ? err.message : String(err));
          }
          if (Array.isArray(rawConv.docPaths)) {
            space.conventions.documents = (rawConv.docPaths as unknown[])
              .filter((entry): entry is string => typeof entry === 'string')
              .map((entry) => entry.trim())
              .filter((entry) => entry.length > 0);
            space.conventions.detectedDocuments = [...space.conventions.documents];
          }
        }
        if (body.projectOverview !== undefined) {
          if (
            typeof body.projectOverview !== 'object' ||
            body.projectOverview === null ||
            Array.isArray(body.projectOverview)
          ) {
            throw badRequest('projectOverview must be an object');
          }
          const patch = body.projectOverview as Record<string, unknown>;
          if (patch.summary !== undefined) {
            if (typeof patch.summary !== 'string') throw badRequest('projectOverview.summary must be a string');
            space.projectOverview.summary = patch.summary;
          }
          for (const key of ['milestones', 'notes', 'workstreams'] as const) {
            if (patch[key] !== undefined) {
              if (!Array.isArray(patch[key])) {
                throw badRequest(`projectOverview.${key} must be an array`);
              }
              space.projectOverview[key] = [...(patch[key] as unknown[])];
            }
          }
        }
        if (body.managerRoleId !== undefined) {
          if (body.managerRoleId !== null && typeof body.managerRoleId !== 'string') {
            throw badRequest('managerRoleId must be a string or null');
          }
          if (typeof body.managerRoleId === 'string' && body.managerRoleId.trim().length > 0) {
            const id = body.managerRoleId.trim();
            if (!profiles.getProfile(id)) throw notFound(`Profile not found: ${id}`, 'profile_not_found');
            space.agentPool.managerProfileId = id;
            roleMetadataStore.setStudioAuthority(id, true);
          } else {
            space.agentPool.managerProfileId = '';
          }
        }
        if (body.managerChatId !== undefined) {
          if (body.managerChatId !== null && typeof body.managerChatId !== 'string') {
            throw badRequest('managerChatId must be a string or null');
          }
          space.agentPool.managerChatId =
            typeof body.managerChatId === 'string' && body.managerChatId.trim().length > 0
              ? body.managerChatId.trim()
              : null;
        }
        if (body.agentPool !== undefined) {
          if (typeof body.agentPool !== 'object' || body.agentPool === null || Array.isArray(body.agentPool)) {
            throw badRequest('agentPool must be an object');
          }
          const poolPatch = body.agentPool as Record<string, unknown>;
          if (poolPatch.mode !== undefined) {
            if (poolPatch.mode === 'selected') space.agentPool.mode = 'selected';
            else if (poolPatch.mode === 'all_active' || poolPatch.mode === 'all') space.agentPool.mode = 'all';
            else throw badRequest('agentPool.mode must be all_active or selected');
          }
          const allowedRaw = poolPatch.allowedRoleIds ?? poolPatch.allowedProfileIds;
          if (allowedRaw !== undefined) {
            if (!Array.isArray(allowedRaw) || allowedRaw.some((entry) => typeof entry !== 'string')) {
              throw badRequest('agentPool.allowedRoleIds must be an array of strings');
            }
            space.agentPool.allowedProfileIds = [
              ...new Set((allowedRaw as string[]).map((entry) => entry.trim()).filter(Boolean))
            ];
          }
          if (poolPatch.recruitingPolicy !== undefined) {
            if (
              poolPatch.recruitingPolicy !== 'confirm_permanent_allow_ephemeral' &&
              poolPatch.recruitingPolicy !== 'pool_only' &&
              poolPatch.recruitingPolicy !== 'allow_permanent'
            ) {
              throw badRequest('agentPool.recruitingPolicy is invalid');
            }
            space.uiAgentPool.recruitingPolicy = poolPatch.recruitingPolicy;
          }
          for (const key of ['defaultReviewerRoleId', 'defaultVerifierRoleId'] as const) {
            if (poolPatch[key] !== undefined) {
              if (poolPatch[key] !== null && typeof poolPatch[key] !== 'string') {
                throw badRequest(`agentPool.${key} must be a string or null`);
              }
              space.uiAgentPool[key] =
                typeof poolPatch[key] === 'string' && (poolPatch[key] as string).trim().length > 0
                  ? (poolPatch[key] as string).trim()
                  : null;
            }
          }
          space.agentPool.updatedAt = now;
        }
        bumpSpaceRevision(space);
        saveIndex();
        publishUiEvent('task_space.updated', { projectKey: canonicalProjectKey(space.projectPath) });
        return { ok: true, data: await buildUiBoard(space) };
      });

      app.post('/api/task-space/demands', async (request) => {
        const body = asRecord(request.body);
        const space = await resolveUiSpace(body.project, request);
        if (typeof body.title !== 'string' || body.title.trim().length === 0) {
          throw badRequest('title must be a non-empty string');
        }
        if (body.briefMarkdown !== undefined && typeof body.briefMarkdown !== 'string') {
          throw badRequest('briefMarkdown must be a string');
        }
        const statusRaw = typeof body.status === 'string' ? body.status : 'active';
        const isInbox = statusRaw === 'inbox' || statusRaw === 'memo' || body.destination === 'memo';
        const now = new Date().toISOString();
        const demandId = `dmd_${randomUUID()}`;
        const title = body.title.trim();
        const goal = typeof body.goal === 'string' && body.goal.trim().length > 0 ? body.goal.trim() : title;
        const briefMarkdown =
          typeof body.briefMarkdown === 'string' && body.briefMarkdown.trim().length > 0
            ? body.briefMarkdown
            : goal;
        let internalStatus: DemandStatus;
        if (isInbox) internalStatus = 'memo';
        else if (statusRaw === 'awaiting_plan') internalStatus = 'awaiting_plan';
        else if (statusRaw === 'awaiting_merge') internalStatus = 'awaiting_merge';
        else if (statusRaw === 'archived') internalStatus = 'archived';
        else internalStatus = 'in_progress';
        const demand: DemandRecord = {
          demandId,
          spaceId: space.spaceId,
          title,
          goal,
          briefMarkdown,
          destination: isInbox ? 'memo' : 'manager',
          parentDemandId: null,
          status: internalStatus,
          planMarkdown: null,
          planSummary: null,
          ephemeralProfileIds: [],
          subtopicIds: [],
          createdAt: now,
          updatedAt: now,
          archivedAt: internalStatus === 'archived' ? now : null,
          completedAt: null
        };
        space.demands[demandId] = demand;
        space.uiDemandExtras[demandId] = {
          revision: 1,
          leadRoleId: typeof body.leadRoleId === 'string' && body.leadRoleId.trim().length > 0 ? body.leadRoleId.trim() : null,
          isolatedExperiment: body.isolatedExperiment === true,
          nextStepOwner: isInbox ? 'none' : 'manager',
          nextStepText: isInbox ? '待整理' : '',
          nextStepUpdatedAt: now,
          ...(typeof body.planSummary === 'string' ? { planSummary: body.planSummary } : {})
        };
        bumpSpaceRevision(space);
        saveIndex();
        if (
          !isInbox &&
          body.dispatchToManager === true &&
          space.agentPool.managerProfileId &&
          profiles.getProfile(space.agentPool.managerProfileId)
        ) {
          try {
            const manager = await ensureManagerChat(space);
            await sendManagerPrompt(
              space,
              buildManagerDemandPrompt(space, demand, manager.chatId, 'created'),
              { queueIfBusy: true }
            );
          } catch {
            // Manager wakeup is best effort.
          }
        }
        notifyTaskSpaceUiChanged(space);
        const tasks = await buildUiTasks(space);
        return {
          ok: true,
          data: {
            demand: buildUiDemand(space, demand, tasks),
            demandId,
            spaceId: space.spaceId
          }
        };
      });

      app.get('/api/task-space/demands/:demandId', async (request) => {
        const demandId = requireParam(request.params, 'demandId');
        const query = optionalRecord(request.query, 'Query parameters');
        const { space, demand } = findUiSpaceForDemand(demandId, query.project);
        const tasks = await buildUiTasks(space);
        const bound = tasks.filter((task) => task.demandId === demandId);
        return {
          ok: true,
          data: {
            demand: buildUiDemand(space, demand, tasks),
            tasks: bound,
            shares: []
          }
        };
      });

      app.patch('/api/task-space/demands/:demandId', async (request) => {
        const demandId = requireParam(request.params, 'demandId');
        const body = asRecord(request.body);
        const { space, demand } = findUiSpaceForDemand(demandId, body.project);
        const extras = space.uiDemandExtras[demandId] ?? { revision: 1 };
        if (body.expectedRevision !== undefined) {
          if (
            typeof body.expectedRevision !== 'number' ||
            !Number.isInteger(body.expectedRevision) ||
            body.expectedRevision < 1
          ) {
            throw badRequest('expectedRevision must be a positive integer');
          }
          const currentRevision =
            typeof extras.revision === 'number' && extras.revision >= 1 ? extras.revision : 1;
          if (body.expectedRevision !== currentRevision) {
            throw conflict(
              `Demand revision conflict: expected ${body.expectedRevision}, current ${currentRevision}`,
              'revision_conflict'
            );
          }
        }
        const now = new Date().toISOString();
        if (body.title !== undefined) {
          if (typeof body.title !== 'string' || body.title.trim().length === 0) {
            throw badRequest('title must be a non-empty string');
          }
          demand.title = body.title.trim();
        }
        if (body.goal !== undefined) {
          if (typeof body.goal !== 'string') throw badRequest('goal must be a string');
          demand.goal = body.goal.trim();
        }
        if (body.briefMarkdown !== undefined || body.brief !== undefined) {
          const raw = body.briefMarkdown ?? body.brief;
          if (typeof raw !== 'string') throw badRequest('briefMarkdown must be a string');
          demand.briefMarkdown = raw;
        }
        if (body.planMarkdown !== undefined || body.plan !== undefined) {
          const raw = body.planMarkdown ?? body.plan;
          if (typeof raw !== 'string') throw badRequest('planMarkdown must be a string');
          demand.planMarkdown = raw;
        }
        if (body.planSummary !== undefined) {
          if (typeof body.planSummary !== 'string') throw badRequest('planSummary must be a string');
          demand.planSummary = body.planSummary;
        }
        if (body.status !== undefined) {
          const nextStatus = mapUiDemandStatusToInternal(body.status);
          if (!nextStatus) throw badRequest('status is invalid');
          if (nextStatus === 'memo' && demand.status !== 'memo') {
            throw badRequest('Cannot move a demand back to inbox');
          }
          if (demand.status === 'memo' && nextStatus !== 'memo') {
            demand.destination = 'manager';
            if (nextStatus === 'in_progress') {
              demand.status = 'in_progress';
              demand.archivedAt = null;
              demand.completedAt = null;
            } else {
              demand.status = nextStatus;
            }
          } else {
            demand.status = nextStatus;
            if (nextStatus === 'archived') {
              demand.archivedAt = now;
              archiveEphemeralForDemand(space, demand);
            } else if (nextStatus === 'done') {
              demand.completedAt = now;
              demand.archivedAt = null;
            } else if (nextStatus === 'in_progress') {
              demand.archivedAt = null;
              demand.completedAt = null;
              roleMetadataStore.unarchiveEphemeralForDemand(demand.demandId);
            }
          }
        }
        for (const key of ['nextStepText', 'nextStepOwner', 'mergeSummary', 'autonomyModeOverride'] as const) {
          if (body[key] !== undefined) {
            if (body[key] !== null && typeof body[key] !== 'string') {
              throw badRequest(`${key} must be a string or null`);
            }
            if (body[key] === null) delete extras[key];
            else extras[key] = body[key];
          }
        }
        if (body.nextStepText !== undefined || body.nextStepOwner !== undefined) {
          extras.nextStepUpdatedAt = now;
        }
        if (body.branches !== undefined) {
          if (!Array.isArray(body.branches) || body.branches.some((entry) => typeof entry !== 'string')) {
            throw badRequest('branches must be an array of strings');
          }
          extras.branches = [...(body.branches as string[])];
        }
        if (body.allowPaths !== undefined) {
          if (!Array.isArray(body.allowPaths) || body.allowPaths.some((entry) => typeof entry !== 'string')) {
            throw badRequest('allowPaths must be an array of strings');
          }
          extras.allowPaths = [...(body.allowPaths as string[])];
        }
        if (body.isolatedExperiment !== undefined) {
          if (typeof body.isolatedExperiment !== 'boolean') {
            throw badRequest('isolatedExperiment must be a boolean');
          }
          extras.isolatedExperiment = body.isolatedExperiment;
        }
        if (body.leadRoleId !== undefined) {
          if (body.leadRoleId !== null && typeof body.leadRoleId !== 'string') {
            throw badRequest('leadRoleId must be a string or null');
          }
          extras.leadRoleId = body.leadRoleId;
        }
        extras.revision = (typeof extras.revision === 'number' ? extras.revision : 1) + 1;
        space.uiDemandExtras[demandId] = extras;
        demand.updatedAt = now;
        bumpSpaceRevision(space);
        saveIndex();
        notifyTaskSpaceUiChanged(space);
        const tasks = await buildUiTasks(space);
        return {
          ok: true,
          data: {
            demand: buildUiDemand(space, demand, tasks),
            demandId,
            spaceId: space.spaceId
          }
        };
      });

      app.post('/api/task-space/demands/:demandId/gate', async (request) => {
        const demandId = requireParam(request.params, 'demandId');
        const body = asRecord(request.body);
        const { space, demand } = findUiSpaceForDemand(demandId, body.project);
        const extras = space.uiDemandExtras[demandId] ?? { revision: 1 };
        if (body.expectedRevision !== undefined) {
          if (
            typeof body.expectedRevision !== 'number' ||
            !Number.isInteger(body.expectedRevision) ||
            body.expectedRevision < 1
          ) {
            throw badRequest('expectedRevision must be a positive integer');
          }
          const currentRevision =
            typeof extras.revision === 'number' && extras.revision >= 1 ? extras.revision : 1;
          if (body.expectedRevision !== currentRevision) {
            throw conflict(
              `Demand revision conflict: expected ${body.expectedRevision}, current ${currentRevision}`,
              'revision_conflict'
            );
          }
        }
        const action = typeof body.action === 'string' ? body.action.trim() : '';
        const allowedActions = [
          'approve_plan',
          'approve_merge',
          'set_isolated',
          'archive',
          'rework',
          'reopen'
        ];
        if (!allowedActions.includes(action)) {
          throw badRequest(
            'action must be approve_plan, approve_merge, set_isolated, archive, rework, or reopen'
          );
        }
        const now = new Date().toISOString();
        let result: Record<string, unknown> = {};
        if (action === 'set_isolated') {
          if (body.isolatedExperiment !== undefined && typeof body.isolatedExperiment !== 'boolean') {
            throw badRequest('isolatedExperiment must be a boolean');
          }
          extras.isolatedExperiment =
            typeof body.isolatedExperiment === 'boolean'
              ? body.isolatedExperiment
              : extras.isolatedExperiment !== true;
        } else if (action === 'archive') {
          if (demand.status === 'archived') {
            throw conflict('Demand is already archived', 'demand_archived');
          }
          demand.status = 'archived';
          demand.archivedAt = now;
          demand.updatedAt = now;
          archiveEphemeralForDemand(space, demand);
          await syncResolveL3DemandGates(
            space,
            demandId,
            ['awaiting_plan', 'awaiting_merge', 'worker_ask'],
            'Demand archived'
          );
        } else if (action === 'reopen') {
          demand.status = 'in_progress';
          demand.archivedAt = null;
          demand.completedAt = null;
          demand.destination = 'manager';
          demand.updatedAt = now;
          roleMetadataStore.unarchiveEphemeralForDemand(demand.demandId);
          for (const subtopic of collectDemandSubtopics(space, demand.demandId)) {
            if (subtopic.status === 'archived') {
              subtopic.status = 'active';
              subtopic.archivedAt = null;
              subtopic.updatedAt = now;
            }
          }
        } else if (action === 'approve_plan') {
          const rawDraftIds = Array.isArray(body.approvedRoleDraftIds)
            ? (body.approvedRoleDraftIds as unknown[]).filter((entry): entry is string => typeof entry === 'string')
            : [];
          const proposalIds = rawDraftIds.length > 0
            ? rawDraftIds
            : Object.values(space.proposals)
                .filter((proposal) => proposal.demandId === demandId && proposal.status === 'pending')
                .map((proposal) => proposal.proposalId);
          for (const proposalId of proposalIds) {
            const proposal = space.proposals[proposalId];
            if (proposal && proposal.status === 'pending') approveProposal(space, proposal);
          }
          if (demand.status === 'awaiting_plan') {
            result = await resolveGateInternal(space, demandId, {
              decision: 'approve',
              approvedProposalIds: proposalIds
            });
          } else {
            demand.status = 'in_progress';
            demand.updatedAt = now;
            result = {
              approved: true,
              decision: 'approve',
              status: demand.status,
              approvedProposals: proposalIds
            };
          }
        } else if (action === 'approve_merge') {
          if (demand.status === 'awaiting_merge') {
            result = await resolveGateInternal(space, demandId, {
              decision: 'approve',
              ...(body.archiveOnly !== undefined ? { archiveOnly: body.archiveOnly } : {}),
              ...(typeof body.subtopicId === 'string' ? { subtopicId: body.subtopicId } : {})
            });
          } else {
            demand.status = 'done';
            demand.completedAt = now;
            demand.archivedAt = null;
            demand.updatedAt = now;
            archiveEphemeralForDemand(space, demand);
            result = { approved: true, decision: 'merge', status: demand.status };
          }
        } else if (action === 'rework') {
          const feedback =
            typeof body.summary === 'string'
              ? body.summary
              : typeof body.note === 'string'
                ? body.note
                : typeof body.feedback === 'string'
                  ? body.feedback
                  : '';
          if (demand.status === 'awaiting_merge') {
            result = await resolveGateInternal(space, demandId, {
              decision: 'rework',
              ...(feedback.trim().length > 0 ? { feedback } : {})
            });
          } else {
            demand.status = 'in_progress';
            demand.updatedAt = now;
            for (const subtopic of collectDemandSubtopics(space, demand.demandId)) {
              if (subtopic.status === 'awaiting_merge') {
                subtopic.status = 'active';
                subtopic.updatedAt = now;
              }
            }
            result = { approved: false, decision: 'rework', status: demand.status };
          }
        }
        extras.revision = (typeof extras.revision === 'number' ? extras.revision : 1) + 1;
        space.uiDemandExtras[demandId] = extras;
        demand.updatedAt = demand.updatedAt || now;
        bumpSpaceRevision(space);
        saveIndex();
        notifyTaskSpaceUiChanged(space);
        const tasks = await buildUiTasks(space);
        return {
          ok: true,
          data: {
            ...result,
            demand: buildUiDemand(space, demand, tasks),
            demandId,
            spaceId: space.spaceId
          }
        };
      });

      app.post('/api/task-space/tasks', async (request) => {
        const body = asRecord(request.body);
        const space = await resolveUiSpace(body.project, request);
        if (typeof body.title !== 'string' || body.title.trim().length === 0) {
          throw badRequest('title must be a non-empty string');
        }
        const demandId =
          typeof body.demandId === 'string' && body.demandId.trim().length > 0
            ? body.demandId.trim()
            : null;
        if (demandId && !space.demands[demandId]) {
          throw notFound(`Demand not found: ${demandId}`, 'demand_not_found');
        }
        const now = new Date().toISOString();
        const taskId = `tsk_${randomUUID()}`;
        const statusRaw = typeof body.status === 'string' ? body.status : 'backlog';
        const status =
          statusRaw === 'backlog' ||
          statusRaw === 'in_progress' ||
          statusRaw === 'done' ||
          statusRaw === 'needs_me'
            ? statusRaw
            : 'backlog';
        const extras: Record<string, unknown> = {
          taskId,
          projectKey: canonicalProjectKey(space.projectPath),
          title: body.title.trim(),
          category: typeof body.category === 'string' ? body.category : 'feature',
          status,
          effectiveStatus: status,
          needsMeReason: status === 'needs_me' ? (typeof body.needsMeReason === 'string' ? body.needsMeReason : 'manual') : null,
          effectiveNeedsMeReason: status === 'needs_me' ? (typeof body.needsMeReason === 'string' ? body.needsMeReason : 'manual') : null,
          goalSummary: typeof body.goalSummary === 'string' ? body.goalSummary : '',
          progressSummary: typeof body.progressSummary === 'string' ? body.progressSummary : '',
          ownerRoleId: typeof body.ownerRoleId === 'string' ? body.ownerRoleId : null,
          activeChatId: typeof body.activeChatId === 'string' ? body.activeChatId : null,
          activeDispatchId: null,
          worktreePath: typeof body.worktreePath === 'string' ? body.worktreePath : null,
          branch: typeof body.branch === 'string' ? body.branch : null,
          subtopic: typeof body.subtopic === 'string' ? body.subtopic : null,
          demandId,
          dependsOnTaskIds: Array.isArray(body.dependsOnTaskIds)
            ? body.dependsOnTaskIds.filter((entry): entry is string => typeof entry === 'string')
            : [],
          commitSha: typeof body.commitSha === 'string' ? body.commitSha : null,
          verificationStatus:
            typeof body.verificationStatus === 'string' ? body.verificationStatus : 'unverified',
          verificationSummary:
            typeof body.verificationSummary === 'string' ? body.verificationSummary : '',
          sortOrder: typeof body.sortOrder === 'number' ? body.sortOrder : Date.now(),
          revision: 1,
          archivedAt: null,
          createdAt: now,
          updatedAt: now
        };
        space.uiTaskExtras[taskId] = extras;
        bumpSpaceRevision(space);
        saveIndex();
        publishUiEvent('task_space.updated', { projectKey: canonicalProjectKey(space.projectPath) });
        const tasks = await buildUiTasks(space);
        const task = tasks.find((entry) => entry.taskId === taskId) ?? extras;
        return { ok: true, data: { task, taskId, spaceId: space.spaceId } };
      });

      app.get('/api/task-space/tasks/:taskId', async (request) => {
        const taskId = requireParam(request.params, 'taskId');
        const query = optionalRecord(request.query, 'Query parameters');
        const { space } = findUiSpaceForTask(taskId, query.project);
        const tasks = await buildUiTasks(space);
        const task = tasks.find((entry) => entry.taskId === taskId);
        if (!task) throw notFound(`Task not found: ${taskId}`, 'task_not_found');
        const board = await buildUiBoard(space);
        return {
          ok: true,
          data: {
            task,
            space: board.space,
            handoffs: space.uiHandoffs[taskId] ?? [],
            shares: []
          }
        };
      });

      app.patch('/api/task-space/tasks/:taskId', async (request) => {
        const taskId = requireParam(request.params, 'taskId');
        const body = asRecord(request.body);
        const { space, extras: foundExtras } = findUiSpaceForTask(taskId, body.project);
        const extras = foundExtras ?? {};
        if (body.expectedRevision !== undefined) {
          if (
            typeof body.expectedRevision !== 'number' ||
            !Number.isInteger(body.expectedRevision) ||
            body.expectedRevision < 1
          ) {
            throw badRequest('expectedRevision must be a positive integer');
          }
          const currentRevision =
            typeof extras.revision === 'number' && extras.revision >= 1 ? extras.revision : 1;
          if (body.expectedRevision !== currentRevision) {
            throw conflict(
              `Task revision conflict: expected ${body.expectedRevision}, current ${currentRevision}`,
              'revision_conflict'
            );
          }
        }
        const now = new Date().toISOString();
        const stringFields = [
          'title',
          'category',
          'goalSummary',
          'progressSummary',
          'subtopic',
          'commitSha',
          'verificationStatus',
          'verificationSummary',
          'ownerRoleId',
          'activeChatId',
          'worktreePath',
          'branch'
        ] as const;
        for (const key of stringFields) {
          if (body[key] !== undefined) {
            if (body[key] !== null && typeof body[key] !== 'string') {
              throw badRequest(`${key} must be a string or null`);
            }
            extras[key] = body[key];
          }
        }
        if (body.demandId !== undefined) {
          if (body.demandId !== null && typeof body.demandId !== 'string') {
            throw badRequest('demandId must be a string or null');
          }
          if (typeof body.demandId === 'string' && body.demandId.length > 0 && !space.demands[body.demandId]) {
            throw notFound(`Demand not found: ${body.demandId}`, 'demand_not_found');
          }
          extras.demandId = body.demandId;
        }
        if (body.status !== undefined) {
          if (
            body.status !== 'backlog' &&
            body.status !== 'in_progress' &&
            body.status !== 'done' &&
            body.status !== 'needs_me'
          ) {
            throw badRequest('status must be backlog, in_progress, done, or needs_me');
          }
          extras.status = body.status;
          extras.effectiveStatus = body.status;
          if (body.status !== 'needs_me' && body.needsMeReason === undefined) {
            extras.needsMeReason = null;
            extras.effectiveNeedsMeReason = null;
          }
        }
        if (body.needsMeReason !== undefined) {
          if (body.needsMeReason !== null && typeof body.needsMeReason !== 'string') {
            throw badRequest('needsMeReason must be a string or null');
          }
          extras.needsMeReason = body.needsMeReason;
          extras.effectiveNeedsMeReason = body.needsMeReason;
        }
        if (body.dependsOnTaskIds !== undefined) {
          if (
            !Array.isArray(body.dependsOnTaskIds) ||
            body.dependsOnTaskIds.some((entry) => typeof entry !== 'string')
          ) {
            throw badRequest('dependsOnTaskIds must be an array of strings');
          }
          extras.dependsOnTaskIds = [...(body.dependsOnTaskIds as string[])];
        }
        if (body.archived === true) {
          extras.archivedAt = now;
        } else if (body.archived === false) {
          extras.archivedAt = null;
        }
        if (body.archivedAt !== undefined) {
          if (body.archivedAt !== null && typeof body.archivedAt !== 'string') {
            throw badRequest('archivedAt must be a string or null');
          }
          extras.archivedAt = body.archivedAt;
        }
        extras.revision = (typeof extras.revision === 'number' ? extras.revision : 1) + 1;
        extras.updatedAt = now;
        space.uiTaskExtras[taskId] = extras;
        bumpSpaceRevision(space);
        saveIndex();
        publishUiEvent('task_space.updated', { projectKey: canonicalProjectKey(space.projectPath) });
        const tasks = await buildUiTasks(space);
        const task = tasks.find((entry) => entry.taskId === taskId) ?? extras;
        return { ok: true, data: { task, taskId, spaceId: space.spaceId } };
      });

      app.post('/api/task-space/tasks/:taskId/handoff', async (request) => {
        const taskId = requireParam(request.params, 'taskId');
        const body = asRecord(request.body);
        const { space, extras: foundExtras } = findUiSpaceForTask(taskId, body.project);
        const extras = foundExtras ?? {};
        if (body.expectedRevision !== undefined) {
          if (
            typeof body.expectedRevision !== 'number' ||
            !Number.isInteger(body.expectedRevision) ||
            body.expectedRevision < 1
          ) {
            throw badRequest('expectedRevision must be a positive integer');
          }
          const currentRevision =
            typeof extras.revision === 'number' && extras.revision >= 1 ? extras.revision : 1;
          if (body.expectedRevision !== currentRevision) {
            throw conflict(
              `Task revision conflict: expected ${body.expectedRevision}, current ${currentRevision}`,
              'revision_conflict'
            );
          }
        }
        const kind = typeof body.kind === 'string' ? body.kind.trim() : '';
        const allowedKinds = [
          'assign_manager',
          'assign_role',
          'role_relay',
          'human_reply',
          'human_takeover',
          'review_verdict'
        ];
        if (!allowedKinds.includes(kind)) {
          throw badRequest(`kind must be one of ${allowedKinds.join(', ')}`);
        }
        const now = new Date().toISOString();
        const previousActiveChatId =
          typeof extras.activeChatId === 'string' && extras.activeChatId.length > 0
            ? extras.activeChatId
            : null;
        const toRoleId =
          typeof body.toRoleId === 'string' && body.toRoleId.trim().length > 0
            ? body.toRoleId.trim()
            : kind === 'assign_manager'
              ? space.agentPool.managerProfileId || 'manager'
              : typeof extras.ownerRoleId === 'string'
                ? extras.ownerRoleId
                : null;
        const toChatId =
          typeof body.toChatId === 'string' && body.toChatId.trim().length > 0
            ? body.toChatId.trim()
            : null;
        let branch = typeof extras.branch === 'string' ? extras.branch : null;
        let worktreePath = typeof extras.worktreePath === 'string' ? extras.worktreePath : null;
        let activeChatId = toChatId ?? (typeof extras.activeChatId === 'string' ? extras.activeChatId : null);
        if (kind === 'assign_manager' && !activeChatId && space.agentPool.managerProfileId && profiles.getProfile(space.agentPool.managerProfileId)) {
          try {
            const manager = await ensureManagerChat(space);
            activeChatId = manager.chatId;
          } catch {
            // Manager chat creation is best effort.
          }
        }
        if (body.createWorktree === true && kind !== 'human_takeover') {
          const baseBranch =
            typeof body.baseBranch === 'string' && body.baseBranch.trim().length > 0
              ? body.baseBranch.trim()
              : space.conventions.baseBranch;
          const branchName =
            typeof body.branch === 'string' && body.branch.trim().length > 0
              ? body.branch.trim()
              : `${space.conventions.branchPrefix || 'feat/'}${slugifySubtopic(
                  typeof extras.title === 'string' ? extras.title : taskId
                )}-${taskId.slice(-6)}`;
          const run = await ensureRun(space);
          let lease: WorkspaceLease;
          try {
            lease = await run.worktrees.acquireWorkspace({
              baseDir: space.projectPath,
              ownerId: `handoff:${taskId}`,
              isolation: 'worktree',
              access: 'read-only',
              branchName,
              baseBranch,
              reuseExistingBranch: false,
              worktreeSlug: `${slugSafePart(space.spaceId)}/${slugSafePart(taskId)}`
            });
          } catch (err) {
            if (err instanceof OrchestrationValidationError) throw badRequest(err.message);
            if (err instanceof OrchestrationWorktreeError || err instanceof OrchestrationConflictError) {
              throw conflict(err.message, 'worktree_error');
            }
            throw err;
          }
          const targetPath = lease.cwd;
          branch = branchName;
          worktreePath = targetPath;
          extras.worktreeLeaseId = lease.leaseId;
          try {
            allowedRoots.registerRoot(targetPath);
          } catch {
            // Ignore registration failure.
          }
          if (!activeChatId && typeof chatPort?.createChat === 'function') {
            try {
              const createdChat = await chatPort.createChat({
                ...(toRoleId ? { profileId: toRoleId } : {}),
                cwd: targetPath,
                title:
                  typeof extras.title === 'string' && extras.title.length > 0
                    ? `${extras.title} · ${toRoleId ?? 'worker'}`
                    : undefined,
                spaceId: space.spaceId,
                demandId: typeof extras.demandId === 'string' ? extras.demandId : null,
                subtopic: typeof extras.subtopic === 'string' ? extras.subtopic : null,
                branch: branchName,
                worktreePath: targetPath,
                repoRoot: canonicalProjectKey(space.projectPath),
                isWorktree: true,
                roleKind: toRoleId === 'manager' ? 'manager' : 'worker'
              });
              activeChatId = createdChat.chatId;
            } catch {
              // Chat creation is best effort.
            }
          }
        } else if (typeof body.worktreePath === 'string' && body.worktreePath.trim().length > 0) {
          worktreePath = body.worktreePath.trim();
        }
        if (toRoleId) extras.ownerRoleId = toRoleId;
        if (activeChatId) extras.activeChatId = activeChatId;
        if (branch) extras.branch = branch;
        if (worktreePath) extras.worktreePath = worktreePath;
        if (typeof body.subtopic === 'string' && body.subtopic.trim().length > 0) {
          extras.subtopic = body.subtopic.trim();
        }
        if (kind === 'human_reply') {
          extras.status = 'in_progress';
          extras.effectiveStatus = 'in_progress';
          extras.needsMeReason = null;
          extras.effectiveNeedsMeReason = null;
          if (typeof body.note === 'string' && body.note.trim().length > 0) {
            extras.progressSummary = body.note.trim();
          }
        } else if (kind === 'human_takeover') {
          extras.status = 'in_progress';
          extras.effectiveStatus = 'in_progress';
          extras.needsMeReason = null;
          extras.effectiveNeedsMeReason = null;
          if (typeof body.note === 'string' && body.note.trim().length > 0) {
            extras.progressSummary = body.note.trim();
          }
        } else if (kind === 'review_verdict') {
          const verdict = typeof body.verdict === 'string' ? body.verdict.trim().toLowerCase() : 'approve';
          if (verdict === 'rework' || verdict === 'reject') {
            extras.status = 'in_progress';
            extras.effectiveStatus = 'in_progress';
            extras.verificationStatus = 'failed';
            extras.needsMeReason = null;
            extras.effectiveNeedsMeReason = null;
          } else {
            extras.status = 'done';
            extras.effectiveStatus = 'done';
            extras.verificationStatus = 'passed';
            extras.needsMeReason = null;
            extras.effectiveNeedsMeReason = null;
          }
        } else if (
          extras.status === 'backlog' ||
          extras.status === 'needs_me' ||
          extras.status === undefined
        ) {
          extras.status = 'in_progress';
          extras.effectiveStatus = 'in_progress';
          extras.needsMeReason = null;
          extras.effectiveNeedsMeReason = null;
        }
        let shareId: string | null = null;
        if (body.shareSourceChat === true && options.sharePort && previousActiveChatId && activeChatId) {
          try {
            const share = await options.sharePort.createShare({
              chatId: previousActiveChatId,
              mode: 'summary_and_index',
              targetKind: 'chat',
              targetChatId: activeChatId,
              deliveryMode: 'stage_draft',
              title: `任务交接 · ${typeof extras.title === 'string' ? extras.title : taskId}`
            });
            shareId = share.shareId;
          } catch {
            shareId = null;
          }
        }
        const handoff: UiHandoffRecord = {
          handoffId: `hof_${randomUUID()}`,
          taskId,
          kind,
          fromActor: typeof body.fromActor === 'string' ? body.fromActor : 'human',
          ...(toRoleId ? { toRoleId } : {}),
          ...(typeof body.note === 'string' ? { note: body.note } : {}),
          ...(branch ? { branch } : {}),
          ...(worktreePath ? { worktreePath } : {}),
          ...(shareId ? { shareId } : {}),
          createdAt: now
        };
        const existingHandoffs = space.uiHandoffs[taskId] ?? [];
        space.uiHandoffs[taskId] = [...existingHandoffs, handoff];
        extras.revision = (typeof extras.revision === 'number' ? extras.revision : 1) + 1;
        extras.updatedAt = now;
        space.uiTaskExtras[taskId] = extras;
        bumpSpaceRevision(space);
        saveIndex();
        publishUiEvent('task_space.updated', { projectKey: canonicalProjectKey(space.projectPath) });
        if (activeChatId) {
          publishChatEvent(activeChatId, {
            kind: 'chat_updated',
            sessionId: activeChatId,
            timestamp: now
          });
          publishUiEvent('chats.changed', { chatId: activeChatId });
        }
        const tasks = await buildUiTasks(space);
        const task = tasks.find((entry) => entry.taskId === taskId) ?? extras;
        return {
          ok: true,
          data: {
            task,
            handoff,
            handoffs: space.uiHandoffs[taskId],
            shareId,
            taskId,
            spaceId: space.spaceId
          }
        };
      });

      app.get('/api/task-space/ephemeral-roles', async (request) => {
        const query = optionalRecord(request.query, 'Query parameters');
        const projectSpace =
          typeof query.project === 'string' && query.project.trim().length > 0
            ? findUiSpaceByProject(query.project)
            : null;
        const items: Array<Record<string, unknown>> = [];
        for (const entry of roleMetadataStore.list()) {
          if (!entry.ephemeral) continue;
          const profile = profiles.getProfile(entry.profileId);
          let demandStatus: string | null = null;
          let spaceId: string | null = entry.ephemeral.spaceId;
          let projectKey: string | null = null;
          if (projectSpace) {
            if (entry.ephemeral.spaceId !== projectSpace.spaceId) continue;
            spaceId = projectSpace.spaceId;
            projectKey = canonicalProjectKey(projectSpace.projectPath);
            const demand = projectSpace.demands[entry.ephemeral.demandId];
            demandStatus = demand ? mapDemandStatusToUi(demand.status) : null;
          } else {
            const owning = spaces[entry.ephemeral.spaceId];
            if (owning) {
              projectKey = canonicalProjectKey(owning.projectPath);
              const demand = owning.demands[entry.ephemeral.demandId];
              demandStatus = demand ? mapDemandStatusToUi(demand.status) : null;
            }
          }
          items.push({
            roleId: entry.profileId,
            name: profile?.name ?? entry.profileId,
            avatar: profile?.avatar ?? null,
            projectKey,
            spaceId,
            demandId: entry.ephemeral.demandId,
            demandTitle: entry.ephemeral.demandTitle,
            demandStatus,
            archived: entry.ephemeral.archived === true || entry.archived === true
          });
        }
        return { ok: true, data: { items } };
      });

      app.post('/api/task-space/agent-pool/promote-role', async (request) => {
        const body = asRecord(request.body);
        const roleId = typeof body.roleId === 'string' ? body.roleId.trim() : '';
        if (!roleId) throw badRequest('roleId is required');
        const space = body.project !== undefined ? await resolveUiSpace(body.project, request) : null;
        const profile = profiles.getProfile(roleId);
        if (!profile) throw notFound(`Profile not found: ${roleId}`, 'profile_not_found');
        roleMetadataStore.clearEphemeral(roleId);
        roleMetadataStore.update(roleId, { archived: false });
        if (space && !space.agentPool.allowedProfileIds.includes(roleId)) {
          space.agentPool.allowedProfileIds.push(roleId);
          space.agentPool.updatedAt = new Date().toISOString();
          bumpSpaceRevision(space);
          saveIndex();
        }
        publishUiEvent('catalog.changed', { resource: 'roles' });
        if (space) {
          publishUiEvent('task_space.updated', {
            projectKey: canonicalProjectKey(space.projectPath)
          });
        }
        return {
          ok: true,
          data: {
            promoted: true,
            roleId,
            profile,
            ...(space ? { projectKey: canonicalProjectKey(space.projectPath) } : {})
          }
        };
      });

      // ---- 7 browser-safe /api/cli/* orchestration routes ----

      app.get('/api/cli/worktrees/peer-bindings', async () => {
        const bindings: Record<string, Record<string, unknown>> = {};
        for (const metadata of chatMetadataStore.list()) {
          if (
            !metadata.branch &&
            !metadata.repoRoot &&
            !metadata.subtopic &&
            !metadata.worktreePath
          ) {
            continue;
          }
          bindings[metadata.sessionId] = {
            branch: metadata.branch,
            repoRoot: metadata.repoRoot,
            subtopic: metadata.subtopic,
            worktreePath: metadata.worktreePath,
            isWorktree: metadata.isWorktree
          };
        }
        return { ok: true, data: { bindings } };
      });

      app.get('/api/cli/worktrees/peers', async (request) => {
        const query = optionalRecord(request.query, 'Query parameters');
        const projectRaw = typeof query.project === 'string' ? query.project.trim() : '';
        const branch = typeof query.branch === 'string' ? query.branch.trim() : '';
        const subtopicName =
          typeof query.subtopic === 'string' && query.subtopic.trim().length > 0
            ? query.subtopic.trim()
            : null;
        if (!branch) throw badRequest('branch query parameter is required');
        const projectKey = projectRaw ? canonicalProjectKey(projectRaw) : null;
        let worktreePath: string | null = null;
        let worktreeExists = false;
        for (const space of Object.values(spaces)) {
          if (projectKey && canonicalProjectKey(space.projectPath) !== projectKey) continue;
          for (const subtopic of Object.values(space.subtopics)) {
            if (subtopic.branch !== branch) continue;
            if (subtopicName && subtopic.title !== subtopicName) continue;
            worktreePath = subtopic.worktreePath;
            worktreeExists = !subtopic.worktreeRemoved && fs.existsSync(path.join(subtopic.worktreePath, '.git'));
            break;
          }
          if (worktreePath) break;
        }
        const peers: Array<Record<string, unknown>> = [];
        const ws = workspace;
        const states = ws ? await ws.sessionStore.listSessions() : [];
        const seen = new Set<string>();
        for (const state of states) {
          const metadata = chatMetadataStore.get(state.sessionId);
          if (!metadata) continue;
          if (metadata.branch !== branch) continue;
          if (subtopicName && metadata.subtopic !== subtopicName) continue;
          if (projectKey) {
            const repo = metadata.repoRoot ? canonicalProjectKey(metadata.repoRoot) : null;
            const cwd = metadata.workspaceCwd ? canonicalProjectKey(metadata.workspaceCwd) : null;
            if (repo !== projectKey && cwd !== projectKey && !metadata.worktreePath) continue;
            if (metadata.worktreePath && !worktreePath) worktreePath = metadata.worktreePath;
          }
          if (seen.has(state.sessionId)) continue;
          seen.add(state.sessionId);
          const profileId =
            metadata.baseProfileId ??
            (state.profileId && !state.profileId.startsWith('__chat_perm__') ? state.profileId : 'assistant');
          const profile = profiles.getProfile(profileId);
          peers.push({
            chatId: state.sessionId,
            roleId: profileId,
            roleName: profile?.name ?? profileId,
            roleAvatar: profile?.avatar ?? null,
            permissionMode: mapPermissionMode(profile),
            title: metadata.title || '未命名对话',
            subtopic: metadata.subtopic,
            branch: metadata.branch,
            directory: metadata.unbound ? null : (metadata.workspaceCwd ?? state.cwd),
            status: metadata.archived ? 'archived' : runtimeStatus.isRunning(state.sessionId) ? 'running' : 'active',
            turnCount: state.turnCount ?? 0,
            updatedAt: metadata.updatedAt || state.updatedAt
          });
        }
        if (worktreePath && !worktreeExists) {
          worktreeExists = fs.existsSync(path.join(worktreePath, '.git'));
        }
        return {
          ok: true,
          data: {
            project: projectKey ?? projectRaw,
            branch,
            worktreeExists,
            worktreePath,
            peers
          }
        };
      });

      app.post('/api/cli/worktrees/archive-branch', async (request) => {
        const body = asRecord(request.body);
        const branch = typeof body.branch === 'string' ? body.branch.trim() : '';
        if (!branch) throw badRequest('branch is required');
        const result = await archiveBranchInternal({
          project: body.project,
          branch,
          subtopic: typeof body.subtopic === 'string' ? body.subtopic : null,
          chatIds: body.chatIds,
          releaseWorktree: body.releaseWorktree === true
        });
        return { ok: true, data: result };
      });

      app.post('/api/cli/worktrees/recall-branch', async (request) => {
        const body = asRecord(request.body);
        const branch = typeof body.branch === 'string' ? body.branch.trim() : '';
        if (!branch) throw badRequest('branch is required');
        const result = await recallBranchInternal({
          project: body.project,
          branch,
          subtopic: typeof body.subtopic === 'string' ? body.subtopic : null,
          chatIds: body.chatIds,
          prompt: typeof body.prompt === 'string' ? body.prompt : null
        });
        return { ok: true, data: result };
      });

      app.post('/api/cli/orchestration/presence', async (request) => {
        const body = asRecord(request.body);
        if (typeof body.chatId !== 'string' || body.chatId.trim().length === 0) {
          throw badRequest('chatId is required');
        }
        if (typeof body.active !== 'boolean') throw badRequest('active must be a boolean');
        const chatId = body.chatId.trim();
        const reason = typeof body.reason === 'string' ? body.reason : null;
        const result = await setManagerPresenceInternal(chatId, body.active, reason);
        return {
          ok: true,
          data: {
            ok: true,
            parkedCount: result.inboxCount
          }
        };
      });

      app.get('/api/cli/orchestration/inbox', async (request) => {
        const query = optionalRecord(request.query, 'Query parameters');
        const chatId = typeof query.chatId === 'string' ? query.chatId.trim() : '';
        if (!chatId) throw badRequest('chatId query parameter is required');
        let runningDispatchesCount = 0;
        for (const space of Object.values(spaces)) {
          for (const subtopic of Object.values(space.subtopics)) {
            for (const peer of Object.values(subtopic.sessions)) {
              if (peer.status === 'running' || runtimeStatus.isRunning(peer.chatId)) {
                runningDispatchesCount += 1;
              }
            }
          }
        }
        const snapshot = await getManagerInboxSnapshot(chatId);
        return {
          ok: true,
          data: {
            parkedCount: typeof snapshot.count === 'number' ? snapshot.count : 0,
            runningDispatchesCount
          }
        };
      });

      app.post('/api/cli/orchestration/inbox/flush', async (request) => {
        const body = asRecord(request.body);
        if (typeof body.chatId !== 'string' || body.chatId.trim().length === 0) {
          throw badRequest('chatId is required');
        }
        const chatId = body.chatId.trim();
        const result = await flushManagerInboxInternal(chatId);
        publishUiEvent('chats.changed', { chatId });
        return { ok: true, data: result };
      });

      registerTaskSpaceCliRoutes(app, { handleCli });

      // ---- Legacy L4 v1 task-space routes (kept 100% compatible) ----

      app.post('/api/task-spaces/:spaceId/seats', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const space = getSpaceOrThrow(spaceId);
        const run = await ensureRun(space);
        const input = parseSeatCreateInput(asRecord(request.body), 'seat');
        const seat = await registerSeatFromInput(run, input);
        return { seat, seatId: seat.seatId };
      });

      app.patch('/api/task-spaces/:spaceId/seats/:seatId', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const seatId = requireParam(request.params, 'seatId');
        const space = getSpaceOrThrow(spaceId);
        const run = await ensureRun(space);
        const body = optionalRecord(request.body);
        const existingSeat = await run.seats.getSeat(seatId);
        if (!existingSeat) throw notFound(`Seat not found: ${seatId}`, 'seat_not_found');
        const seatProfile = existingSeat.profileId
          ? profiles.getProfile(existingSeat.profileId)
          : null;
        const forceReadOnly =
          existingSeat.profileId === 'reviewer' ||
          seatProfile?.permissions?.mode === 'read-only';
        const patch: Record<string, unknown> = {};
        if (body.name !== undefined) {
          if (typeof body.name !== 'string' || body.name.trim().length === 0) {
            throw badRequest('name must be a non-empty string');
          }
          patch.name = body.name.trim();
        }
        if (body.roleTitle !== undefined) {
          if (typeof body.roleTitle !== 'string') throw badRequest('roleTitle must be a string');
          patch.roleTitle = body.roleTitle;
        }
        if (body.runtimeId !== undefined) {
          if (typeof body.runtimeId !== 'string' || body.runtimeId.trim().length === 0) {
            throw badRequest('runtimeId must be a non-empty string');
          }
          patch.runtimeId = body.runtimeId.trim();
        }
        if (body.model !== undefined) {
          if (typeof body.model !== 'string') throw badRequest('model must be a string');
          patch.model = body.model.trim();
        }
        if (body.effort !== undefined) {
          if (typeof body.effort !== 'string') throw badRequest('effort must be a string');
          patch.effort = body.effort.trim();
        }
        if (body.maxConcurrent !== undefined) {
          if (
            typeof body.maxConcurrent !== 'number' ||
            !Number.isInteger(body.maxConcurrent) ||
            body.maxConcurrent < 1
          ) {
            throw badRequest('maxConcurrent must be a positive integer');
          }
          patch.maxConcurrent = body.maxConcurrent;
        }
        if (body.permissions !== undefined) {
          if (
            typeof body.permissions !== 'object' ||
            body.permissions === null ||
            Array.isArray(body.permissions)
          ) {
            throw badRequest('permissions must be an object');
          }
          const requested = body.permissions as PermissionPolicy;
          const profileCeiling: PermissionPolicy = forceReadOnly
            ? { mode: 'read-only' }
            : (seatProfile?.permissions ?? {});
          let narrowed = narrowPermissions(profileCeiling, requested);
          if (forceReadOnly) {
            narrowed = narrowPermissions(narrowed, { mode: 'read-only' });
          }
          patch.permissions = narrowed;
        }
        if (body.authority !== undefined) {
          if (
            typeof body.authority !== 'object' ||
            body.authority === null ||
            Array.isArray(body.authority)
          ) {
            throw badRequest('authority must be an object');
          }
          patch.authority = body.authority;
        }
        if (body.onHold !== undefined && typeof body.onHold !== 'boolean') {
          throw badRequest('onHold must be a boolean');
        }
        if (Object.keys(patch).length > 0) {
          await run.seats.updateSeat(seatId, patch as never);
        }
        if (typeof body.onHold === 'boolean') {
          await run.seats.setHold(seatId, body.onHold);
        }
        const seat = await run.seats.getSeat(seatId);
        if (!seat) throw notFound(`Seat not found: ${seatId}`);
        return { seat, seatId };
      });

      app.post('/api/task-spaces/:spaceId/tasks', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const space = getSpaceOrThrow(spaceId);
        const run = await ensureRun(space);
        const body = asRecord(request.body);
        if (typeof body.title !== 'string' || body.title.trim().length === 0) {
          throw badRequest('title must be a non-empty string');
        }
        if (typeof body.spec !== 'string' || body.spec.trim().length === 0) {
          throw badRequest('spec must be a non-empty string');
        }
        if (body.deps !== undefined) {
          if (!Array.isArray(body.deps) || body.deps.some((dep) => typeof dep !== 'string')) {
            throw badRequest('deps must be an array of task id strings');
          }
        }
        if (body.assigneeSeatId !== undefined && typeof body.assigneeSeatId !== 'string') {
          throw badRequest('assigneeSeatId must be a string');
        }
        if (body.requiresReview !== undefined && typeof body.requiresReview !== 'boolean') {
          throw badRequest('requiresReview must be a boolean');
        }
        const task = await run.tasks.createTask({
          title: body.title.trim(),
          spec: body.spec,
          ...(Array.isArray(body.deps) ? { deps: body.deps as string[] } : {}),
          ...(typeof body.assigneeSeatId === 'string' && body.assigneeSeatId.trim().length > 0
            ? { assigneeSeatId: body.assigneeSeatId.trim() }
            : {}),
          ...(typeof body.requiresReview === 'boolean'
            ? { requiresReview: body.requiresReview }
            : {})
        });
        return { task, taskId: task.taskId };
      });

      app.patch('/api/task-spaces/:spaceId/tasks/:taskId', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const taskId = requireParam(request.params, 'taskId');
        const space = getSpaceOrThrow(spaceId);
        const run = await ensureRun(space);
        const body = asRecord(request.body);
        let task;
        if (body.action !== undefined) {
          if (typeof body.action !== 'string') throw badRequest('action must be a string');
          if (body.reviewerSeatId !== undefined && typeof body.reviewerSeatId !== 'string') {
            throw badRequest('reviewerSeatId must be a string');
          }
          if (body.summary !== undefined && typeof body.summary !== 'string') {
            throw badRequest('summary must be a string');
          }
          const reviewInput = {
            ...(typeof body.reviewerSeatId === 'string' && body.reviewerSeatId.trim().length > 0
              ? { reviewerSeatId: body.reviewerSeatId.trim() }
              : {}),
            ...(typeof body.summary === 'string' ? { summary: body.summary } : {})
          };
          switch (body.action) {
            case 'reopen':
              task = await run.tasks.reopenTask(taskId);
              break;
            case 'accept_review':
              task = await run.tasks.acceptTaskReview(taskId, reviewInput);
              break;
            case 'reject_review':
              task = await run.tasks.rejectTaskReview(taskId, reviewInput);
              break;
            case 'cancel':
              task = await run.tasks.updateTask(taskId, { status: 'cancelled' });
              break;
            default:
              throw badRequest('action must be reopen, accept_review, reject_review, or cancel');
          }
        } else {
          const patch: Record<string, unknown> = {};
          if (body.title !== undefined) patch.title = body.title;
          if (body.spec !== undefined) patch.spec = body.spec;
          if (body.deps !== undefined) patch.deps = body.deps;
          if (body.assigneeSeatId !== undefined) patch.assigneeSeatId = body.assigneeSeatId;
          if (body.requiresReview !== undefined) patch.requiresReview = body.requiresReview;
          if (body.status !== undefined) patch.status = body.status;
          if (body.blockedByGateId !== undefined) patch.blockedByGateId = body.blockedByGateId;
          if (body.expectedRevision !== undefined) {
            if (typeof body.expectedRevision !== 'number') {
              throw badRequest('expectedRevision must be a number');
            }
          }
          task = await run.tasks.updateTask(taskId, patch as never, {
            ...(typeof body.expectedRevision === 'number'
              ? { expectedRevision: body.expectedRevision }
              : {})
          });
        }
        return { task, taskId: task.taskId };
      });

      app.post('/api/task-spaces/:spaceId/tasks/:taskId/dispatch', async (request, reply) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const taskId = requireParam(request.params, 'taskId');
        const space = getSpaceOrThrow(spaceId);
        const run = await ensureRun(space);
        const body = asRecord(request.body);
        if (typeof body.seatId !== 'string' || body.seatId.trim().length === 0) {
          throw badRequest('seatId must be a non-empty string');
        }
        if (
          body.isolation !== undefined &&
          body.isolation !== 'worktree' &&
          body.isolation !== 'shared'
        ) {
          throw badRequest('isolation must be worktree or shared');
        }
        if (body.branchName !== undefined && typeof body.branchName !== 'string') {
          throw badRequest('branchName must be a string');
        }
        const isolation = body.isolation === 'shared' ? 'shared' : 'worktree';
        const existingTask = await run.tasks.getTask(taskId);
        if (!existingTask) throw notFound(`Task not found: ${taskId}`, 'task_not_found');
        const dispatch = await run.assignAndWakeTask({
          taskId,
          seatId: body.seatId.trim(),
          baseDir: space.projectPath,
          isolation,
          ...(typeof body.branchName === 'string' && body.branchName.trim().length > 0
            ? { branchName: body.branchName.trim() }
            : {})
        });
        const task = await run.tasks.getTask(taskId);
        return reply.code(202).send({ dispatch, task });
      });

      app.post('/api/task-spaces/:spaceId/tasks/:taskId/dispatch-review', async (request, reply) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const taskId = requireParam(request.params, 'taskId');
        const space = getSpaceOrThrow(spaceId);
        const run = await ensureRun(space);
        const body = asRecord(request.body);
        if (typeof body.reviewerSeatId !== 'string' || body.reviewerSeatId.trim().length === 0) {
          throw badRequest('reviewerSeatId must be a non-empty string');
        }
        if (body.instructions !== undefined && typeof body.instructions !== 'string') {
          throw badRequest('instructions must be a string');
        }
        const reviewerSeatId = body.reviewerSeatId.trim();
        const task = await run.tasks.getTask(taskId);
        if (!task) throw notFound(`Task not found: ${taskId}`, 'task_not_found');
        const reviewerSeat = await run.seats.getSeat(reviewerSeatId);
        if (!reviewerSeat) throw notFound(`Reviewer seat not found: ${reviewerSeatId}`, 'seat_not_found');
        const instructions =
          typeof body.instructions === 'string' && body.instructions.trim().length > 0
            ? body.instructions.trim()
            : `Review task "${task.title}" (${taskId}) in its isolated worktree and submit your verdict via orch_task_review.`;
        const wasOnHold = reviewerSeat.onHold;
        if (!wasOnHold) {
          await run.seats.setHold(reviewerSeatId, true);
        }
        let mail;
        try {
          const mailResult = await run.bus.sendMail({
            fromSeatId: 'human',
            toSeatId: reviewerSeatId,
            act: 'request',
            subject: `[task:${taskId}] Review request`,
            body: instructions,
            isHumanOrigin: true
          });
          mail = mailResult.message;
          await run.gates.enqueueWake({
            seatId: reviewerSeatId,
            reason: 'task_review',
            sourceId: taskId,
            priority: 1
          });
        } finally {
          if (!wasOnHold) {
            await run.seats.setHold(reviewerSeatId, false);
          }
        }
        if (!run.isRunning() && !wasOnHold) {
          void run
            .wakeSeat(reviewerSeatId, { parentPermissions: { mode: 'read-only' } })
            .catch(() => {});
        }
        return reply.code(202).send({
          dispatched: true,
          taskId,
          reviewerSeatId,
          mail
        });
      });

      app.get('/api/task-spaces/:spaceId/tasks/:taskId/diff', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const taskId = requireParam(request.params, 'taskId');
        const space = getSpaceOrThrow(spaceId);
        const run = await ensureRun(space);
        const task = await run.tasks.getTask(taskId);
        if (!task) throw notFound(`Task not found: ${taskId}`, 'task_not_found');
        const latestDispatch = task.latestDispatchId
          ? await run.tasks.getDispatch(task.latestDispatchId)
          : null;
        const leaseId = latestDispatch?.worktreeLeaseId;
        if (!leaseId) {
          throw conflict('Task has no worktree lease to inspect', 'no_worktree_lease');
        }
        const patchSummary = await run.worktrees.inspectWorkspacePatch(leaseId, {
          maxBytes: MAX_PATCH_BYTES,
          includeCommittedBranchChanges: true
        });
        return {
          diffStat: patchSummary.diffStat,
          patch: patchSummary.patch,
          patchTruncated: patchSummary.patchTruncated,
          baseCommit: patchSummary.baseCommit,
          headCommit: patchSummary.headCommit,
          leaseId,
          cwd: patchSummary.cwd
        };
      });

      app.post('/api/task-spaces/:spaceId/gates', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const space = getSpaceOrThrow(spaceId);
        const run = await ensureRun(space);
        const body = asRecord(request.body);
        if (typeof body.kind !== 'string' || typeof body.question !== 'string') {
          throw badRequest('kind and question are required strings');
        }
        if (body.options !== undefined) {
          if (!Array.isArray(body.options) || body.options.some((entry) => typeof entry !== 'string')) {
            throw badRequest('options must be an array of strings');
          }
        }
        if (body.requestedBySeatId !== undefined && typeof body.requestedBySeatId !== 'string') {
          throw badRequest('requestedBySeatId must be a string');
        }
        if (body.taskId !== undefined && typeof body.taskId !== 'string') {
          throw badRequest('taskId must be a string');
        }
        const gate = await run.gates.openGate({
          kind: body.kind as never,
          question: body.question,
          ...(Array.isArray(body.options) ? { options: body.options as string[] } : {}),
          ...(typeof body.requestedBySeatId === 'string' && body.requestedBySeatId.trim().length > 0
            ? { requestedBySeatId: body.requestedBySeatId.trim() }
            : {}),
          ...(typeof body.taskId === 'string' && body.taskId.trim().length > 0
            ? { taskId: body.taskId.trim() }
            : {})
        });
        return { gate, gateId: gate.gateId };
      });

      app.post('/api/task-spaces/:spaceId/gates/:gateId/resolve', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const gateId = requireParam(request.params, 'gateId');
        const space = getSpaceOrThrow(spaceId);
        const run = await ensureRun(space);
        const body = asRecord(request.body);
        if (body.status !== 'approved' && body.status !== 'rejected') {
          throw badRequest('status must be approved or rejected');
        }
        if (body.resolution !== undefined && typeof body.resolution !== 'string') {
          throw badRequest('resolution must be a string');
        }
        if (body.chosenOption !== undefined && typeof body.chosenOption !== 'string') {
          throw badRequest('chosenOption must be a string');
        }
        if (body.resolvedBy !== undefined && typeof body.resolvedBy !== 'string') {
          throw badRequest('resolvedBy must be a string');
        }
        const resolution =
          typeof body.resolution === 'string' && body.resolution.trim().length > 0
            ? body.resolution.trim()
            : body.status;
        const chosenOption =
          typeof body.chosenOption === 'string' && body.chosenOption.trim().length > 0
            ? body.chosenOption.trim()
            : body.status;
        const gate = await run.gates.resolveGate({
          gateId,
          resolution,
          chosenOption,
          resolvedBy:
            typeof body.resolvedBy === 'string' && body.resolvedBy.trim().length > 0
              ? body.resolvedBy.trim()
              : 'human'
        });
        return { gate, gateId: gate.gateId };
      });

      app.put('/api/task-spaces/:spaceId/blackboard/:key', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const key = requireParam(request.params, 'key');
        const space = getSpaceOrThrow(spaceId);
        const run = await ensureRun(space);
        const body = asRecord(request.body);
        if (!Object.hasOwn(body, 'value')) {
          throw badRequest('value is required');
        }
        if (body.authorSeatId !== undefined && typeof body.authorSeatId !== 'string') {
          throw badRequest('authorSeatId must be a string');
        }
        if (body.expectedRevision !== undefined && typeof body.expectedRevision !== 'number') {
          throw badRequest('expectedRevision must be a number');
        }
        const entry = await run.tasks.putBlackboard({
          key,
          value: body.value,
          authorSeatId:
            typeof body.authorSeatId === 'string' && body.authorSeatId.trim().length > 0
              ? body.authorSeatId.trim()
              : 'human',
          ...(typeof body.expectedRevision === 'number'
            ? { expectedRevision: body.expectedRevision }
            : {})
        });
        return { entry, key };
      });

      app.get('/api/task-spaces/:spaceId/events', async (request, reply) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const space = getSpaceOrThrow(spaceId);
        const run = await ensureRun(space);
        const query = optionalRecord(request.query, 'Query parameters');
        const afterSeq = parseAfterSeq(query.afterSeq);
        const stream = openSseStream(reply);
        const removeStream = trackStream(spaceId, stream);
        let unsubscribe: (() => void) | null = null;
        let cleaned = false;
        const cleanup = (): void => {
          if (cleaned) return;
          cleaned = true;
          try {
            unsubscribe?.();
          } catch {
            // Best-effort unsubscribe.
          }
          removeStream();
        };
        unsubscribe = run.events(
          (event: OrchestrationEvent) => {
            if (!stream.closed) stream.send(event);
          },
          afterSeq !== undefined ? { afterSeq } : undefined
        );
        if (stream.closed) {
          cleanup();
          return;
        }
        reply.raw.once('close', cleanup);
      });
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      try {
        unsubscribeRuntimeStatus();
      } catch {
        // Best-effort unsubscribe.
      }
      for (const unsubscribe of runEventUnsubscribers.values()) {
        try {
          unsubscribe();
        } catch {
          // Best-effort unsubscribe.
        }
      }
      runEventUnsubscribers.clear();
      inFlightReceiptMailIdsBySpace.clear();
      l3ManagerTurnDepth.clear();
      typingHolds.clear();
      unboundTypingHolds.clear();
      for (const spaceId of [...spaceStreams.keys()]) {
        closeSpaceStreams(spaceId);
      }
      spaceStreams.clear();
      runs.clear();
    }
  };
}
