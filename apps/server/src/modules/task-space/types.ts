import type { PermissionPolicy } from '@sidera/orchestration';

export type AutonomyMode =
  | 'plan_then_merge_gate'
  | 'auto_until_merge_gate'
  | 'full_local_auto';

export type BranchPolicy = 'isolated_no_merge' | 'verify_then_merge' | 'direct_branch';

export type DemandDestination = 'manager' | 'memo' | 'subtask';

export type DemandStatus =
  | 'memo'
  | 'awaiting_plan'
  | 'in_progress'
  | 'awaiting_merge'
  | 'done'
  | 'archived';

export type SubtopicStatus = 'active' | 'awaiting_merge' | 'merged' | 'archived' | 'done';

export type PeerStatus = 'idle' | 'running' | 'completed' | 'failed' | 'ask';

export type RoleKind = 'manager' | 'worker' | 'reviewer' | 'verifier';

export type ProposalStatus = 'pending' | 'approved' | 'rejected';

export interface ProjectConventions {
  branchPolicy: BranchPolicy;
  baseBranch: string;
  branchPrefix: string;
  protectedPaths: string[];
  verificationCommands: string[];
  reviewPolicy: string;
  documents: string[];
  detectedDocuments: string[];
  updatedAt: string;
}

export interface RoleProposal {
  proposalId: string;
  demandId: string | null;
  profileId: string;
  name: string;
  description: string;
  avatar?: string;
  permissions?: PermissionPolicy;
  appendSystemPrompt?: string;
  systemPrompt?: string;
  preferredRuntimeId?: string;
  skillSlugs?: string[];
  mcpServerNames?: string[];
  status: ProposalStatus;
  createdAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
}

export interface AgentPool {
  managerProfileId: string;
  managerChatId: string | null;
  mode: 'all' | 'selected';
  allowedProfileIds: string[];
  updatedAt: string;
}

export interface WorkerAskRecord {
  askId: string;
  subtopicId: string;
  chatId: string;
  profileId: string;
  question: string;
  options: string[];
  status: 'pending' | 'answered';
  reply: string | null;
  createdAt: string;
  answeredAt: string | null;
}

export interface DemandRecord {
  demandId: string;
  spaceId: string;
  title: string;
  goal: string;
  briefMarkdown: string;
  destination: DemandDestination;
  parentDemandId: string | null;
  status: DemandStatus;
  planMarkdown: string | null;
  planSummary: string | null;
  ephemeralProfileIds: string[];
  subtopicIds: string[];
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  completedAt: string | null;
}

export interface PeerDiffStats {
  files: number;
  additions: number;
  deletions: number;
}

export interface PeerSessionRecord {
  profileId: string;
  chatId: string;
  runtimeId: string;
  roleKind: RoleKind;
  readOnly: boolean;
  status: PeerStatus;
  reportedStatus?: string;
  summary?: string;
  question?: string;
  options?: string[];
  askId?: string;
  lastPrompt?: string;
  lastDispatchedAt?: string;
  lastCompletedAt?: string;
  dispatchSeq: number;
  receiptQueuedSeq?: number;
  commit?: string | null;
  diff?: PeerDiffStats | null;
  createdAt: string;
  updatedAt: string;
}

export interface SubtopicRecord {
  subtopicId: string;
  demandId: string;
  title: string;
  slug: string;
  branch: string;
  baseBranch: string;
  baseCommit: string | null;
  worktreePath: string;
  worktreeLeaseId?: string | null;
  status: SubtopicStatus;
  worktreeRemoved: boolean;
  description: string | null;
  sessions: Record<string, PeerSessionRecord>;
  createdAt: string;
  updatedAt: string;
  mergedAt: string | null;
  mergeCommit: string | null;
  archivedAt: string | null;
}

export interface ProjectOverview {
  summary: string;
  milestones: any[];
  notes: any[];
  workstreams: any[];
}

export interface UiAgentPoolExtras {
  recruitingPolicy: 'confirm_permanent_allow_ephemeral' | 'pool_only' | 'allow_permanent';
  defaultReviewerRoleId: string | null;
  defaultVerifierRoleId: string | null;
}

export interface UiHandoffRecord {
  readonly handoffId: string;
  readonly taskId: string;
  readonly kind: string;
  readonly fromActor: string;
  readonly toRoleId?: string | null;
  readonly note?: string;
  readonly branch?: string | null;
  readonly worktreePath?: string | null;
  readonly shareId?: string | null;
  readonly createdAt: string;
  readonly [key: string]: unknown;
}

export interface StoredTaskSpace {
  spaceId: string;
  title: string;
  projectPath: string;
  runId: string;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  autonomyMode: AutonomyMode;
  conventions: ProjectConventions;
  agentPool: AgentPool;
  demands: Record<string, DemandRecord>;
  subtopics: Record<string, SubtopicRecord>;
  proposals: Record<string, RoleProposal>;
  workerAsks: Record<string, WorkerAskRecord>;
  revision: number;
  projectOverview: ProjectOverview;
  uiDemandExtras: Record<string, Record<string, unknown>>;
  uiTaskExtras: Record<string, Record<string, unknown>>;
  uiHandoffs: Record<string, UiHandoffRecord[]>;
  uiAgentPool: UiAgentPoolExtras;
}

export interface TaskSpaceIndexFile {
  version: 2;
  spaces: Record<string, StoredTaskSpace>;
}

export interface WakeupReceipt {
  readonly receiptId: string;
  readonly spaceId: string;
  readonly demandId: string | null;
  readonly subtopicId: string | null;
  readonly subtaskId: string | null;
  readonly chatId: string;
  readonly profileId: string;
  readonly role: string;
  readonly roleKind: string;
  readonly branch: string | null;
  readonly status: string;
  readonly summary: string;
  readonly question?: string;
  readonly options?: readonly string[];
  readonly commit?: string | null;
  readonly diff?: PeerDiffStats | null;
  readonly occurredAt: string;
}

export const AUTONOMY_MODES: readonly AutonomyMode[] = [
  'plan_then_merge_gate',
  'auto_until_merge_gate',
  'full_local_auto'
];

export const BRANCH_POLICIES: readonly BranchPolicy[] = [
  'isolated_no_merge',
  'verify_then_merge',
  'direct_branch'
];

export const DEMAND_STATUSES: readonly DemandStatus[] = [
  'memo',
  'awaiting_plan',
  'in_progress',
  'awaiting_merge',
  'done',
  'archived'
];

export const DEMAND_DESTINATIONS: readonly DemandDestination[] = [
  'manager',
  'memo',
  'subtask'
];

export const DEFAULT_ALLOWED_PROFILE_IDS: readonly string[] = [
  'manager',
  'coder',
  'reviewer',
  'qa',
  'designer',
  'assistant'
];
