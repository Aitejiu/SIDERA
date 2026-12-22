export type PermissionMode = 'read-only' | 'inherit' | 'full-access';

export interface PermissionPolicy {
  readonly mode?: PermissionMode;
  readonly disallowedTools?: readonly string[];
  readonly writablePaths?: readonly string[];
}

export interface AuthorityPolicy {
  readonly canDelegate?: boolean;
  readonly canCreateTasks?: boolean;
  readonly canClaimTasks?: boolean;
  readonly canReviewTasks?: boolean;
  readonly canOpenGates?: boolean;
  readonly canResolveGates?: boolean;
  readonly canSendMail?: boolean;
  readonly canPostChannels?: boolean;
  readonly canWriteBlackboard?: boolean;
  readonly allowedTools?: readonly string[];
  readonly [key: string]: unknown;
}

export interface SeatDefinition {
  readonly seatId: string;
  readonly name: string;
  readonly roleTitle?: string;
  readonly runtimeId: string;
  readonly profileId?: string;
  readonly providerId?: string;
  readonly boundSessionId?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly wakeDeliveryMode?: 'send' | 'enqueue_if_busy';
  readonly wakeQuietWindowMs?: number;
  readonly env?: Readonly<Record<string, string | null>>;
  readonly maxConcurrent: number;
  readonly onHold: boolean;
  readonly holdReason?: string;
  readonly holdExpiresAt?: string;
  readonly permissions?: PermissionPolicy;
  readonly authority?: AuthorityPolicy;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RegisterSeatInput {
  readonly seatId: string;
  readonly name: string;
  readonly roleTitle?: string;
  readonly runtimeId: string;
  readonly profileId?: string;
  readonly providerId?: string;
  readonly boundSessionId?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly wakeDeliveryMode?: 'send' | 'enqueue_if_busy';
  readonly wakeQuietWindowMs?: number;
  readonly env?: Readonly<Record<string, string | null>>;
  readonly maxConcurrent?: number;
  readonly onHold?: boolean;
  readonly holdReason?: string;
  readonly holdExpiresAt?: string;
  readonly permissions?: PermissionPolicy;
  readonly authority?: AuthorityPolicy;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export type UpdateSeatPatch = Partial<
  Omit<
    RegisterSeatInput,
    | 'providerId'
    | 'boundSessionId'
    | 'model'
    | 'effort'
    | 'wakeDeliveryMode'
    | 'wakeQuietWindowMs'
    | 'env'
    | 'holdReason'
    | 'holdExpiresAt'
  >
> & {
  readonly boundSessionId?: string | null;
  readonly providerId?: string | null;
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly wakeDeliveryMode?: 'send' | 'enqueue_if_busy';
  readonly wakeQuietWindowMs?: number | null;
  readonly env?: Readonly<Record<string, string | null>> | null;
  readonly holdReason?: string | null;
  readonly holdExpiresAt?: string | null;
};

export type MessageAct =
  | 'request'
  | 'query'
  | 'propose'
  | 'inform'
  | 'agree'
  | 'refuse'
  | 'done'
  | 'note';

export type MailStatus = 'active' | 'settled' | 'refused';

export interface MailMessage {
  readonly messageId: string;
  readonly fromSeatId: string;
  readonly toSeatId: string;
  readonly act: MessageAct;
  readonly subject: string;
  readonly body: string;
  readonly requiresReply: boolean;
  readonly hops: number;
  readonly inReplyTo?: string;
  readonly conversationId: string;
  readonly sendKey?: string;
  readonly isHumanOrigin: boolean;
  readonly status: MailStatus;
  readonly createdAt: string;
  readonly settledAt?: string;
}

export interface SendMailInput {
  readonly fromSeatId: string;
  readonly toSeatId: string;
  readonly act: MessageAct;
  readonly subject: string;
  readonly body: string;
  readonly inReplyTo?: string;
  readonly conversationId?: string;
  readonly sendKey?: string;
  readonly isHumanOrigin?: boolean;
}

export interface SendMailResult {
  readonly message: MailMessage;
  readonly duplicate?: boolean;
  readonly hopLimitExceeded?: boolean;
  readonly hops?: number;
}

export interface SettleInboxOptions {
  readonly beforeTimestamp?: number;
  readonly onlyMessageIds?: ReadonlySet<string> | readonly string[];
}

export interface SettledInboxResult {
  readonly seatId: string;
  readonly moved: readonly MailMessage[];
  readonly kept: readonly MailMessage[];
  readonly unanswered: readonly MailMessage[];
}

export type ChannelSpeakerPolicy =
  | { readonly kind: 'mention_only' }
  | { readonly kind: 'moderator'; readonly moderatorSeatId: string }
  | {
      readonly kind: 'round_robin';
      readonly order?: readonly string[];
      readonly maxRounds?: number;
    };

export interface ChannelDefinition {
  readonly channelId: string;
  readonly name: string;
  readonly participantSeatIds: readonly string[];
  readonly speakerPolicy: ChannelSpeakerPolicy;
  readonly createdAt: string;
}

export interface CreateChannelInput {
  readonly channelId?: string;
  readonly name: string;
  readonly participantSeatIds: readonly string[];
  readonly speakerPolicy: ChannelSpeakerPolicy;
}

export interface ChannelMessage {
  readonly channelId: string;
  readonly sequence: number;
  readonly messageId: string;
  readonly fromSeatId: string;
  readonly body: string;
  readonly mentions: readonly string[];
  readonly isHumanOrigin: boolean;
  readonly wakeSeatIds: readonly string[];
  readonly skippedHeldSeatIds: readonly string[];
  readonly createdAt: string;
}

export interface PostChannelInput {
  readonly channelId: string;
  readonly fromSeatId: string;
  readonly body: string;
  readonly mentions?: readonly string[];
  readonly isHumanOrigin?: boolean;
}

export type TaskStatus =
  | 'pending'
  | 'ready'
  | 'in_progress'
  | 'in_review'
  | 'completed'
  | 'failed'
  | 'blocked'
  | 'cancelled';

export interface TaskRecord {
  readonly taskId: string;
  readonly title: string;
  readonly spec: string;
  readonly deps: readonly string[];
  readonly assigneeSeatId?: string;
  readonly requiresReview: boolean;
  readonly status: TaskStatus;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly latestDispatchId?: string;
  readonly activeDispatchId?: string;
  readonly blockedByGateId?: string;
  readonly summary?: string;
  readonly artifacts?: readonly string[];
  readonly reviewerSeatId?: string;
  readonly reviewSummary?: string;
  readonly completedAt?: string;
  readonly reopenedAt?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface CreateTaskInput {
  readonly taskId?: string;
  readonly title: string;
  readonly spec: string;
  readonly deps?: readonly string[];
  readonly assigneeSeatId?: string;
  readonly requiresReview?: boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface UpdateTaskPatch {
  readonly title?: string;
  readonly spec?: string;
  readonly deps?: readonly string[];
  readonly assigneeSeatId?: string | null;
  readonly requiresReview?: boolean;
  readonly status?: TaskStatus;
  readonly blockedByGateId?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}

export interface UpdateTaskOptions {
  readonly expectedRevision?: number;
}

export type DispatchStatus =
  | 'active'
  | 'in_review'
  | 'completed'
  | 'failed'
  | 'fenced'
  | 'circuit_broken';

export type DispatchLiveness = 'active' | 'settled' | 'fenced_unverified';

export interface DispatchLease {
  readonly dispatchId: string;
  readonly taskId: string;
  readonly seatId: string;
  readonly leaseEpoch: number;
  readonly attemptNumber: number;
  readonly status: DispatchStatus;
  readonly liveness: DispatchLiveness;
  readonly retryOf?: string;
  readonly worktreeLeaseId?: string;
  readonly summary?: string;
  readonly artifacts?: readonly string[];
  readonly fenceReason?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly reportedAt?: string;
}

export interface ClaimTaskInput {
  readonly taskId: string;
  readonly seatId: string;
  readonly retryOf?: string;
  readonly worktreeLeaseId?: string;
}

export interface ReportDispatchInput {
  readonly dispatchId: string;
  readonly leaseEpoch: number;
  readonly outcome: 'in_review' | 'completed' | 'failed';
  readonly summary: string;
  readonly artifacts?: readonly string[];
}

export interface TaskReviewInput {
  readonly reviewerSeatId?: string;
  readonly summary?: string;
}

export type ConvergenceState = 'empty' | 'all_done' | 'blocked' | 'active';

export interface BlackboardEntry {
  readonly key: string;
  readonly value: unknown;
  readonly authorSeatId: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PutBlackboardInput {
  readonly key: string;
  readonly value: unknown;
  readonly authorSeatId: string;
  readonly expectedRevision?: number;
}

export type WorkspaceIsolation = 'shared' | 'worktree';
export type WorkspaceAccess = 'read-only' | 'full-access';

export interface AcquireWorkspaceInput {
  readonly baseDir: string;
  readonly ownerId: string;
  readonly isolation: WorkspaceIsolation;
  readonly access: WorkspaceAccess;
  readonly branchName?: string;
  readonly baseBranch?: string;
  /** When true and `branchName` already exists in git, check out that branch (or reuse/reattach its worktree) instead of failing `-b`. */
  readonly reuseExistingBranch?: boolean;
  /** Optional relative directory slug under `worktreesRoot` (validated strictly within `worktreesRoot`, no `..` or symlink escape). */
  readonly worktreeSlug?: string;
}

export interface WorkspaceLease {
  readonly leaseId: string;
  readonly baseDir: string;
  readonly cwd: string;
  readonly ownerId: string;
  readonly isolation: WorkspaceIsolation;
  readonly access: WorkspaceAccess;
  readonly branchName?: string;
  readonly baseBranch?: string;
  readonly baseCommit?: string;
  readonly worktreeDir?: string;
  readonly status: 'active' | 'released';
  readonly worktreeFate?: 'removed' | 'kept' | 'kept_dirty';
  readonly createdAt: string;
  readonly releasedAt?: string;
}

export interface WorkspaceChangedFile {
  readonly path: string;
  readonly status: string;
  readonly additions: number;
  readonly deletions: number;
}

export interface WorkspaceDiffSummary {
  readonly leaseId: string;
  readonly cwd: string;
  readonly changedFiles: readonly WorkspaceChangedFile[];
  readonly totalAdditions: number;
  readonly totalDeletions: number;
  readonly clean: boolean;
}

export interface InspectWorkspacePatchOptions {
  readonly maxBytes?: number;
  /** When true (default for worktrees with baseBranch/baseCommit), diff against merge-base(HEAD, baseBranch) ?? baseCommit ?? HEAD including untracked files; falls back to baseCommit...branchName in baseDir if worktree directory has already been removed. */
  readonly includeCommittedBranchChanges?: boolean;
}

export interface WorkspacePatchSummary {
  readonly leaseId: string;
  readonly cwd: string | null;
  readonly branchName?: string;
  readonly baseBranch?: string;
  readonly baseCommit: string | null;
  readonly headCommit: string | null;
  readonly mergeBase: string | null;
  readonly diffStat: WorkspaceDiffSummary;
  readonly patch: string;
  readonly patchTruncated: boolean;
}

export interface MergeWorkspaceBranchOptions {
  readonly targetBranch?: string;
  readonly commitMessage?: string;
  readonly authorName?: string;
  readonly authorEmail?: string;
}

export interface WorkspaceMergeResult {
  readonly leaseId: string;
  readonly branchName: string;
  readonly targetBranch: string;
  readonly merged: boolean;
  readonly mergeCommit: string | null;
}

export interface ReleaseWorkspaceOptions {
  readonly removeWorktree?: boolean;
  readonly force?: boolean;
}

export type GateKind = 'approval' | 'clarification' | 'review' | 'escalation';
export type GateStatus = 'pending' | 'resolved' | 'cancelled';

export interface OpenGateInput {
  readonly kind: GateKind;
  readonly question: string;
  readonly options?: readonly string[];
  readonly requestedBySeatId?: string;
  readonly taskId?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface DecisionGate {
  readonly gateId: string;
  readonly kind: GateKind;
  readonly question: string;
  readonly options?: readonly string[];
  readonly requestedBySeatId?: string;
  readonly taskId?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly status: GateStatus;
  readonly resolution?: string;
  readonly chosenOption?: string;
  readonly resolvedBy?: string;
  readonly reason?: string;
  readonly createdAt: string;
  readonly resolvedAt?: string;
  readonly cancelledAt?: string;
}

export interface ResolveGateInput {
  readonly gateId: string;
  readonly resolution: string;
  readonly chosenOption?: string;
  readonly resolvedBy: string;
}

export interface WakeItem {
  readonly wakeId: string;
  readonly seatId: string;
  readonly reason: string;
  readonly sourceId?: string;
  readonly priority?: number;
  readonly reasons?: readonly string[];
  readonly sourceIds?: readonly string[];
  readonly count?: number;
  readonly createdAt: string;
}

export interface EnqueueWakeInput {
  readonly seatId: string;
  readonly reason: string;
  readonly sourceId?: string;
  readonly priority?: number;
}

export interface OrchestrationEvent {
  readonly seq: number;
  readonly runId: string;
  readonly kind: string;
  readonly type: string;
  readonly payload?: Readonly<Record<string, unknown>>;
  readonly timestamp: string;
}

export interface OrchestrationRunState {
  readonly runId: string;
  readonly objective: string;
  readonly defaultCwd?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly seats: Readonly<Record<string, SeatDefinition>>;
  readonly tasks: Readonly<Record<string, TaskRecord>>;
  readonly dispatches: Readonly<Record<string, DispatchLease>>;
  readonly blackboard: Readonly<Record<string, BlackboardEntry>>;
  readonly workspaceLeases: Readonly<Record<string, WorkspaceLease>>;
  readonly gates: Readonly<Record<string, DecisionGate>>;
  readonly channels: Readonly<Record<string, ChannelDefinition>>;
  readonly wakeItems: readonly WakeItem[];
  readonly channelCursors?: Readonly<Record<string, Readonly<Record<string, number>>>>;
}
