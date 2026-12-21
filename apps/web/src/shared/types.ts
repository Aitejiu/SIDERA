export type AuthMode = 'local_loopback' | 'remote_device' | 'unauthenticated';

export interface ApiErrorPayload {
  readonly error: string;
  readonly message: string;
}

export interface HealthPayload {
  readonly ok: boolean;
  readonly version: string;
  readonly defaultWorkspaceCwd: string;
}

export interface RuntimeBrandInfo {
  readonly name: string;
  readonly icon: string;
  readonly icons?: {
    readonly light: string;
    readonly dark: string;
  };
}

export interface RuntimeStaticCapabilities {
  readonly steer?: boolean;
  readonly images?: boolean;
  readonly manualCompaction?: boolean;
  readonly stopTask?: boolean;
  readonly fileChanges?: boolean;
  readonly nativeSessionFile?: boolean;
  readonly sideQuestion?: boolean;
  readonly ephemeral?: boolean;
  readonly upgrade?: boolean;
  readonly historyInjection?: boolean;
  readonly mcpTransports?: readonly string[];
  readonly supportsMcpCredentials?: boolean;
  readonly supportsSystemPromptReplace?: boolean;
  readonly supportsAppendSystemPrompt?: boolean;
  readonly supportsNativeReadOnly?: boolean;
  readonly supportsSandboxReadOnlyFallback?: boolean;
}

export interface RuntimeDescriptor {
  readonly id: string;
  readonly brand: RuntimeBrandInfo;
  readonly binaryNames: readonly string[];
  readonly binaryOverrideEnv?: string;
  readonly minVersion?: string;
  readonly suggestedMinVersion?: string;
  readonly verifiedPlatforms?: readonly string[];
  readonly supportsCrossCwdResume: boolean;
  readonly supportsHistoryInjection: boolean;
}

export interface RuntimeProbeResult {
  readonly runtimeId: string;
  readonly installed: boolean;
  readonly binaryPath?: string;
  readonly version?: string;
  readonly meetsMinVersion: boolean;
  readonly upgradeAdvice?: {
    readonly installedVersion: string;
    readonly suggestedMinVersion: string;
    readonly reason: string;
  } | null;
  readonly capabilities?: RuntimeStaticCapabilities;
}

export interface RuntimeModelOptionDetail {
  readonly id: string;
  readonly displayName?: string;
  readonly description?: string;
}

export interface RuntimeModelEntry {
  readonly id: string;
  readonly label: string;
  readonly effortLevels?: readonly string[];
  readonly effortDetails?: readonly RuntimeModelOptionDetail[];
  readonly defaultEffort?: string;
  readonly serviceTiers?: readonly string[];
  readonly serviceTierDetails?: readonly RuntimeModelOptionDetail[];
  readonly defaultServiceTier?: string;
  readonly supportsImages?: boolean;
  readonly contextWindow?: number;
}

export interface RuntimeModelsResponse {
  readonly runtimeId: string;
  readonly models: readonly RuntimeModelEntry[];
}

export interface RuntimeQuotaWindow {
  readonly label: string;
  readonly remainingPercent?: number;
  readonly usedPercent?: number;
  readonly resetsAt?: string;
}

export interface RuntimeAccountUsage {
  readonly runtimeId: string;
  readonly planName?: string;
  readonly windows: readonly RuntimeQuotaWindow[];
  readonly rawSummary?: Readonly<Record<string, unknown>>;
}

export interface RuntimeUpdateInfo {
  readonly runtimeId: string;
  readonly currentVersion?: string;
  readonly latestVersion?: string;
  readonly updateAvailable: boolean;
  readonly channel?: string;
  readonly source?: string;
  readonly managedExternally?: boolean;
  readonly unavailableReason?: string;
}

export interface RuntimeAuthStatus {
  readonly runtimeId: string;
  readonly authenticated: boolean;
  readonly method?: string;
  readonly accountLabel?: string;
  readonly detail?: string;
  readonly trainingOptIn?: boolean;
}

export interface RuntimeOverviewEntry {
  readonly id: string;
  readonly descriptor: RuntimeDescriptor;
  readonly probe: RuntimeProbeResult | null;
  readonly binaryPath: string | null;
}

export interface RuntimesListResponse {
  readonly runtimes: RuntimeOverviewEntry[];
}

export interface RuntimeProbeResponse {
  readonly probes: RuntimeProbeResult[];
  readonly runtimes: RuntimeOverviewEntry[];
}

export interface OarVersionStatus {
  readonly packageName: string;
  readonly installedVersion: string | null;
  readonly latestVersion: string | null;
  readonly updateAvailable: boolean;
  readonly error?: string;
}

export interface RuntimeCheckUpdatesResponse {
  readonly checkedAt: string;
  readonly oarDriver: OarVersionStatus;
  readonly runtimes: Record<string, RuntimeUpdateInfo | null>;
}

export interface RuntimeUsageTotals {
  readonly sessions: number;
  readonly requests: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly cacheSavingsUsd: number;
  readonly unpricedRequests: number;
  readonly failedRequests: number;
  readonly completedRequests: number;
  readonly cacheHitRate: number;
}

export interface RuntimeUsageModelBucket {
  readonly requests: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number;
}

export interface RuntimeUsageSeriesPoint {
  readonly date: string;
  readonly totals: RuntimeUsageTotals;
  readonly byModel: Readonly<Record<string, RuntimeUsageModelBucket>>;
  readonly tokens: number;
  readonly costUsd: number;
}

export interface RuntimeUsageBreakdownRow extends RuntimeUsageTotals {
  readonly key: string;
  readonly label: string;
  readonly model?: string;
  readonly provider?: string;
  readonly runtimeKind?: string;
  readonly roleId?: string | null;
  readonly roleName?: string | null;
}

export interface RuntimeUsageAnalyticsResponse {
  readonly computedAt: string;
  readonly days: number;
  readonly scope: 'all' | 'sidera' | 'local';
  readonly kind: string;
  readonly provider: string | null;
  readonly totals: RuntimeUsageTotals;
  readonly sourceTotals: {
    readonly sidera: RuntimeUsageTotals;
    readonly local: RuntimeUsageTotals;
  };
  readonly series: readonly RuntimeUsageSeriesPoint[];
  readonly byModel: readonly RuntimeUsageBreakdownRow[];
  readonly byProvider: readonly RuntimeUsageBreakdownRow[];
  readonly byRuntimeKind: readonly RuntimeUsageBreakdownRow[];
  readonly byRole: readonly RuntimeUsageBreakdownRow[];
  readonly availableProviders: readonly string[];
}

export type RuntimeUpdateJobStatus =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'unsupported';

export interface RuntimeUpdateJob {
  readonly id: string;
  readonly runtimeId: string;
  readonly status: RuntimeUpdateJobStatus;
  readonly resultKind?: 'upgraded' | 'up_to_date' | 'failed' | 'unsupported';
  readonly previousVersion?: string;
  readonly installedVersion?: string;
  readonly reason?: string;
  readonly output?: string;
  readonly error?: string;
  readonly message?: string;
  readonly queuedAt: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
}

export interface RuntimeUpdateJobsResponse {
  readonly jobs: RuntimeUpdateJob[];
}

export interface RolePermissions {
  readonly mode?: 'full-access' | 'read-only' | 'inherit';
  readonly disallowedTools?: readonly string[];
  readonly writablePaths?: readonly string[];
}

export interface RoleRecentChatSummary {
  readonly chatId: string;
  readonly sessionId: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly runtimeId: string;
  readonly cwd: string | null;
  readonly running: boolean;
}

export interface AgentProfile {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly avatar?: string;
  readonly systemPrompt?: string;
  readonly appendSystemPrompt?: string;
  readonly skillSlugs: readonly string[];
  readonly mcpServerNames: readonly string[];
  readonly permissions?: RolePermissions;
  readonly preferredRuntimeId?: string;
  readonly preferredModel?: string;
  readonly compaction?: {
    readonly autoCompactTokenLimit?: number;
    readonly autoCompactPercent?: number;
    readonly customPrompt?: string;
  };
  readonly nativeAutoMemory?: 'inherit' | 'off';
  readonly pluginIds?: readonly string[];
  readonly studioAuthority?: boolean;
  readonly ephemeral?: EphemeralRoleTag | null;
  readonly recentChats?: readonly RoleRecentChatSummary[];
}

export interface RolePresetTemplate extends AgentProfile {
  readonly templateId?: string;
  readonly studioAuthority?: boolean;
}

export interface ProfileIssue {
  readonly code: string;
  readonly message: string;
  readonly field?: string;
}

export interface ProfileValidation {
  readonly valid: boolean;
  readonly issues: readonly ProfileIssue[];
}

export interface RolesResponse {
  readonly roles: AgentProfile[];
  readonly avatars: string[];
  readonly presets?: readonly RolePresetTemplate[];
  readonly ephemeralRoles?: readonly AgentProfile[];
}

export interface RoleUpsertResponse {
  readonly role: AgentProfile;
  readonly compatibility: ProfileValidation | null;
}

export interface RolePromoteResponse {
  readonly promoted: boolean;
  readonly role: AgentProfile;
  readonly id?: string;
}

export interface RoleAiDraft {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly avatar?: string;
  readonly appendSystemPrompt: string;
  readonly permissions?: RolePermissions;
}

export interface RoleAiDraftResponse {
  readonly draft: RoleAiDraft;
}

export interface RoleValidateResponse {
  readonly profile?: AgentProfile;
  readonly runtimeId: string;
  readonly capabilitiesAvailable?: boolean;
  readonly valid: boolean;
  readonly issues: readonly ProfileIssue[];
}

export interface SkillEntry {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly sourceDir: string;
  readonly source?: 'managed' | 'external' | 'host';
  readonly registeredAt?: string;
}

export interface HostSkill extends SkillEntry {
  readonly skillMdPath?: string;
  readonly rootDir?: string;
}

export interface SkillListResponse {
  readonly skills: SkillEntry[];
}

export interface SkillDetailResponse {
  readonly skill: SkillEntry;
  readonly content: string;
}

export interface SkillsHostDiscoverResponse {
  readonly skills: HostSkill[];
}

export type SkillSourceChannel =
  | 'github'
  | 'well_known'
  | 'host_directory'
  | 'local_created';

export interface SkillUpdateItem {
  readonly slug: string;
  readonly channel: SkillSourceChannel;
  readonly installedVersion: string;
  readonly latestVersion: string;
  readonly updateAvailable: boolean;
  readonly canOneClickUpdate: boolean;
  readonly sourceLabel: string;
  readonly sourceDir?: string;
  readonly sourceUrl?: string;
  readonly installedHash?: string;
  readonly latestHash?: string;
  readonly lastCheckedAt?: string;
  readonly updatedAt?: string;
}

export interface SkillUpdateJob {
  readonly id: string;
  readonly slug: string;
  readonly batch: boolean;
  readonly batchId?: string;
  readonly status: 'queued' | 'running' | 'succeeded' | 'failed';
  readonly channel?: SkillSourceChannel;
  readonly sourceLabel?: string;
  readonly previousVersion?: string;
  readonly latestVersion?: string;
  readonly message?: string;
  readonly error?: string;
  readonly queuedAt: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
}

export interface SkillUpdatesResponse {
  readonly checkedAt: string;
  readonly items: Record<string, SkillUpdateItem>;
  readonly jobs: readonly SkillUpdateJob[];
}

export interface SkillAssignResponse {
  readonly assigned: readonly {
    readonly profileId: string;
    readonly skillSlugs: readonly string[];
  }[];
  readonly profiles?: readonly AgentProfile[];
}

export type McpValue =
  | { readonly kind: 'literal'; readonly value: string }
  | { readonly kind: 'secret'; readonly secretKey: string };

export interface McpStdioServerRecord {
  readonly name: string;
  readonly description?: string;
  readonly transport: 'stdio';
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, McpValue>>;
}

export interface McpHttpServerRecord {
  readonly name: string;
  readonly description?: string;
  readonly transport: 'http';
  readonly url: string;
  readonly headers?: Readonly<Record<string, McpValue>>;
}

export type McpServerRecord = McpStdioServerRecord | McpHttpServerRecord;

export interface McpProbeTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
}

export interface McpProbeResult {
  readonly ok: boolean;
  readonly transport: 'stdio' | 'http';
  readonly serverInfo?: { readonly name?: string; readonly version?: string };
  readonly protocolVersion?: string;
  readonly tools: readonly McpProbeTool[];
  readonly durationMs: number;
  readonly error?: string;
}

export interface DiscoveredHostMcp {
  readonly sourcePath: string;
  readonly name: string;
  readonly transport: 'stdio' | 'http';
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly envKeys?: readonly string[];
  readonly headerNames?: readonly string[];
  readonly sensitiveKeys: readonly string[];
}

export interface McpListResponse {
  readonly mcps: McpServerRecord[];
}

export interface McpHostDiscoverResponse {
  readonly mcps: DiscoveredHostMcp[];
}

export interface McpQuickTemplate {
  readonly id: string;
  readonly name: string;
  readonly title?: string;
  readonly label?: string;
  readonly description: string;
  readonly transport: 'stdio' | 'http';
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, McpValue>>;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, McpValue>>;
  readonly suggestedName?: string;
  readonly icon?: string;
  readonly category?: string;
}

export interface McpTemplatesResponse {
  readonly templates: readonly McpQuickTemplate[];
}

export type MemoryScope = 'global' | 'project' | 'role';

export interface ManagedMemory {
  readonly id: string;
  readonly title: string;
  readonly content: string;
  readonly scope: MemoryScope;
  readonly scopeTarget: string | null;
  readonly tags: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ManagedMemoryListResponse {
  readonly memories: readonly ManagedMemory[];
}

export interface ManagedMemoryUpsertResponse {
  readonly memory: ManagedMemory;
  readonly id?: string;
}

export interface SecretKeysResponse {
  readonly keys: string[];
}

export interface RemoteDeviceSummary {
  readonly deviceId: string;
  readonly label: string;
  readonly userAgentSummary: string;
  readonly createdAt: string;
  readonly lastSeenAt: string;
  readonly revokedAt?: string;
}

export interface RemoteAddress {
  readonly host: string;
  readonly kind: 'lan' | 'tailscale';
  readonly label: string;
}

export interface RemoteStatus {
  readonly authMode: AuthMode;
  readonly remoteEnabled: boolean;
  readonly machineLabel: string;
  readonly addresses: readonly RemoteAddress[];
  readonly currentDevice?: RemoteDeviceSummary;
  readonly devices: readonly RemoteDeviceSummary[];
}

export interface PairingCreateResponse {
  readonly pairingId: string;
  readonly token: string;
  readonly code: string;
  readonly expiresAt: string;
}

export interface PairingClaimResponse {
  readonly deviceId: string;
  readonly label: string;
  readonly expiresAt: string;
}

export interface AgentAttachment {
  readonly path: string;
  readonly mediaType?: string;
  readonly kind?: 'image' | 'text' | 'file';
  readonly lines?: string;
}

export interface QueuedInput {
  readonly queueId: string;
  readonly text: string;
  readonly attachments?: readonly AgentAttachment[];
  readonly images?: readonly { readonly path: string; readonly mediaType?: string }[];
  readonly enqueuedAt: string;
}

export interface ShellRecordDto {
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

export interface ChatSummary {
  readonly id: string;
  readonly sessionId: string;
  readonly title: string;
  readonly pinned: boolean;
  readonly archived: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly runtimeId: string;
  readonly cwd: string | null;
  readonly profileId?: string;
  readonly model: string | null;
  readonly effort: string | null;
  readonly turnCount: number;
  readonly running: boolean;
  readonly status: 'idle' | 'running';
  readonly pinnedAt?: string | null;
  readonly unbound?: boolean;
  readonly workspaceCwd?: string | null;
  readonly baseProfileId?: string | null;
  readonly permissionMode?: 'full-access' | 'read-only' | 'inherit' | null;
  readonly parentChatId?: string | null;
  readonly spaceId?: string | null;
  readonly demandId?: string | null;
  readonly subtopicId?: string | null;
  readonly subtopic?: string | null;
  readonly branch?: string | null;
  readonly worktreePath?: string | null;
  readonly repoRoot?: string | null;
  readonly isWorktree?: boolean;
  readonly roleKind?: string | null;
  readonly autonomyMode?: AutonomyMode | null;
  readonly lastReadAt?: string | null;
  readonly unreadCompletedAt?: string | null;
  readonly lastRuntimeSwitchNotice?: Record<string, unknown> | null;
  readonly shellRecords?: readonly ShellRecordDto[];
  readonly stagedShares?: readonly unknown[];
  readonly deliveredShares?: readonly unknown[];
  readonly forkContext?: string | null;
  readonly machineId?: string;
  readonly machineLabel?: string;
  readonly isSnapshot?: boolean;
}

export interface ChatState {
  readonly sessionId: string;
  readonly runtimeId: string;
  readonly cwd: string;
  readonly profileId?: string;
  readonly model: string | null;
  readonly effort: string | null;
  readonly turnCount: number;
  readonly nativeCursors: Readonly<Record<string, unknown>>;
  readonly queuedInputs: readonly QueuedInput[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface LedgerToolSummary {
  readonly callId: string;
  readonly toolName: string;
  readonly status: 'started' | 'completed' | 'failed';
  readonly preview: string;
  readonly blobId?: string;
}

export interface LedgerTurnCompleted {
  readonly kind: 'turn_completed';
  readonly seq: number;
  readonly turnNumber: number;
  readonly turnId: string;
  readonly runtimeId: string;
  readonly model: string | null;
  readonly userText: string;
  readonly attachments?: readonly AgentAttachment[];
  readonly assistantText: string;
  readonly toolSummaries: readonly LedgerToolSummary[];
  readonly fileChanges?: readonly { readonly path: string; readonly kind: 'add' | 'modify' | 'delete' }[];
  readonly usage?: unknown;
  readonly timestamp: string;
}

export interface LedgerCompactionCheckpoint {
  readonly kind: 'compaction_checkpoint';
  readonly seq: number;
  readonly coveredThroughTurn: number;
  readonly runtimeId: string;
  readonly visibility: 'plaintext' | 'encrypted_or_opaque';
  readonly summaryText: string | null;
  readonly preTokens?: number;
  readonly postTokens?: number;
  readonly timestamp: string;
}

export interface LedgerRuntimeSwitched {
  readonly kind: 'runtime_switched';
  readonly seq: number;
  readonly fromRuntimeId: string;
  readonly toRuntimeId: string;
  readonly atTurnNumber: number;
  readonly reason?: string;
  readonly timestamp: string;
}

export type LedgerEntry =
  | LedgerTurnCompleted
  | LedgerCompactionCheckpoint
  | LedgerRuntimeSwitched;

export interface PendingAskUserQuestion {
  readonly id?: string;
  readonly question: string;
  readonly options?: readonly string[];
  readonly multiSelect?: boolean;
}

export interface PendingAskUser {
  readonly requestId: string;
  readonly sessionId: string;
  readonly questions: readonly PendingAskUserQuestion[];
  readonly createdAt?: string;
}

export interface ChatDetailResponse {
  readonly chat: ChatSummary;
  readonly state: ChatState;
  readonly running: boolean;
  readonly ledger: readonly LedgerEntry[];
  readonly latestEventSeq?: number;
  readonly pendingAskUser: PendingAskUser | null;
  readonly pendingAskUsers?: readonly PendingAskUser[];
  readonly queuedInputs: readonly QueuedInput[];
}

export interface ChatListResponse {
  readonly chats: ChatSummary[];
}

export interface ChatCreateResponse {
  readonly chat: ChatSummary;
  readonly state: ChatState;
  readonly id: string;
  readonly sessionId: string;
}

export interface SwitchRuntimeResponse {
  readonly state: ChatState;
  readonly handoffStrategy: 'native_inject_or_delta' | 'budgeted_envelope';
  readonly handoffNotice: {
    readonly fromRuntimeId: string;
    readonly toRuntimeId: string;
    readonly handoffStrategy: 'native_inject_or_delta' | 'budgeted_envelope';
    readonly strategy?: 'native_inject_or_delta' | 'budgeted_envelope';
    readonly message: string;
  };
}

export interface LedgerSearchResponse {
  readonly query: string;
  readonly hits: readonly {
    readonly entry: LedgerEntry;
    readonly snippet: string;
    readonly turnNumber?: number;
  }[];
}

export interface CompactionResponse {
  readonly accepted: boolean;
  readonly reason?: string;
  readonly checkpoint?: {
    readonly summaryText?: string | null;
    readonly visibility?: string;
  };
  readonly ledgerEntry?: LedgerEntry;
}

export interface ChatSseEvent {
  readonly seq: number;
  readonly kind: string;
  readonly sessionId?: string;
  readonly text?: string;
  readonly status?: string;
  readonly running?: boolean;
  readonly requestId?: string;
  readonly questions?: readonly PendingAskUserQuestion[];
  readonly queuedInputs?: readonly QueuedInput[];
  readonly result?: unknown;
  readonly error?: string;
  readonly fromRuntimeId?: string;
  readonly toRuntimeId?: string;
  readonly atTurnNumber?: number;
  readonly [key: string]: unknown;
}

export interface WorkspaceTreeEntry {
  readonly name: string;
  readonly path: string;
  readonly kind: 'file' | 'dir';
  readonly size: number;
  readonly ignoredOrHeavy: boolean;
}

export interface WorkspaceTreeResponse {
  readonly root: string;
  readonly path: string;
  readonly entries: readonly WorkspaceTreeEntry[];
}

export interface WorkspaceFileResponse {
  readonly root: string;
  readonly path: string;
  readonly size: number;
  readonly truncated: boolean;
  readonly binary: boolean;
  readonly content: string;
}

export interface WorkspaceGitStatus {
  readonly isGitRepo: boolean;
  readonly branch: string | null;
  readonly files: readonly { readonly path: string; readonly status: string }[];
}

export interface WorkspaceGitDiff {
  readonly isGitRepo: boolean;
  readonly path: string | null;
  readonly diff: string;
  readonly truncated: boolean;
  readonly untracked?: boolean;
}

export interface PickPathResponse {
  readonly cancelled: boolean;
  readonly path: string | null;
  readonly registeredRoot?: string | null;
  readonly isDirectory?: boolean;
}

export interface LocalAppsResponse {
  readonly apps: readonly LocalAppDescriptor[];
  readonly availableApps?: readonly LocalAppDescriptor[];
  readonly editors?: readonly LocalAppDescriptor[];
  readonly terminals?: readonly LocalAppDescriptor[];
  readonly system?: readonly LocalAppDescriptor[];
  readonly installedIds?: readonly string[];
  readonly platform?: string;
}

export interface WorkspaceFileIndexResponse {
  readonly root: string;
  readonly files: readonly string[];
  readonly paths?: readonly string[];
  readonly entries?: readonly string[];
  readonly total: number;
  readonly limit: number;
  readonly truncated: boolean;
}

export interface ChatSideQuestionResponse {
  readonly ok: boolean;
  readonly question: string;
  readonly answer: string | null;
  readonly errorMessage?: string;
  readonly usage?: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens?: number;
    readonly cacheWriteTokens?: number;
    readonly reasoningTokens?: number;
  };
  readonly mechanism: 'native_fork' | 'ephemeral_readonly';
  readonly runtimeId: string;
  readonly answeredAt: string;
}

export interface WorkspaceTerminalSummary {
  readonly terminalId: string;
  readonly id?: string;
  readonly chatId: string;
  readonly title: string;
  readonly cwd: string;
  readonly shell: string;
  readonly cols: number;
  readonly rows: number;
  readonly status: 'running' | 'exited';
  readonly running?: boolean;
  readonly exited?: boolean;
  readonly exitCode?: number | null;
  readonly signal?: string | null;
  readonly pid?: number | null;
  readonly createdAt: string;
  readonly exitedAt?: string | null;
  readonly earliestSeq?: number;
  readonly latestSeq?: number;
}

export interface WorkspaceTerminalEvent {
  readonly seq: number;
  readonly kind: 'snapshot' | 'output' | 'resync' | 'exit' | string;
  readonly terminalId?: string;
  readonly data?: string;
  readonly snapshot?: string;
  readonly terminal?: WorkspaceTerminalSummary;
  readonly earliestSeq?: number;
  readonly latestSeq?: number;
  readonly exitCode?: number | null;
  readonly signal?: string | null;
  readonly timestamp?: string;
}

export interface PermissionPolicy {
  readonly mode?: 'read-only' | 'inherit' | 'full-access';
  readonly disallowedTools?: readonly string[];
  readonly writablePaths?: readonly string[];
}

export interface AuthorityPolicy {
  readonly [key: string]: unknown;
}

export interface TaskSpaceSeat {
  readonly seatId: string;
  readonly name: string;
  readonly roleTitle?: string;
  readonly runtimeId: string;
  readonly profileId?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly maxConcurrent: number;
  readonly onHold: boolean;
  readonly permissions?: PermissionPolicy;
  readonly authority?: AuthorityPolicy;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly avatar?: string;
  readonly profile?: {
    readonly id: string;
    readonly name: string;
    readonly avatar: string | null;
    readonly permissions: RolePermissions | null;
  } | null;
}

export interface DispatchLease {
  readonly dispatchId: string;
  readonly taskId: string;
  readonly seatId: string;
  readonly leaseEpoch: number;
  readonly attemptNumber: number;
  readonly status: string;
  readonly retryOf?: string;
  readonly worktreeLeaseId?: string;
  readonly summary?: string;
  readonly artifacts?: readonly string[];
  readonly fenceReason?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly reportedAt?: string;
}

export interface WorkspaceLease {
  readonly leaseId: string;
  readonly baseDir: string;
  readonly cwd: string;
  readonly ownerId: string;
  readonly isolation: 'shared' | 'worktree';
  readonly access: 'read-only' | 'full-access';
  readonly branchName?: string;
  readonly worktreeDir?: string;
  readonly status: 'active' | 'released';
  readonly worktreeFate?: 'removed' | 'kept' | 'kept_dirty';
  readonly createdAt: string;
  readonly releasedAt?: string;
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
  readonly latestDispatch?: DispatchLease | null;
  readonly worktreeLease?: WorkspaceLease;
  readonly worktreeCwd?: string;
}

export interface DecisionGate {
  readonly gateId: string;
  readonly kind: 'approval' | 'clarification' | 'review' | 'escalation';
  readonly question: string;
  readonly options?: readonly string[];
  readonly requestedBySeatId?: string;
  readonly taskId?: string;
  readonly status: 'pending' | 'resolved' | 'cancelled';
  readonly resolution?: string;
  readonly chosenOption?: string;
  readonly resolvedBy?: string;
  readonly reason?: string;
  readonly createdAt: string;
  readonly resolvedAt?: string;
  readonly cancelledAt?: string;
}

export interface BlackboardEntry {
  readonly key: string;
  readonly value: unknown;
  readonly authorSeatId: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TaskSpaceRecord {
  readonly spaceId: string;
  readonly title: string;
  readonly projectPath: string;
  readonly runId: string;
  readonly archived: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly autonomyMode?: AutonomyMode;
  readonly conventions?: ProjectConventions;
  readonly agentPool?: AgentPoolInfo;
  readonly demandCount?: number;
  readonly subtopicCount?: number;
}

export interface TaskSpaceSummary extends TaskSpaceRecord {
  readonly totalTasks: number;
  readonly inProgress: number;
  readonly inReview: number;
  readonly openGates: number;
  readonly completed: number;
  readonly counts?: {
    readonly totalTasks: number;
    readonly inProgress: number;
    readonly inReview: number;
    readonly openGates: number;
    readonly completed: number;
  };
  readonly running?: boolean;
  readonly demandCount?: number;
  readonly awaitingDecisions?: number;
  readonly managerChatRunning?: boolean;
}

export type AutonomyMode =
  | 'plan_then_merge_gate'
  | 'auto_until_merge_gate'
  | 'full_local_auto';

export type BranchPolicy = 'isolated_no_merge' | 'verify_then_merge' | 'direct_branch';

export type DemandStatus =
  | 'memo'
  | 'awaiting_plan'
  | 'in_progress'
  | 'awaiting_merge'
  | 'done'
  | 'archived';

export type DemandDestination = 'manager' | 'memo' | 'subtask';

export interface ProjectConventions {
  readonly branchPolicy: BranchPolicy;
  readonly baseBranch: string;
  readonly branchPrefix: string;
  readonly protectedPaths: readonly string[];
  readonly verificationCommands: readonly string[];
  readonly reviewPolicy: string;
  readonly documents?: readonly string[];
  readonly detectedDocuments?: readonly string[];
  readonly updatedAt?: string;
}

export interface RoleProposal {
  readonly proposalId: string;
  readonly demandId: string | null;
  readonly profileId: string;
  readonly name: string;
  readonly description: string;
  readonly avatar?: string;
  readonly permissions?: RolePermissions | PermissionPolicy;
  readonly appendSystemPrompt?: string;
  readonly systemPrompt?: string;
  readonly preferredRuntimeId?: string;
  readonly skillSlugs?: readonly string[];
  readonly mcpServerNames?: readonly string[];
  readonly status: 'pending' | 'approved' | 'rejected';
  readonly createdAt: string;
  readonly resolvedAt?: string;
  readonly resolvedBy?: string;
}

export interface EphemeralRoleTag {
  readonly demandId: string;
  readonly demandTitle: string;
  readonly spaceId: string;
  readonly archived: boolean;
  readonly createdAt: string;
  readonly archivedAt?: string;
}

export interface AgentPoolProfile extends AgentProfile {
  readonly studioAuthority?: boolean;
  readonly ephemeral?: EphemeralRoleTag | null;
}

export interface AgentPoolInfo {
  readonly managerProfileId: string;
  readonly managerChatId: string | null;
  readonly mode: 'all' | 'selected';
  readonly allowedProfileIds: readonly string[];
  readonly updatedAt?: string;
  readonly managerChatRunning?: boolean;
  readonly managerChatUnread?: string | null;
  readonly proposedRoles?: readonly RoleProposal[];
  readonly allProposals?: readonly RoleProposal[];
  readonly availableProfiles?: readonly AgentPoolProfile[];
}

export interface PeerDiffStats {
  readonly files: number;
  readonly additions: number;
  readonly deletions: number;
}

export interface PeerSessionInfo {
  readonly profileId: string;
  readonly chatId: string;
  readonly runtimeId: string;
  readonly roleKind: string;
  readonly readOnly: boolean;
  readonly status: string;
  readonly reportedStatus?: string;
  readonly summary?: string;
  readonly question?: string;
  readonly options?: readonly string[];
  readonly askId?: string;
  readonly lastPrompt?: string;
  readonly lastDispatchedAt?: string;
  readonly lastCompletedAt?: string;
  readonly dispatchSeq?: number;
  readonly commit?: string | null;
  readonly diff?: PeerDiffStats | null;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface TaskSpaceSubtopic {
  readonly subtopicId: string;
  readonly demandId: string;
  readonly title: string;
  readonly slug: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly baseCommit?: string | null;
  readonly worktreePath: string;
  readonly status: string;
  readonly worktreeRemoved: boolean;
  readonly description?: string | null;
  readonly sessions?: Readonly<Record<string, PeerSessionInfo>>;
  readonly peers?: readonly PeerSessionInfo[];
  readonly participants?: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly mergedAt?: string | null;
  readonly mergeCommit?: string | null;
  readonly archivedAt?: string | null;
}

export interface DemandDecisionItem {
  readonly kind: 'awaiting_plan' | 'awaiting_merge' | 'worker_ask';
  readonly demandId: string;
  readonly title: string;
  readonly summary?: string;
  readonly planMarkdown?: string | null;
  readonly proposedRoles?: readonly RoleProposal[];
  readonly subtopicId?: string | null;
  readonly branch?: string | null;
  readonly baseBranch?: string | null;
  readonly worktreePath?: string | null;
  readonly askId?: string;
  readonly chatId?: string;
  readonly profileId?: string;
  readonly question?: string;
  readonly options?: readonly string[];
}

export interface TaskSpaceDemand {
  readonly demandId: string;
  readonly spaceId: string;
  readonly title: string;
  readonly goal: string;
  readonly briefMarkdown: string;
  readonly destination?: DemandDestination;
  readonly parentDemandId?: string | null;
  readonly status: DemandStatus;
  readonly planMarkdown?: string | null;
  readonly planSummary?: string | null;
  readonly ephemeralProfileIds?: readonly string[];
  readonly subtopicIds?: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archivedAt?: string | null;
  readonly completedAt?: string | null;
  readonly proposedRoles?: readonly RoleProposal[];
  readonly pendingProposals?: readonly RoleProposal[];
  readonly subtopics?: readonly TaskSpaceSubtopic[];
  readonly participants?: readonly string[];
  readonly participantDetails?: readonly {
    readonly profileId: string;
    readonly chatId: string;
    readonly roleKind: string;
    readonly readOnly: boolean;
    readonly status: string;
    readonly subtopicId: string;
    readonly avatar?: string;
  }[];
  readonly subtaskDemandIds?: readonly string[];
  readonly childDemandIds?: readonly string[];
  readonly subtasks?: readonly {
    readonly demandId: string;
    readonly title: string;
    readonly status: DemandStatus;
  }[];
  readonly nextStepSummary?: string;
  readonly decisions?: readonly DemandDecisionItem[];
  readonly decision?: DemandDecisionItem | null;
  readonly pendingDecision?: DemandDecisionItem | null;
  readonly pendingAsk?: Readonly<Record<string, unknown>> | null;
}

export interface ManagerChatView {
  readonly chatId?: string;
  readonly id?: string;
  readonly sessionId?: string;
  readonly title?: string;
  readonly running?: boolean;
  readonly status?: string;
  readonly unreadCompletedAt?: string | null;
  readonly lastReadAt?: string | null;
  readonly autonomyMode?: AutonomyMode | null;
  readonly parentChatId?: string | null;
  readonly spaceId?: string;
  readonly roleKind?: string;
}

export interface TaskSpaceSnapshot {
  readonly space: TaskSpaceRecord;
  readonly spaceId: string;
  readonly runId: string;
  readonly runState: {
    readonly runId: string;
    readonly objective: string;
    readonly defaultCwd?: string;
    readonly createdAt?: string;
    readonly updatedAt?: string;
    readonly [key: string]: unknown;
  };
  readonly isRunning: boolean;
  readonly seats: readonly TaskSpaceSeat[];
  readonly tasks: readonly TaskRecord[];
  readonly convergence: 'empty' | 'all_done' | 'blocked' | 'active';
  readonly dispatches: readonly DispatchLease[];
  readonly worktreeLeases: readonly WorkspaceLease[];
  readonly gates: readonly DecisionGate[];
  readonly blackboard: readonly BlackboardEntry[];
  readonly autonomyMode?: AutonomyMode;
  readonly conventions?: ProjectConventions;
  readonly agentPool?: AgentPoolInfo;
  readonly managerChatId?: string | null;
  readonly managerChat?: ManagerChatView | null;
  readonly managerRunning?: boolean;
  readonly inboxCount?: number;
  readonly demands?: readonly TaskSpaceDemand[];
  readonly subtopics?: readonly TaskSpaceSubtopic[];
  readonly proposals?: readonly RoleProposal[];
  readonly decisions?: readonly DemandDecisionItem[];
  readonly pendingDecisions?: readonly DemandDecisionItem[];
}

export interface TaskSpaceInboxResponse {
  readonly chatId: string;
  readonly inbox: readonly Readonly<Record<string, unknown>>[];
  readonly items?: readonly Readonly<Record<string, unknown>>[];
  readonly receipts?: readonly Readonly<Record<string, unknown>>[];
  readonly count: number;
  readonly pendingCount?: number;
  readonly parkedCount?: number;
  readonly held: boolean;
  readonly presenceActive?: boolean;
  readonly managerRunning?: boolean;
  readonly presence?: {
    readonly active: boolean;
    readonly reason: string | null;
    readonly expiresAt: string | null;
  };
}

export interface LocalAppDescriptor {
  readonly id: string;
  readonly name: string;
  readonly kind: 'editor' | 'system' | 'terminal';
  readonly installed: boolean;
  readonly appPath?: string;
  readonly command?: string;
  readonly bundleId?: string;
}

export interface WorkspaceDirectoryEntry {
  readonly name: string;
  readonly path: string;
  readonly gitBranch: string | null;
  readonly isGitRepo: boolean;
}

export interface WorkspaceDirectoriesResponse {
  readonly homeDirectory: string | null;
  readonly currentPath: string | null;
  readonly parentPath: string | null;
  readonly directories: readonly WorkspaceDirectoryEntry[];
}

export interface TaskSpaceListResponse {
  readonly spaces: TaskSpaceSummary[];
}

export interface TaskSpaceDiffResponse {
  readonly diffStat: {
    readonly leaseId: string;
    readonly cwd: string;
    readonly changedFiles: readonly {
      readonly path: string;
      readonly status: string;
      readonly additions: number;
      readonly deletions: number;
    }[];
    readonly totalAdditions: number;
    readonly totalDeletions: number;
    readonly clean: boolean;
  };
  readonly patch: string;
  readonly patchTruncated?: boolean;
  readonly baseCommit: string | null;
  readonly headCommit: string | null;
  readonly leaseId: string;
  readonly cwd: string | null;
}

export interface OrchestrationSseEvent {
  readonly seq: number;
  readonly runId?: string;
  readonly kind: string;
  readonly type?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
  readonly timestamp?: string;
}

export type FederationEndpointKind = 'lan' | 'overlay_ip' | 'public' | 'loopback';

export interface FederationEndpointDto {
  readonly kind: FederationEndpointKind;
  readonly url: string;
  readonly label?: string;
}

export interface FederationMachineStatusDto {
  readonly machineId: string;
  readonly label: string;
  readonly alias?: string;
  readonly isSelf: boolean;
  readonly online: boolean;
  readonly isSnapshot: boolean;
  readonly hostname: string;
  readonly platform: string;
  readonly endpoints: readonly FederationEndpointDto[];
  readonly latencyMs: number | null;
  readonly lastSeenAt: string | null;
  readonly connectionKind: 'self' | 'direct' | 'tunnel' | 'snapshot' | 'offline';
}

export interface FederationStatusResponse {
  readonly selfMachineId: string;
  readonly selfLabel: string;
  readonly isFederated: boolean;
  readonly machines: readonly FederationMachineStatusDto[];
}

export interface FederationPanoramaMachine {
  readonly machineId: string;
  readonly label: string;
  readonly alias?: string;
  readonly isSelf: boolean;
  readonly online: boolean;
  readonly isSnapshot: boolean;
  readonly hostname: string;
  readonly platform: string;
  readonly endpoints: readonly FederationEndpointDto[];
  readonly latencyMs: number | null;
  readonly lastSeenAt: string | null;
  readonly chatsCount: number;
  readonly chatCount: number;
  readonly activeRunningCount: number;
  readonly runningCount: number;
  readonly runtimes: readonly string[];
  readonly runtimeDetails?: readonly {
    readonly id: string;
    readonly label?: string;
    readonly installed: boolean;
    readonly version?: string;
  }[];
  readonly connectionKind: 'self' | 'direct' | 'tunnel' | 'snapshot' | 'offline';
}

export interface FederationCatalogMatrixEntry {
  readonly kind: 'role' | 'skill';
  readonly id: string;
  readonly slug: string;
  readonly name?: string;
  readonly hash?: string;
  readonly hashes: Readonly<Record<string, string | null>>;
  readonly states: Readonly<Record<string, 'present' | 'missing' | 'diverged'>>;
  readonly machines: Readonly<Record<string, 'present' | 'missing' | 'diverged'>>;
}

export interface FederationCatalogMatrix {
  readonly roles: readonly FederationCatalogMatrixEntry[];
  readonly skills: readonly FederationCatalogMatrixEntry[];
}

export interface FederationPanoramaResponse {
  readonly generatedAt: string;
  readonly selfMachineId: string;
  readonly isFederated: boolean;
  readonly machines: readonly FederationPanoramaMachine[];
  readonly chatsByMachine: Readonly<Record<string, readonly ChatSummary[]>>;
  readonly catalogMatrix: FederationCatalogMatrix;
}

export interface FederationDistributeItemResult {
  readonly kind: 'role' | 'skill';
  readonly id: string;
  readonly status:
    | 'created'
    | 'updated'
    | 'already_synced'
    | 'conflict'
    | 'unreachable'
    | 'missing_source';
  readonly message?: string;
  readonly dependency?: boolean;
}

export interface FederationDistributeTargetResult {
  readonly machineId: string;
  readonly machineLabel: string;
  readonly ok: boolean;
  readonly items: readonly FederationDistributeItemResult[];
}

export interface FederationDistributeResponse {
  readonly mode: 'create_only' | 'overwrite_confirmed';
  readonly kind: 'role' | 'skill';
  readonly results: readonly FederationDistributeTargetResult[];
}

export interface PeerJoinCreateResponse {
  readonly joinCode: string;
  readonly code?: string;
  readonly expiresAt: string;
  readonly machineId: string;
  readonly label: string;
  readonly endpoints: readonly FederationEndpointDto[];
}

export interface PeerTransferJobDto {
  readonly id: string;
  readonly kind: string;
  readonly status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  readonly targetMachineId: string;
  readonly targetLabel?: string;
  readonly sourceChatId?: string;
  readonly sourcePath: string;
  readonly targetScope: 'workspace_relative' | 'downloads';
  readonly targetDir: string;
  readonly fileName: string;
  readonly direction: 'send' | 'receive';
  readonly isDirectory: boolean;
  readonly relay: boolean;
  readonly bytesTotal: number;
  readonly bytesTransferred: number;
  readonly speedBps: number;
  readonly progress: number;
  readonly queuedAt: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly error?: string;
}

export interface PeerTransferListResponse {
  readonly transfers: readonly PeerTransferJobDto[];
}

export interface UploadedFileDto {
  readonly relativePath?: string;
  readonly absolutePath: string;
  readonly sizeBytes: number;
  readonly mimeType: string;
  readonly isImage: boolean;
  readonly fileName?: string;
  readonly chatId?: string;
}

export interface WorkspaceUploadResponse {
  readonly uploaded: boolean;
  readonly archive: boolean;
  readonly relativePath?: string;
  readonly absolutePath?: string;
  readonly targetDir?: string;
  readonly fileName?: string;
  readonly sizeBytes?: number;
  readonly mimeType?: string;
  readonly isImage?: boolean;
}
