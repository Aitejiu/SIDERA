import {
  DEFAULT_PROJECT_CONVENTIONS,
  hasNonDefaultConventions as hasBaseNonDefaultConventions,
  type ProjectConventions,
  type ProjectTaskBoardView,
  type ProjectTaskSpace,
  type ProjectTaskSpaceSummary,
  type TaskItemView,
  type TaskProposedRoleDraft,
  type TaskResolvedRole,
  type TaskShare,
  type UpdateProjectBoardInput
} from './contracts.js';

export const AUTONOMY_MODES = [
  'plan_then_merge_gate',
  'auto_until_merge_gate',
  'full_local_auto'
] as const;
export type AutonomyMode = (typeof AUTONOMY_MODES)[number];
export const DEFAULT_AUTONOMY_MODE: AutonomyMode = 'plan_then_merge_gate';

export const WORKSTREAM_GATE_STATES = [
  'active',
  'awaiting_plan_approval',
  'awaiting_merge_approval',
  'merged_archived'
] as const;
export type WorkstreamGateState = (typeof WORKSTREAM_GATE_STATES)[number];

export const WORKSTREAM_GATE_ACTIONS = [
  'request_plan',
  'approve_plan',
  'request_merge',
  'approve_merge',
  'rework',
  'set_isolated',
  'archive',
  'unarchive'
] as const;
export type WorkstreamGateAction = (typeof WORKSTREAM_GATE_ACTIONS)[number];

export const PROJECT_MILESTONE_STATUSES = [
  'planned',
  'active',
  'verified',
  'locked_pass'
] as const;
export type ProjectMilestoneStatus = (typeof PROJECT_MILESTONE_STATUSES)[number];

export const PROJECT_OVERVIEW_LIMITS = {
  maxSummaryBytes: 32 * 1024,
  maxMilestones: 50,
  maxMilestoneTitleChars: 160,
  maxMilestoneSummaryBytes: 2 * 1024,
  maxNotes: 100,
  maxNoteTextChars: 2000,
  maxNoteTextBytes: 8 * 1024,
  maxWorkstreams: 100,
  maxWorkstreamKeyChars: 160,
  maxWorkstreamTitleChars: 160,
  maxWorkstreamSummaryBytes: 8 * 1024,
  maxItemIdChars: 64,
  maxTimestampChars: 64
} as const;

export interface ProjectMilestone {
  readonly id: string;
  readonly title: string;
  readonly status: ProjectMilestoneStatus;
  readonly branch?: string;
  readonly commitSha?: string;
  readonly summary?: string;
  readonly updatedAt: string;
}

export interface ProjectMilestoneInput {
  readonly id?: string;
  readonly title: string;
  readonly status: ProjectMilestoneStatus;
  readonly branch?: string | null;
  readonly commitSha?: string | null;
  readonly summary?: string | null;
  readonly updatedAt?: string;
}

export interface ProjectMemoNote {
  readonly id: string;
  readonly text: string;
  readonly resolved: boolean;
  readonly createdAt: string;
}

export interface ProjectMemoNoteInput {
  readonly id?: string;
  readonly text: string;
  readonly resolved?: boolean;
  readonly createdAt?: string;
}

export interface ProjectWorkstreamRecord {
  readonly key: string; // e.g. 'branch:feat/foo' or 'subtopic:bar'
  readonly branch: string | null;
  readonly subtopic: string | null;
  readonly title: string;
  readonly gateState: WorkstreamGateState;
  readonly isolatedExperiment: boolean;
  readonly planSummary: string;
  readonly mergeSummary: string;
  readonly updatedAt: string;
  readonly archivedAt: string | null;
}

export interface ProjectWorkstreamInput {
  readonly key?: string;
  readonly branch?: string | null;
  readonly subtopic?: string | null;
  readonly title?: string;
  readonly gateState?: WorkstreamGateState;
  readonly isolatedExperiment?: boolean;
  readonly planSummary?: string;
  readonly mergeSummary?: string;
  readonly updatedAt?: string;
  readonly archivedAt?: string | null;
}

export interface WorkstreamGateInput {
  readonly project?: string;
  readonly branch?: string | null;
  readonly subtopic?: string | null;
  readonly title?: string;
  readonly action: WorkstreamGateAction;
  readonly summary?: string;
  readonly isolatedExperiment?: boolean;
  readonly expectedRevision?: number;
}

export interface ProjectOverview {
  readonly summary: string;
  readonly milestones: readonly ProjectMilestone[];
  readonly notes: readonly ProjectMemoNote[];
  readonly workstreams: readonly ProjectWorkstreamRecord[];
}

export interface ProjectOverviewPatch {
  readonly summary?: string;
  readonly milestones?: readonly ProjectMilestoneInput[];
  readonly notes?: readonly ProjectMemoNoteInput[];
  readonly workstreams?: readonly ProjectWorkstreamInput[];
}

export const DEFAULT_PROJECT_OVERVIEW: ProjectOverview = {
  summary: '',
  milestones: [],
  notes: [],
  workstreams: []
};

export interface ProjectConventionsWithAutonomy extends ProjectConventions {
  readonly autonomyMode: AutonomyMode;
}

export const DEFAULT_PROJECT_CONVENTIONS_WITH_AUTONOMY: ProjectConventionsWithAutonomy = {
  ...DEFAULT_PROJECT_CONVENTIONS,
  autonomyMode: DEFAULT_AUTONOMY_MODE
};

export interface ProjectProgressMetrics {
  readonly totalTasks: number;
  readonly completedTasks: number;
  readonly verifiedTasks: number;
  readonly failedTasks: number;
  readonly awaitingSignoffTasks: number;
  readonly completionRate: number;
  readonly verificationRate: number;
  readonly milestonesTotal: number;
  readonly milestonesCompleted: number;
  readonly milestonesLocked: number;
  readonly openNotes: number;
  readonly resolvedNotes: number;
}

export interface ProjectPanoramaBranch {
  readonly key: string;
  readonly branch: string | null;
  readonly subtopic: string | null;
  readonly isBase: boolean;
  readonly isCurrent: boolean;
  readonly worktreePaths: readonly string[];
  readonly latestCommitSha: string | null;
  readonly latestUpdatedAt: string;
  readonly taskIds: readonly string[];
  readonly chatIds: readonly string[];
  readonly taskCount: number;
  readonly doneCount: number;
  readonly verifiedCount: number;
  readonly failedCount: number;
  readonly needsMeCount: number;
  readonly runningCount: number;
}

export interface ProjectPanorama {
  readonly baseBranch: string;
  readonly progress: ProjectProgressMetrics;
  readonly branches: readonly ProjectPanoramaBranch[];
}

export interface ProjectTaskSpaceWithOverview extends Omit<ProjectTaskSpace, 'conventions'> {
  readonly conventions: ProjectConventionsWithAutonomy;
  readonly projectOverview: ProjectOverview;
  readonly agentPool: ProjectAgentPool;
}

export interface ProjectTaskBoardViewWithHome extends Omit<ProjectTaskBoardView, 'space'> {
  readonly space: ProjectTaskSpaceWithOverview;
  readonly projectOverview: ProjectOverview;
  readonly panorama: ProjectPanorama;
  readonly demands: readonly DemandView[];
  readonly agentPool: ResolvedAgentPoolView;
  readonly demandCounts: DemandCountsView;
}

export interface ProjectTaskSpaceSummaryWithGates extends ProjectTaskSpaceSummary {
  readonly pendingGatesCount: number;
}

export interface UpdateProjectBoardWithOverviewInput
  extends Omit<UpdateProjectBoardInput, 'conventions'> {
  readonly conventions?: Partial<ProjectConventionsWithAutonomy>;
  readonly projectOverview?: ProjectOverviewPatch;
  readonly agentPool?: Partial<ProjectAgentPool>;
}

export interface WorkstreamGateResult {
  readonly space: ProjectTaskSpaceWithOverview;
  readonly workstream: ProjectWorkstreamRecord;
}

export function isAutonomyMode(value: unknown): value is AutonomyMode {
  return typeof value === 'string' && (AUTONOMY_MODES as readonly string[]).includes(value);
}

export function isWorkstreamGateState(value: unknown): value is WorkstreamGateState {
  return (
    typeof value === 'string' && (WORKSTREAM_GATE_STATES as readonly string[]).includes(value)
  );
}

export function isWorkstreamGateAction(value: unknown): value is WorkstreamGateAction {
  return (
    typeof value === 'string' && (WORKSTREAM_GATE_ACTIONS as readonly string[]).includes(value)
  );
}

export function isProjectMilestoneStatus(value: unknown): value is ProjectMilestoneStatus {
  return (
    typeof value === 'string' &&
    (PROJECT_MILESTONE_STATUSES as readonly string[]).includes(value)
  );
}

export function hasNonDefaultConventions(
  conventions: ProjectConventions & { readonly autonomyMode?: AutonomyMode }
): boolean {
  return (
    hasBaseNonDefaultConventions(conventions) ||
    (conventions.autonomyMode !== undefined && conventions.autonomyMode !== DEFAULT_AUTONOMY_MODE)
  );
}

export function hasProjectOverviewContent(overview: ProjectOverview): boolean {
  return (
    overview.summary.trim() !== '' ||
    overview.milestones.length > 0 ||
    overview.notes.length > 0 ||
    overview.workstreams.length > 0
  );
}

export function resolveWorkstreamKey(
  branch: string | null,
  subtopic: string | null
): string | null {
  if (branch !== null && branch !== '') return `branch:${branch}`;
  if (subtopic !== null && subtopic !== '') return `subtopic:${subtopic}`;
  return null;
}

export function countPendingWorkstreamGates(
  workstreams: readonly ProjectWorkstreamRecord[] | undefined
): number {
  if (!workstreams || workstreams.length === 0) return 0;
  let count = 0;
  for (const ws of workstreams) {
    if (
      ws.archivedAt === null &&
      (ws.gateState === 'awaiting_plan_approval' || ws.gateState === 'awaiting_merge_approval')
    ) {
      count += 1;
    }
  }
  return count;
}

export const DEMAND_STATUSES = [
  'inbox',
  'active',
  'awaiting_plan',
  'awaiting_merge',
  'blocked',
  'archived'
] as const;
export type DemandStatus = (typeof DEMAND_STATUSES)[number];

export const DEMAND_NEXT_STEP_OWNERS = ['human', 'manager', 'agent', 'none'] as const;
export type DemandNextStepOwner = (typeof DEMAND_NEXT_STEP_OWNERS)[number];

export const DEMAND_GATE_ACTIONS = [
  'request_plan',
  'approve_plan',
  'request_merge',
  'approve_merge',
  'rework',
  'set_isolated',
  'archive',
  'reopen'
] as const;
export type DemandGateAction = (typeof DEMAND_GATE_ACTIONS)[number];

export const AGENT_POOL_MODES = ['all_active', 'selected'] as const;
export type AgentPoolMode = (typeof AGENT_POOL_MODES)[number];

export const AGENT_RECRUITING_POLICIES = [
  'confirm_permanent_allow_ephemeral',
  'pool_only',
  'allow_permanent'
] as const;
export type AgentRecruitingPolicy = (typeof AGENT_RECRUITING_POLICIES)[number];

export const PROPOSED_ROLE_PRESETS = [
  'manager',
  'coder',
  'designer',
  'reviewer',
  'qa',
  'assistant'
] as const;
export type ProposedRolePreset = (typeof PROPOSED_ROLE_PRESETS)[number];

export const DEMAND_LIMITS = {
  maxTitleChars: 160,
  maxNextStepChars: 280,
  maxBriefBytes: 32 * 1024,
  maxSummaryBytes: 8 * 1024,
  maxBranches: 20,
  maxAllowPaths: 50,
  maxAllowPathChars: 200,
  maxProposedRoles: 10,
  maxEphemeralRolesPerDemand: 3,
  maxPoolAllowedRoles: 200,
  maxRoleNameChars: 120,
  maxRoleFieldBytes: 16 * 1024,
  maxDraftIdChars: 64,
  preambleSummaryMaxChars: 1200,
  preambleBriefMaxChars: 4000
} as const;

export interface ProjectAgentPool {
  readonly mode: AgentPoolMode;
  readonly allowedRoleIds: readonly string[];
  readonly recruitingPolicy: AgentRecruitingPolicy;
  readonly defaultReviewerRoleId: string | null;
  readonly defaultVerifierRoleId: string | null;
}

export const DEFAULT_PROJECT_AGENT_POOL: ProjectAgentPool = {
  mode: 'all_active',
  allowedRoleIds: [],
  recruitingPolicy: 'confirm_permanent_allow_ephemeral',
  defaultReviewerRoleId: null,
  defaultVerifierRoleId: null
};

export type ProposedRoleSpec = TaskProposedRoleDraft;

export interface ProposedRoleSpecInput {
  readonly draftId?: string;
  readonly name: string;
  readonly preset?: ProposedRolePreset;
  readonly runtimeKind?: string;
  readonly model?: string;
  readonly thinking?: string;
  readonly permissionMode?: string;
  readonly avatar?: string;
  readonly description?: string;
  readonly instructions?: string;
}

export interface DemandRecord {
  readonly demandId: string;
  readonly projectKey: string;
  readonly title: string;
  readonly status: DemandStatus;
  readonly nextStepText: string;
  readonly nextStepOwner: DemandNextStepOwner;
  readonly nextStepUpdatedAt: string;
  readonly briefMarkdown: string;
  readonly planSummary: string;
  readonly mergeSummary: string;
  readonly leadRoleId: string | null;
  readonly branches: readonly string[];
  readonly allowPaths: readonly string[];
  readonly isolatedExperiment: boolean;
  readonly autonomyModeOverride: AutonomyMode | null;
  readonly proposedRoles: readonly ProposedRoleSpec[];
  readonly ephemeralRoleIds: readonly string[];
  readonly mergeCommitSha: string | null;
  readonly legacyMigratedKey: string | null;
  readonly sortOrder: number;
  readonly revision: number;
  readonly archivedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface DemandParticipantSessionView {
  readonly chatId: string;
  readonly title: string;
  readonly branch: string | null;
  readonly archived: boolean;
  readonly runState: 'idle' | 'running' | 'queued' | 'waiting_answer' | 'paused_error';
  readonly updatedAt: string;
}

export interface DemandParticipantView {
  readonly roleId: string;
  readonly roleName: string;
  readonly roleAvatar: string | null;
  readonly permissionMode: string | null;
  readonly isLead: boolean;
  readonly isEphemeral: boolean;
  readonly duties: readonly string[];
  readonly activeState: 'running' | 'waiting_answer' | 'idle' | 'completed' | 'archived';
  readonly assignedTaskCount: number;
  readonly completedTaskCount: number;
  readonly sessions: readonly DemandParticipantSessionView[];
}

export interface DemandTaskStatsView {
  readonly total: number;
  readonly completed: number;
  readonly inProgress: number;
  readonly needsMe: number;
  readonly verified: number;
}

export interface DemandView {
  readonly demandId: string;
  readonly projectKey: string;
  readonly title: string;
  readonly status: DemandStatus;
  readonly effectiveStatus: DemandStatus;
  readonly nextStepText: string;
  readonly nextStepOwner: DemandNextStepOwner;
  readonly nextStepUpdatedAt: string;
  readonly briefMarkdown: string;
  readonly planSummary: string;
  readonly mergeSummary: string;
  readonly leadRoleId: string | null;
  readonly leadRoleName: string | null;
  readonly branches: readonly string[];
  readonly worktreePaths: readonly string[];
  readonly allowPaths: readonly string[];
  readonly isolatedExperiment: boolean;
  readonly autonomyModeOverride: AutonomyMode | null;
  readonly proposedRoles: readonly ProposedRoleSpec[];
  readonly ephemeralRoleIds: readonly string[];
  readonly mergeCommitSha: string | null;
  readonly latestCommitSha: string | null;
  readonly participants: readonly DemandParticipantView[];
  readonly taskStats: DemandTaskStatsView;
  readonly taskIds: readonly string[];
  readonly revision: number;
  readonly archivedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AgentPoolMemberView {
  readonly roleId: string;
  readonly name: string;
  readonly avatar: string | null;
  readonly permissionMode: string | null;
  readonly studioAuthority: boolean;
  readonly archived: boolean;
  readonly isEphemeral: boolean;
  readonly ephemeralDemandId: string | null;
  readonly activeDemandCount: number;
}

export interface AgentPoolEphemeralRoleView {
  readonly roleId: string;
  readonly name: string;
  readonly avatar: string | null;
  readonly demandId: string;
  readonly demandTitle: string;
  readonly archived: boolean;
}

export interface ResolvedAgentPoolView {
  readonly config: ProjectAgentPool;
  readonly members: readonly AgentPoolMemberView[];
  readonly ephemeralRoles: readonly AgentPoolEphemeralRoleView[];
}

export interface GlobalEphemeralRoleItem {
  readonly roleId: string;
  readonly projectKey: string;
  readonly demandId: string;
  readonly demandTitle: string;
  readonly demandStatus: DemandStatus;
  readonly archived: boolean;
}

export interface DemandCountsView {
  readonly active: number;
  readonly inbox: number;
  readonly archived: number;
  readonly needsHuman: number;
}

export interface CreateDemandInput {
  readonly project?: string;
  readonly title: string;
  readonly status?: 'inbox' | 'active' | 'awaiting_plan';
  readonly briefMarkdown?: string;
  readonly nextStepText?: string;
  readonly nextStepOwner?: DemandNextStepOwner;
  readonly leadRoleId?: string | null;
  readonly branches?: readonly string[];
  readonly allowPaths?: readonly string[];
  readonly isolatedExperiment?: boolean;
  readonly autonomyModeOverride?: AutonomyMode | null;
  readonly proposedRoles?: readonly ProposedRoleSpecInput[];
  readonly dispatchToManager?: boolean;
  readonly operationId?: string;
}

export interface UpdateDemandInput {
  readonly title?: string;
  readonly status?: DemandStatus;
  readonly briefMarkdown?: string;
  readonly appendBriefMarkdown?: string;
  readonly planSummary?: string;
  readonly mergeSummary?: string;
  readonly nextStepText?: string;
  readonly nextStepOwner?: DemandNextStepOwner;
  readonly leadRoleId?: string | null;
  readonly branches?: readonly string[];
  readonly allowPaths?: readonly string[];
  readonly isolatedExperiment?: boolean;
  readonly autonomyModeOverride?: AutonomyMode | null;
  readonly proposedRoles?: readonly ProposedRoleSpecInput[];
  readonly mergeCommitSha?: string | null;
  readonly expectedRevision?: number;
}

export interface DemandGateInput {
  readonly action: DemandGateAction;
  readonly summary?: string;
  readonly note?: string;
  readonly planSummary?: string;
  readonly mergeSummary?: string;
  readonly mergeCommitSha?: string | null;
  readonly nextStepText?: string;
  readonly proposedRoles?: readonly ProposedRoleSpecInput[];
  readonly approvedRoleDraftIds?: readonly string[];
  readonly isolatedExperiment?: boolean;
  readonly expectedRevision?: number;
  readonly operationId?: string;
}

export interface DemandGateResult {
  readonly demand: DemandView;
  readonly space: ProjectTaskSpaceWithOverview;
  readonly createdRoles?: readonly TaskResolvedRole[];
}

export interface DemandDetailView {
  readonly demand: DemandView;
  readonly tasks: readonly TaskItemView[];
  readonly shares: readonly TaskShare[];
}

export interface PromoteEphemeralRoleResult {
  readonly roleId: string;
  readonly promoted: true;
  readonly demandIds: readonly string[];
  readonly projectKeys: readonly string[];
}

export function isDemandStatus(value: unknown): value is DemandStatus {
  return typeof value === 'string' && (DEMAND_STATUSES as readonly string[]).includes(value);
}

export function isDemandNextStepOwner(value: unknown): value is DemandNextStepOwner {
  return (
    typeof value === 'string' && (DEMAND_NEXT_STEP_OWNERS as readonly string[]).includes(value)
  );
}

export function isDemandGateAction(value: unknown): value is DemandGateAction {
  return typeof value === 'string' && (DEMAND_GATE_ACTIONS as readonly string[]).includes(value);
}

export function isAgentPoolMode(value: unknown): value is AgentPoolMode {
  return typeof value === 'string' && (AGENT_POOL_MODES as readonly string[]).includes(value);
}

export function isAgentRecruitingPolicy(value: unknown): value is AgentRecruitingPolicy {
  return (
    typeof value === 'string' && (AGENT_RECRUITING_POLICIES as readonly string[]).includes(value)
  );
}

export function isProposedRolePreset(value: unknown): value is ProposedRolePreset {
  return typeof value === 'string' && (PROPOSED_ROLE_PRESETS as readonly string[]).includes(value);
}

export function hasNonDefaultAgentPool(pool: ProjectAgentPool): boolean {
  return (
    pool.mode !== DEFAULT_PROJECT_AGENT_POOL.mode ||
    pool.allowedRoleIds.length > 0 ||
    pool.recruitingPolicy !== DEFAULT_PROJECT_AGENT_POOL.recruitingPolicy ||
    pool.defaultReviewerRoleId !== null ||
    pool.defaultVerifierRoleId !== null
  );
}
