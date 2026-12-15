export const TASK_CATEGORIES = ['feature', 'bugfix', 'maintenance', 'research'] as const;
export type TaskCategory = (typeof TASK_CATEGORIES)[number];

export const TASK_STATUSES = ['backlog', 'in_progress', 'needs_me', 'done'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_NEEDS_ME_REASONS = ['question', 'review', 'blocked', 'manual'] as const;
export type TaskNeedsMeReason = (typeof TASK_NEEDS_ME_REASONS)[number];

export const TASK_HANDOFF_KINDS = [
  'assign_manager',
  'assign_role',
  'role_relay',
  'human_reply',
  'human_takeover',
  'review_verdict'
] as const;
export type TaskHandoffKind = (typeof TASK_HANDOFF_KINDS)[number];

export const TASK_SHARE_TARGET_KINDS = ['blackboard', 'task', 'chat'] as const;
export type TaskShareTargetKind = (typeof TASK_SHARE_TARGET_KINDS)[number];

export const TASK_SHARE_MODES = ['selected_turns', 'summary_and_index'] as const;
export type TaskShareMode = (typeof TASK_SHARE_MODES)[number];

export const TASK_SHARE_DELIVERY_MODES = ['send_now', 'stage_draft'] as const;
export type TaskShareDeliveryMode = (typeof TASK_SHARE_DELIVERY_MODES)[number];

export const PROJECT_BRANCH_POLICIES = [
  'isolated_no_merge',
  'verify_then_merge',
  'direct_branch'
] as const;
export type ProjectBranchPolicy = (typeof PROJECT_BRANCH_POLICIES)[number];

export const PROJECT_REVIEW_POLICIES = [
  'none',
  'code_review',
  'code_and_ux_review'
] as const;
export type ProjectReviewPolicy = (typeof PROJECT_REVIEW_POLICIES)[number];

export const TASK_VERIFICATION_STATUSES = ['unverified', 'passed', 'failed'] as const;
export type TaskVerificationStatus = (typeof TASK_VERIFICATION_STATUSES)[number];

export const PROJECT_DOC_CANDIDATES = [
  'ARCHITECTURE.md',
  'AGENTS.md',
  'CLAUDE.md',
  'REVIEW.md',
  'DESIGN.md',
  'CONTRIBUTING.md',
  'README.md'
] as const;

export const TASK_SPACE_LIMITS = {
  maxTitleChars: 160,
  maxDisplayNameChars: 120,
  maxSubtopicChars: 120,
  maxCommitShaChars: 64,
  maxBlackboardBytes: 64 * 1024,
  maxGoalSummaryBytes: 16 * 1024,
  maxProgressSummaryBytes: 8 * 1024,
  maxVerificationSummaryBytes: 8 * 1024,
  maxNoteBytes: 16 * 1024,
  maxSummaryMarkdownBytes: 32 * 1024,
  maxSearchLimit: 50,
  maxWindowRadius: 10,
  maxDependsOnCount: 20,
  maxBaseBranchChars: 120,
  maxBranchPrefixChars: 64,
  maxDocPaths: 20,
  maxDocPathChars: 200,
  maxProtectedPaths: 30,
  maxProtectedPathChars: 200,
  maxVerificationCommands: 15,
  maxVerificationCommandChars: 300
} as const;

export class TaskSpaceError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'TaskSpaceError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface TaskSpaceCaller {
  readonly mode: 'local_owner' | 'agent_session';
  readonly chatId?: string;
  readonly roleId?: string;
  readonly actorLabel?: string;
  readonly permissionMode?: string;
  readonly orchestrationDepth?: number;
  readonly projectKey?: string | null;
  readonly workspaceDirectory?: string | null;
}

export interface ProjectIdentity {
  readonly projectKey: string;
  readonly displayName: string;
  readonly branch: string | null;
  readonly isWorktree: boolean;
}

export interface ProjectConventions {
  readonly branchPolicy: ProjectBranchPolicy;
  readonly baseBranch: string;
  readonly branchPrefix: string;
  readonly docPaths: readonly string[];
  readonly protectedPaths: readonly string[];
  readonly verificationCommands: readonly string[];
  readonly reviewPolicy: ProjectReviewPolicy;
}

export const DEFAULT_PROJECT_CONVENTIONS: ProjectConventions = {
  branchPolicy: 'verify_then_merge',
  baseBranch: '',
  branchPrefix: 'feat/',
  docPaths: [],
  protectedPaths: [],
  verificationCommands: [],
  reviewPolicy: 'none'
};

export interface ProjectTeamRoster {
  readonly executorRoleId: string | null;
  readonly designerRoleId: string | null;
  readonly reviewerRoleId: string | null;
  readonly verifierRoleId: string | null;
}

export const DEFAULT_PROJECT_TEAM_ROSTER: ProjectTeamRoster = {
  executorRoleId: null,
  designerRoleId: null,
  reviewerRoleId: null,
  verifierRoleId: null
};

export interface ResolvedRosterSlot {
  readonly roleId: string;
  readonly name: string;
  readonly archived: boolean;
  readonly permissionMode: string | null;
}

export interface ResolvedProjectRoster {
  readonly manager: ResolvedRosterSlot | null;
  readonly executor: ResolvedRosterSlot | null;
  readonly designer: ResolvedRosterSlot | null;
  readonly reviewer: ResolvedRosterSlot | null;
  readonly verifier: ResolvedRosterSlot | null;
}

export interface ProjectTaskSpace {
  readonly projectKey: string;
  readonly displayName: string;
  readonly managerRoleId: string | null;
  readonly managerChatId: string | null;
  readonly blackboardMarkdown: string;
  readonly conventions: ProjectConventions;
  readonly roster: ProjectTeamRoster;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TaskSpaceStats {
  readonly total: number;
  readonly backlog: number;
  readonly inProgress: number;
  readonly needsMe: number;
  readonly done: number;
}

export interface ProjectTaskSpaceSummary {
  readonly projectKey: string;
  readonly displayName: string;
  readonly total: number;
  readonly backlog: number;
  readonly inProgress: number;
  readonly needsMe: number;
  readonly done: number;
  readonly hasBlackboard: boolean;
  readonly managerRoleId: string | null;
}

export interface TaskItem {
  readonly taskId: string;
  readonly projectKey: string;
  readonly demandId: string | null;
  readonly title: string;
  readonly category: TaskCategory;
  readonly status: TaskStatus;
  readonly needsMeReason: TaskNeedsMeReason | null;
  readonly goalSummary: string;
  readonly progressSummary: string;
  readonly ownerRoleId: string | null;
  readonly activeChatId: string | null;
  readonly activeDispatchId: string | null;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly subtopic: string | null;
  readonly dependsOnTaskIds: readonly string[];
  readonly commitSha: string | null;
  readonly verificationStatus: TaskVerificationStatus;
  readonly verificationSummary: string;
  readonly sortOrder: number;
  readonly revision: number;
  readonly archivedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TaskDependencyState {
  readonly total: number;
  readonly completed: number;
  readonly ready: boolean;
  readonly blockingTitles: readonly string[];
}

export interface TaskExecutionPulse {
  readonly chatId: string;
  readonly exists: boolean;
  readonly archived: boolean;
  readonly title: string;
  readonly runState: 'running' | 'queued' | 'waiting_answer' | 'paused_error' | 'idle';
  readonly sessionDetached?: boolean;
  readonly todoSummary?: {
    readonly completed: number;
    readonly total: number;
    readonly activeText?: string;
  };
  readonly pendingQuestion?: {
    readonly dispatchId: string;
    readonly questionId: string;
    readonly prompt: string;
    readonly options?: readonly string[];
  };
}

export interface TaskItemView extends TaskItem {
  readonly effectiveStatus: TaskStatus;
  readonly effectiveNeedsMeReason: TaskNeedsMeReason | null;
  readonly pulse: TaskExecutionPulse | null;
  readonly sessionDetached: boolean;
  readonly dependencyState: TaskDependencyState;
}

export interface TaskHandoff {
  readonly handoffId: string;
  readonly taskId: string;
  readonly projectKey: string;
  readonly kind: TaskHandoffKind;
  readonly fromActor: string;
  readonly toRoleId: string | null;
  readonly fromChatId: string | null;
  readonly toChatId: string | null;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly note: string;
  readonly shareId: string | null;
  readonly createdAt: string;
}

export interface TaskConversationTurn {
  readonly turnIndex: number;
  readonly userText: string;
  readonly assistantText: string;
  readonly timestamp: string;
}

export interface TaskSelectedTurn {
  readonly turnIndex: number;
  readonly userText: string;
  readonly assistantText: string;
}

export interface TaskShare {
  readonly shareId: string;
  readonly projectKey: string | null;
  readonly taskId: string | null;
  readonly targetKind: TaskShareTargetKind;
  readonly targetChatId: string | null;
  readonly sourceChatId: string;
  readonly sourceTitle: string;
  readonly mode: TaskShareMode;
  readonly title: string;
  readonly summaryMarkdown: string;
  readonly selectedTurns: readonly TaskSelectedTurn[];
  readonly snapshotTurnCount: number;
  readonly searchable: boolean;
  readonly revokedAt: string | null;
  readonly createdBy: string;
  readonly createdAt: string;
}

export interface TaskSharedTurnHit {
  readonly shareId: string;
  readonly turnIndex: number;
  readonly userText: string;
  readonly assistantText: string;
  readonly snippet: string;
  readonly score: number;
  readonly matchedVia: 'fts5' | 'like_fallback';
}

export interface ProjectTaskBoardView {
  readonly space: ProjectTaskSpace;
  readonly currentBranch: string | null;
  readonly isWorktree: boolean;
  readonly stats: TaskSpaceStats;
  readonly tasks: readonly TaskItemView[];
  readonly blackboardShares: readonly TaskShare[];
  readonly detectedDocPaths: readonly string[];
  readonly managerChatPulse: TaskExecutionPulse | null;
  readonly resolvedRoster: ResolvedProjectRoster;
}

export interface TaskDetailView {
  readonly task: TaskItemView;
  readonly space: ProjectTaskSpace;
  readonly handoffs: readonly TaskHandoff[];
  readonly shares: readonly TaskShare[];
}

export interface UpdateProjectBoardInput {
  readonly project?: string;
  readonly displayName?: string;
  readonly managerRoleId?: string | null;
  readonly managerChatId?: string | null;
  readonly blackboardMarkdown?: string;
  readonly appendBlackboardMarkdown?: string;
  readonly conventions?: Partial<ProjectConventions>;
  readonly roster?: Partial<ProjectTeamRoster>;
  readonly expectedRevision?: number;
}

export interface CreateTaskInput {
  readonly project?: string;
  readonly demandId?: string | null;
  readonly title: string;
  readonly category?: TaskCategory;
  readonly status?: TaskStatus;
  readonly needsMeReason?: TaskNeedsMeReason | null;
  readonly goalSummary?: string;
  readonly progressSummary?: string;
  readonly ownerRoleId?: string | null;
  readonly activeChatId?: string | null;
  readonly activeDispatchId?: string | null;
  readonly worktreePath?: string | null;
  readonly branch?: string | null;
  readonly subtopic?: string | null;
  readonly dependsOnTaskIds?: readonly string[];
  readonly commitSha?: string | null;
  readonly verificationStatus?: TaskVerificationStatus;
  readonly verificationSummary?: string;
  readonly dispatchToManager?: boolean;
  readonly assignRoleId?: string;
  readonly note?: string;
  readonly operationId?: string;
}

export interface ListTasksFilter {
  readonly status?: TaskStatus;
  readonly demandId?: string;
  readonly includeArchived?: boolean;
}

export interface UpdateTaskInput {
  readonly demandId?: string | null;
  readonly title?: string;
  readonly category?: TaskCategory;
  readonly status?: TaskStatus;
  readonly needsMeReason?: TaskNeedsMeReason | null;
  readonly goalSummary?: string;
  readonly progressSummary?: string;
  readonly ownerRoleId?: string | null;
  readonly activeChatId?: string | null;
  readonly activeDispatchId?: string | null;
  readonly worktreePath?: string | null;
  readonly branch?: string | null;
  readonly subtopic?: string | null;
  readonly dependsOnTaskIds?: readonly string[];
  readonly commitSha?: string | null;
  readonly verificationStatus?: TaskVerificationStatus;
  readonly verificationSummary?: string;
  readonly sortOrder?: number;
  readonly archived?: boolean;
  readonly expectedRevision?: number;
}

export interface HandoffTaskInput {
  readonly kind: TaskHandoffKind;
  readonly toRoleId?: string | null;
  readonly toChatId?: string | null;
  readonly fromChatId?: string | null;
  readonly worktreePath?: string | null;
  readonly branch?: string | null;
  readonly createWorktree?: boolean;
  readonly baseBranch?: string | null;
  readonly subtopic?: string | null;
  readonly note?: string;
  readonly shareSourceChat?: boolean;
  readonly shareId?: string | null;
  readonly dispatchId?: string | null;
  readonly questionId?: string | null;
  readonly verdict?: 'approve' | 'rework';
  readonly nextStatus?: TaskStatus;
  readonly needsMeReason?: TaskNeedsMeReason | null;
  readonly expectedRevision?: number;
  readonly operationId?: string;
}

export interface HandoffTaskResult {
  readonly task: TaskItemView;
  readonly handoff: TaskHandoff;
  readonly deliveredChatId?: string;
  readonly deliveredInputId?: string;
  readonly share?: TaskShare;
}

export interface ConversationSharePreview {
  readonly chatId: string;
  readonly title: string;
  readonly directory: string | null;
  readonly turnCount: number;
  readonly turns: readonly TaskConversationTurn[];
  readonly summaryDraft?: string;
}

export interface CreateConversationShareInput {
  readonly sourceChatId: string;
  readonly mode: TaskShareMode;
  readonly targetKind: TaskShareTargetKind;
  readonly project?: string;
  readonly taskId?: string;
  readonly targetChatId?: string;
  readonly createTargetChat?: {
    readonly roleId: string;
    readonly directory?: string;
    readonly title?: string;
  };
  readonly createTask?: {
    readonly title: string;
    readonly category?: TaskCategory;
    readonly goalSummary?: string;
  };
  readonly title?: string;
  readonly summaryMarkdown?: string;
  readonly selectedTurnIndices?: readonly number[];
  readonly searchable?: boolean;
  readonly deliveryMode?: TaskShareDeliveryMode;
  readonly note?: string;
  readonly operationId?: string;
}

export interface CreateConversationShareResult {
  readonly share: TaskShare;
  readonly task?: TaskItemView;
  readonly targetChatId?: string;
  readonly deliveredChatId?: string;
  readonly deliveredInputId?: string;
  readonly stagedEnvelopeMarkdown?: string;
}

export interface SearchSharedConversationResult {
  readonly shareId: string;
  readonly query: string;
  readonly totalHits: number;
  readonly hits: readonly TaskSharedTurnHit[];
}

export interface ReadSharedTurnsResult {
  readonly shareId: string;
  readonly centerTurn: number;
  readonly window: number;
  readonly snapshotTurnCount: number;
  readonly turns: readonly TaskConversationTurn[];
}

export interface TaskResolvedRole {
  readonly roleId: string;
  readonly name: string;
  readonly archived: boolean;
  readonly permissionMode?: string | null;
  readonly avatar?: string | null;
  readonly studioAuthority?: boolean;
}

export interface TaskBridgeChatActivity {
  readonly chatId: string;
  readonly roleId: string;
  readonly title: string;
  readonly directory: string | null;
  readonly branch: string | null;
  readonly archived: boolean;
  readonly runState: 'idle' | 'running' | 'queued' | 'waiting_answer' | 'paused_error';
  readonly updatedAt: string;
  readonly source: 'task' | 'dispatch' | 'peer_binding';
  readonly dispatchId?: string;
  readonly dispatchStatus?: 'running' | 'waiting_answer' | 'done' | 'escalated' | 'stopped';
  readonly dispatchTitle?: string;
  readonly hasPendingQuestion?: boolean;
  readonly isReviewDispatch?: boolean;
}

export interface TaskProposedRoleDraft {
  readonly draftId: string;
  readonly name: string;
  readonly preset?: 'manager' | 'coder' | 'designer' | 'reviewer' | 'qa' | 'assistant';
  readonly runtimeKind?: string;
  readonly model?: string;
  readonly thinking?: string;
  readonly permissionMode?: string;
  readonly avatar?: string;
  readonly description?: string;
  readonly instructions?: string;
}

export interface TaskDispatchLifecycleEvent {
  readonly kind: 'done' | 'ask' | 'reply' | 'escalated' | 'stopped';
  readonly dispatchId: string;
  readonly workerChatId: string;
  readonly worktreePath: string;
  readonly branch: string | null;
  readonly summary: string | null;
}

export interface TaskCompletedTurnsRead {
  readonly title: string;
  readonly directory: string | null;
  readonly parentChatId?: string | null;
  readonly roleId?: string;
  readonly archived?: boolean;
  readonly turns: readonly TaskConversationTurn[];
}

export interface TaskExecutionBridge {
  resolveProjectIdentity(directory: string): Promise<ProjectIdentity>;
  readExecutionPulses(
    links: readonly { readonly chatId?: string | null; readonly dispatchId?: string | null }[]
  ): Promise<ReadonlyMap<string, TaskExecutionPulse>>;
  readCompletedTurns(chatId: string): Promise<TaskCompletedTurnsRead | null>;
  summarizeConversationDraft(input: {
    readonly chatId?: string;
    readonly title: string;
    readonly turns: readonly TaskConversationTurn[];
  }): Promise<string>;
  deliverHandoffPrompt(input: {
    readonly targetChatId?: string | null;
    readonly createIfMissing?: {
      readonly roleId: string;
      readonly directory?: string;
      readonly title: string;
      readonly topic?: string;
      readonly subtopic?: string;
      readonly parentChatId?: string;
      readonly orchestrationDepth?: number;
    };
    readonly prompt: string;
    readonly operationId?: string;
  }): Promise<{ readonly chatId: string; readonly inputId: string }>;
  createEmptyTargetChat?(input: {
    readonly roleId: string;
    readonly directory?: string;
    readonly title: string;
    readonly topic?: string;
    readonly subtopic?: string;
    readonly parentChatId?: string;
  }): Promise<{ readonly chatId: string }>;
  replyPendingQuestion(input: {
    readonly dispatchId: string;
    readonly questionId?: string;
    readonly answer: string;
    readonly callerMode?: 'local_owner' | 'agent_session';
    readonly callerChatId?: string;
    readonly operationId?: string;
  }): Promise<void>;
  resolveRole?(roleRef: string): Promise<TaskResolvedRole | null>;
  listAllRoles?(): Promise<readonly TaskResolvedRole[]>;
  listProjectActivity?(
    projectKey: string,
    extraChatIds?: readonly string[]
  ): Promise<readonly TaskBridgeChatActivity[]>;
  archiveEphemeralRoles?(roleIds: readonly string[]): Promise<void>;
  unarchiveRole?(roleId: string): Promise<boolean>;
  createProposedRole?(spec: TaskProposedRoleDraft): Promise<TaskResolvedRole>;
  releaseCleanBranchWorktree?(
    repoRoot: string,
    branch: string
  ): Promise<{ readonly released: boolean; readonly reason?: string }>;
  detectProjectDocs?(projectKey: string): Promise<readonly string[]>;
  provisionWorktree?(input: {
    readonly repoDir: string;
    readonly slug: string;
    readonly branch?: string;
    readonly baseRef?: string;
    readonly caller?: TaskSpaceCaller;
  }): Promise<{ readonly worktreePath: string; readonly branch: string }>;
  rollbackProvisionedWorktree?(repoDir: string, worktreePath: string): Promise<void>;
  inspectWorktreeHead?(worktreePath: string): Promise<string | null>;
}

export function isTaskCategory(value: unknown): value is TaskCategory {
  return typeof value === 'string' && (TASK_CATEGORIES as readonly string[]).includes(value);
}

export function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === 'string' && (TASK_STATUSES as readonly string[]).includes(value);
}

export function isTaskNeedsMeReason(value: unknown): value is TaskNeedsMeReason {
  return typeof value === 'string' && (TASK_NEEDS_ME_REASONS as readonly string[]).includes(value);
}

export function isTaskHandoffKind(value: unknown): value is TaskHandoffKind {
  return typeof value === 'string' && (TASK_HANDOFF_KINDS as readonly string[]).includes(value);
}

export function isTaskShareTargetKind(value: unknown): value is TaskShareTargetKind {
  return (
    typeof value === 'string' && (TASK_SHARE_TARGET_KINDS as readonly string[]).includes(value)
  );
}

export function isTaskShareMode(value: unknown): value is TaskShareMode {
  return typeof value === 'string' && (TASK_SHARE_MODES as readonly string[]).includes(value);
}

export function isTaskShareDeliveryMode(value: unknown): value is TaskShareDeliveryMode {
  return (
    typeof value === 'string' &&
    (TASK_SHARE_DELIVERY_MODES as readonly string[]).includes(value)
  );
}

export function isProjectBranchPolicy(value: unknown): value is ProjectBranchPolicy {
  return (
    typeof value === 'string' && (PROJECT_BRANCH_POLICIES as readonly string[]).includes(value)
  );
}

export function isProjectReviewPolicy(value: unknown): value is ProjectReviewPolicy {
  return (
    typeof value === 'string' && (PROJECT_REVIEW_POLICIES as readonly string[]).includes(value)
  );
}

export function isTaskVerificationStatus(value: unknown): value is TaskVerificationStatus {
  return (
    typeof value === 'string' && (TASK_VERIFICATION_STATUSES as readonly string[]).includes(value)
  );
}

export function hasNonDefaultConventions(conventions: ProjectConventions): boolean {
  return (
    conventions.branchPolicy !== DEFAULT_PROJECT_CONVENTIONS.branchPolicy ||
    conventions.baseBranch.trim() !== '' ||
    conventions.branchPrefix !== DEFAULT_PROJECT_CONVENTIONS.branchPrefix ||
    conventions.docPaths.length > 0 ||
    conventions.protectedPaths.length > 0 ||
    conventions.verificationCommands.length > 0 ||
    conventions.reviewPolicy !== DEFAULT_PROJECT_CONVENTIONS.reviewPolicy
  );
}

export function hasAnyRosterMember(roster: ProjectTeamRoster): boolean {
  return (
    roster.executorRoleId !== null ||
    roster.designerRoleId !== null ||
    roster.reviewerRoleId !== null ||
    roster.verifierRoleId !== null
  );
}
