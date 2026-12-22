export type AutonomyMode =
  | 'plan_then_merge_gate'
  | 'auto_until_merge_gate'
  | 'full_local_auto';
export type ChatPermissionMode = 'full-access' | 'read-only' | 'inherit';

export interface RuntimeSwitchNotice {
  readonly fromRuntimeId: string;
  readonly toRuntimeId: string;
  readonly handoffStrategy: 'native_inject_or_delta' | 'budgeted_envelope';
  readonly message: string;
  readonly at: string;
}

export interface ShellRecord {
  readonly id: string;
  readonly command: string;
  readonly cwd: string;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly timedOut: boolean;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly durationMs: number;
}

export interface ChatShareDeliveryRecord {
  readonly shareId: string;
  readonly envelope: string;
  readonly deliveryMode: 'stage_draft' | 'send_now';
  readonly targetKind: 'chat' | 'demand_brief';
  readonly createdAt: string;
  readonly sourceChatId?: string;
  readonly title?: string;
}

export interface ChatModelOverride {
  readonly providerId?: string;
  readonly modelId: string;
}

export interface ChatThinkingOverride {
  readonly variant?: string;
}

export interface ChatTodoSummary {
  readonly total: number;
  readonly completed: number;
  readonly activeText?: string;
  readonly items: ReadonlyArray<{ readonly content: string; readonly status: string }>;
}

export interface ChatMetadata {
  readonly sessionId: string;
  title: string;
  pinned: boolean;
  pinnedAt: string | null;
  archived: boolean;
  unbound: boolean;
  workspaceCwd: string | null;
  parentChatId: string | null;
  spaceId: string | null;
  demandId: string | null;
  subtopicId: string | null;
  subtopic: string | null;
  branch: string | null;
  worktreePath: string | null;
  repoRoot: string | null;
  isWorktree: boolean;
  roleKind: string | null;
  baseProfileId: string | null;
  permissionMode: ChatPermissionMode | null;
  autonomyMode: AutonomyMode | null;
  lastReadAt: string | null;
  unreadCompletedAt: string | null;
  lastRuntimeSwitchNotice: RuntimeSwitchNotice | null;
  shellRecords: ShellRecord[];
  stagedShares: ChatShareDeliveryRecord[];
  deliveredShares: ChatShareDeliveryRecord[];
  forkContext?: string | null;
  revision: number;
  topic: string | null;
  queuePaused: boolean;
  modelOverride: ChatModelOverride | null;
  thinkingOverride: ChatThinkingOverride | null;
  todoSummary: ChatTodoSummary | null;
  createdAt: string;
  updatedAt: string;
}

export interface ChatMetadataStore {
  get(sessionId: string): ChatMetadata | null;
  list(): readonly ChatMetadata[];
  ensureDefault(sessionId: string, defaults?: Partial<ChatMetadata>): ChatMetadata;
  upsert(sessionId: string, patch: Partial<ChatMetadata>): ChatMetadata;
  remove(sessionId: string): boolean;
  clearParentReferences(parentChatId: string): readonly string[];
  appendShellRecord(sessionId: string, record: ShellRecord): ChatMetadata;
  appendShareDelivery(
    sessionId: string,
    record: ChatShareDeliveryRecord,
    delivered: boolean
  ): ChatMetadata;
  filePath(): string;
  flush?(): Promise<void>;
  syncFromSessionState?(state: {
    readonly sessionId: string;
    readonly revision?: number;
    readonly updatedAt?: string;
  }): ChatMetadata | null;
}
