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

export interface ProjectTaskSpace {
  readonly projectKey: string;
  readonly displayName: string;
  readonly managerRoleId: string | null;
  readonly managerChatId: string | null;
  readonly blackboardMarkdown: string;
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
  readonly sortOrder: number;
  readonly revision: number;
  readonly archivedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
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
}

export interface ProjectTasksListView {
  readonly projectKey: string;
  readonly displayName: string;
  readonly stats: TaskSpaceStats;
  readonly tasks: readonly TaskItemView[];
}

export interface TaskDetailView {
  readonly task: TaskItemView;
  readonly space: ProjectTaskSpace;
  readonly handoffs: readonly TaskHandoff[];
  readonly shares: readonly TaskShare[];
}

export interface UpdateProjectBoardInput {
  readonly project: string;
  readonly displayName?: string;
  readonly managerRoleId?: string | null;
  readonly managerChatId?: string | null;
  readonly blackboardMarkdown?: string;
  readonly appendBlackboardMarkdown?: string;
  readonly expectedRevision?: number;
}

export interface CreateTaskInput {
  readonly project: string;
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
  readonly dispatchToManager?: boolean;
  readonly assignRoleId?: string;
  readonly note?: string;
  readonly operationId?: string;
}

export interface UpdateTaskInput {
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

export interface TaskSpaceUpdateEvent {
  readonly reason: 'task_space.updated' | 'chats.changed' | 'local_mutation';
  readonly projectKey?: string;
  readonly taskId?: string;
}

export type TaskSpaceNavigateTarget =
  | { readonly kind: 'board'; readonly project: string }
  | { readonly kind: 'chat'; readonly chatId: string };

export const TASK_CATEGORY_LABELS: Readonly<Record<TaskCategory, string>> = {
  feature: '新功能',
  bugfix: '修 Bug',
  maintenance: '维护',
  research: '调研'
};

export const TASK_STATUS_LABELS: Readonly<Record<TaskStatus, string>> = {
  backlog: '待规划',
  in_progress: '运行·推进中',
  needs_me: '需要我处理',
  done: '已完成'
};

export const TASK_NEEDS_ME_REASON_LABELS: Readonly<Record<TaskNeedsMeReason, string>> = {
  question: '提问待拍板',
  review: '待验收',
  blocked: '运行受阻',
  manual: '待处理'
};

export const TASK_HANDOFF_KIND_LABELS: Readonly<Record<TaskHandoffKind, string>> = {
  assign_manager: '交给 Manager',
  assign_role: '指派角色',
  role_relay: '角色接力',
  human_reply: '人工批复',
  human_takeover: '人工接管',
  review_verdict: '验收裁定'
};
