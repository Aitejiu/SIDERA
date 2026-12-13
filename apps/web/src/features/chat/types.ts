export interface ModelSelection {
  readonly providerId: string;
  readonly modelId: string;
  readonly variant?: string;
}

export interface ThinkingSelection {
  readonly variant: string;
}

export type ExecutionPermissionMode =
  | 'full-access'
  | 'auto'
  | 'accept-edits'
  | 'plan'
  | 'inherit';

export interface ExecutionContextUsage {
  readonly contextTokens?: number;
  readonly contextWindow?: number;
}

export type ExecutionState =
  | 'preparing'
  | 'waiting'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'interrupted'
  | 'unknown';

export interface NativeSessionRef {
  readonly runtimeId: string;
  readonly sessionId: string;
}

export interface ChatRoleSwitchReceipt {
  readonly operationId: string;
  readonly chatId: string;
  readonly status: 'accepted' | 'duplicate';
  readonly fromRoleId: string;
  readonly toRoleId: string;
  readonly targetRoleRevision: number;
  readonly runtimeId: string;
  readonly revision: number;
}

export interface ChatContextRestartRequest {
  readonly operationId: string;
  readonly expectedRevision: number;
  readonly expectedNativeSessionRef: NativeSessionRef;
  readonly expectedDirectory: string;
  readonly unavailableInputId: string;
}

export type ChatContextRestartStatus = 'accepted' | 'duplicate';

export interface ChatContextRestartReceipt {
  readonly operationId: string;
  readonly chatId: string;
  readonly status: ChatContextRestartStatus;
  readonly revision: number;
  readonly fromNativeSessionRef: NativeSessionRef;
  readonly unavailableInputId: string;
  readonly unavailableExecutionId: string;
  readonly boundarySequence: number;
  readonly roleId: string;
  readonly runtimeId: string;
  readonly directory: string;
  readonly reasonCode: 'session_resume_not_found';
  readonly queuePaused: true;
  readonly next: 'explicit_input_and_resume';
}

export type ChatTodoItemStatus = 'pending' | 'in_progress' | 'completed';

export interface ChatTodoItem {
  readonly content: string;
  readonly status: ChatTodoItemStatus;
  readonly activeForm?: string;
}

export interface ChatTodoSummary {
  readonly total: number;
  readonly completed: number;
  readonly inProgress: number;
  readonly activeText?: string;
  readonly items: readonly ChatTodoItem[];
  readonly updatedAt: string;
}

export type ChatTitleSource = 'default' | 'auto_initial' | 'auto_summary' | 'explicit';
export type ChatTopicGroupScope = 'topic' | 'subtopic';

export interface ChatSummary {
  readonly chatId: string;
  readonly roleId: string;
  readonly title: string;
  readonly topic?: string;
  readonly subtopic?: string;
  readonly titleSource?: ChatTitleSource;
  readonly directory?: string;
  readonly parentChatId?: string;
  readonly pinnedAt?: string;
  readonly status: 'active' | 'archived';
  readonly queuePaused: boolean;
  readonly settings: {
    readonly model?: ModelSelection;
    readonly thinking?: ThinkingSelection;
    readonly permissionMode?: ExecutionPermissionMode;
  };
  readonly revision: number;
  readonly currentInputId?: string;
  readonly currentExecutionId?: string;
  readonly currentExecutionState?: ExecutionState;
  readonly nativeSessionRef?: NativeSessionRef;
  readonly todoSummary?: ChatTodoSummary;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ChatSetDirectoryReceipt {
  readonly operationId: string;
  readonly chatId: string;
  readonly status: 'accepted' | 'duplicate';
  readonly changed: boolean;
  readonly handoffArmed: boolean;
  readonly chat: ChatSummary;
  readonly record?: ChatRecord;
}

export interface ChatGroupTopicRenameReceipt {
  readonly scope: ChatTopicGroupScope;
  readonly toValue: string | null;
  readonly updatedChatIds: readonly string[];
  readonly chats: readonly ChatSummary[];
}

export interface ChatSummarizeTitleReceipt {
  readonly chatId: string;
  readonly title: string;
  readonly previousTitle: string;
  readonly changed: boolean;
  readonly titleSource: ChatTitleSource;
  readonly chat: ChatSummary;
}

export interface ChatCompactReceipt {
  readonly operationId: string;
  readonly chatId: string;
  readonly status: 'completed' | 'unconfirmed';
  readonly reasonCode?: string;
  readonly nativeSessionRef: NativeSessionRef;
  readonly contextUsage?: ExecutionContextUsage;
}

export interface ChatCompactedRecordData {
  readonly operationId: string;
  readonly nativeSessionRef: NativeSessionRef;
  readonly contextUsage?: ExecutionContextUsage;
}

export type ChatTurnSnapshotFileStatus = 'added' | 'deleted' | 'modified';
export type ChatTurnSnapshotReason =
  | 'turn_in_progress'
  | 'execution_state_unverified'
  | 'native_input_missing'
  | 'preparation_missing'
  | 'session_missing'
  | 'session_busy'
  | 'directory_changed'
  | 'process_not_available'
  | 'native_adapter_unsupported'
  | 'native_version_unsupported'
  | 'native_unavailable'
  | 'native_identity_unverified'
  | 'native_idle_unverified'
  | 'native_response_invalid'
  | 'native_response_too_large'
  | 'request_not_authorized'
  | 'runtime_closed';

export interface ChatTurnSnapshotFile {
  readonly file: string;
  readonly status: ChatTurnSnapshotFileStatus;
  readonly additions: number;
  readonly deletions: number;
  readonly patchStatus: 'available' | 'truncated' | 'omitted';
  readonly patch?: string;
  readonly more: boolean;
}

export type ChatTurnSnapshot =
  | {
      readonly executionId: string;
      readonly source: 'native-turn-snapshot';
      readonly status: 'ready';
      readonly observedAt: string;
      readonly files: readonly ChatTurnSnapshotFile[];
      readonly more: boolean;
      readonly truncated: boolean;
    }
  | {
      readonly executionId: string;
      readonly source: 'native-turn-snapshot';
      readonly status: 'pending' | 'unavailable' | 'unsupported';
      readonly reasonCode: ChatTurnSnapshotReason;
    };

export type ChatInputStatus =
  | 'pending'
  | 'preparing'
  | 'accepted'
  | 'waiting'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'interrupted'
  | 'unknown'
  | 'withdrawn'
  | 'rejected';

export interface ChatProjectRef {
  readonly relativePath: string;
  readonly lineStart?: number;
  readonly lineEnd?: number;
}

export interface ChatProjectRefView extends ChatProjectRef {
  readonly bytes: number;
  readonly sha256: string;
}

export interface ChatAttachment {
  readonly attachmentId: string;
  readonly chatId: string;
  readonly clientUploadId: string;
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ChatProjectContext {
  readonly authorized: boolean;
  readonly reasonCode?: string;
}

export interface ChatDirectorySuggestion {
  readonly path: string;
  readonly label: string;
}

export interface ChatDirectorySuggestions {
  readonly chatId: string;
  readonly scope: 'authorized-roots';
  readonly suggestions: readonly ChatDirectorySuggestion[];
  readonly truncated: boolean;
}

export interface WorkspaceDirectoryItem {
  readonly name: string;
  readonly path: string;
}

export interface WorkspaceQuickLocation {
  readonly label: string;
  readonly path: string;
}

export interface WorkspaceDirectoriesBrowseResult {
  readonly authorized: boolean;
  readonly currentPath: string | null;
  readonly parentPath: string | null;
  readonly roots: readonly WorkspaceDirectoryItem[];
  readonly directories: readonly WorkspaceDirectoryItem[];
  readonly truncated?: boolean;
  readonly homeDirectory?: string | null;
  readonly quickLocations?: readonly WorkspaceQuickLocation[];
}

export interface SystemPickPathRequest {
  readonly mode: 'directory' | 'file';
  readonly prompt?: string;
  readonly defaultPath?: string;
  readonly authorizeWorkspace?: boolean;
}

export interface SystemPickPathResult {
  readonly cancelled: boolean;
  readonly path: string | null;
  readonly authorized: boolean;
}

export interface ChatInput {
  readonly inputId: string;
  readonly chatId: string;
  readonly kind: 'message' | 'directory_command';
  readonly text: string;
  readonly status: ChatInputStatus;
  readonly queueOrder: number;
  readonly revision: number;
  readonly operationId?: string;
  readonly executionId?: string;
  readonly attemptOfInputId?: string;
  readonly reasonCode?: string;
  /** Durable effective-next selection for interrupt-and-send. */
  readonly priority?: true;
  readonly responsibleRole?: {
    readonly roleId: string;
    readonly roleRevision: number;
    readonly runtimeId: string;
  };
  readonly projectRefs?: readonly ChatProjectRefView[];
  readonly attachments?: readonly ChatAttachment[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type ChatPriorityState =
  | 'selected'
  | 'waiting_directory'
  | 'consumed'
  | 'cancelled';

export type ChatStopStatus = 'accepted' | 'stopped' | 'failed' | 'unknown';

export interface ChatStopReceipt {
  readonly operationId: string;
  readonly chatId: string;
  readonly status: ChatStopStatus;
  readonly reasonCode?: string;
}

export interface ChatApprovalReplyReceipt {
  readonly operationId: string;
  readonly chatId: string;
  readonly inputId: string;
  readonly executionId: string;
  readonly requestId: string;
  readonly decision: 'once' | 'reject';
  readonly status: 'accepted' | 'unknown';
  readonly reasonCode?: string;
}

export interface ChatInterruptAndSendReceipt {
  readonly operationId: string;
  readonly chatId: string;
  readonly inputId: string;
  readonly stop: ChatStopReceipt;
  readonly input: ChatInput;
  readonly priority: ChatPriorityState;
}

export interface ChatRecord {
  readonly chatId: string;
  readonly sequence: number;
  readonly kind: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly executionId?: string;
  readonly runtimeSequence?: number;
  readonly createdAt: string;
}

export interface ChatRecordsPage {
  readonly records: readonly ChatRecord[];
  readonly nextSequence: number;
  readonly hasMore: boolean;
}

export type ChatLocalCommandName = 'help' | 'status';

export interface ChatLocalCommandHelpCommand {
  readonly name: '/help' | '/status' | '/cd';
  readonly usage: string;
}

export interface ChatLocalCommandHelpResult {
  readonly command: 'help';
  readonly commands: readonly ChatLocalCommandHelpCommand[];
}

export interface ChatLocalCommandStatusCurrent {
  readonly kind: ChatInput['kind'];
  readonly status: ChatInputStatus;
  readonly executionState?: ExecutionState;
}

export interface ChatLocalCommandStatusResult {
  readonly command: 'status';
  readonly directory: string | null;
  readonly queuePaused: boolean;
  readonly pendingCount: number;
  readonly current: ChatLocalCommandStatusCurrent | null;
  readonly nativeSession: 'recorded' | 'none';
  readonly modelOverride: boolean;
  readonly thinkingOverride: boolean;
}

export type ChatLocalCommandResult =
  | ChatLocalCommandHelpResult
  | ChatLocalCommandStatusResult;

export interface ChatLocalCommandRecordData {
  readonly schema: 'sidera.chat-local-command.v1';
  readonly commandId: string;
  readonly command: ChatLocalCommandName;
  readonly result: ChatLocalCommandResult;
}

export interface ChatLocalCommandReceipt {
  readonly commandId: string;
  readonly chatId: string;
  readonly command: ChatLocalCommandName;
  readonly status: 'accepted' | 'duplicate';
  readonly record: ChatRecord;
}

export interface ChatShellCommandRecordData {
  readonly schema: 'sidera.chat-shell-command.v1';
  readonly commandId: string;
  readonly command: string;
  readonly directory: string;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly truncated: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
}

export interface ChatShellCommandReceipt {
  readonly commandId: string;
  readonly chatId: string;
  readonly status: 'accepted' | 'duplicate';
  readonly record: ChatRecord;
}

export interface ChatSearchHit {
  readonly chatId: string;
  readonly snippet: string;
}

export interface ExecutionSnapshot {
  readonly contractVersion: string;
  readonly executionId: string;
  readonly runtimeId: string;
  readonly state: ExecutionState;
  readonly requestedModel: ModelSelection;
  readonly reportedModel?: ModelSelection;
  readonly nativeSessionRef?: NativeSessionRef;
  readonly lastEventSequence: number;
  readonly reasonCode?: string;
}

export interface RoleSummary {
  readonly roleId: string;
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly avatar?: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archived: boolean;
  readonly runtimeConfigId?: string;
  readonly model?: ModelSelection;
  readonly thinking?: ThinkingSelection;
  readonly permissionMode?: ExecutionPermissionMode;
  readonly resources: readonly ResourceRef[];
  readonly missing: readonly string[];
  readonly runnable: boolean;
}

export interface RoleDraft {
  readonly name?: string;
  readonly description?: string;
  readonly instructions?: string;
  readonly avatar?: string | null;
  readonly runtimeConfigId?: string | null;
  readonly model?: ModelSelection | null;
  readonly thinking?: ThinkingSelection | null;
  readonly permissionMode?: ExecutionPermissionMode | null;
  readonly resources?: readonly ResourceRef[];
}

export interface RuntimeDefaults {
  readonly model?: ModelSelection;
  readonly thinking?: ThinkingSelection;
}

export interface RuntimeConfigSummary {
  readonly runtimeConfigId: string;
  readonly name: string;
  readonly description: string;
  readonly runtimeId?: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archived: boolean;
  readonly model?: ModelSelection;
  readonly thinking?: ThinkingSelection;
  readonly authSource?: 'native_current' | 'workbench_credential';
  readonly credentialIds: readonly string[];
  readonly nativeDefaults?: RuntimeDefaults;
  readonly missing: readonly string[];
  readonly runnable: boolean;
}

export interface RuntimeConfigDraft {
  readonly name?: string;
  readonly description?: string;
  readonly runtimeId?: string | null;
  readonly model?: ModelSelection | null;
  readonly thinking?: ThinkingSelection | null;
  readonly authSource?: 'native_current' | 'workbench_credential' | null;
  readonly credentialIds?: readonly string[];
  readonly nativeDefaults?: RuntimeDefaults | null;
}

export interface ResolvedExecutionAssignment {
  readonly role: { readonly roleId: string; readonly revision: number };
  readonly runtimeConfig?: { readonly runtimeConfigId: string; readonly revision: number };
  readonly runtimeId?: string;
  readonly scopeId: string;
  readonly settings: {
    readonly model?: ModelSelection;
    readonly thinking?: ThinkingSelection;
    readonly permissionMode?: ExecutionPermissionMode;
    readonly authSource?: 'native_current' | 'workbench_credential';
    readonly credentialIds?: readonly string[];
  };
  readonly fieldSources: Readonly<Record<string, string>>;
  readonly runnable: boolean;
  readonly missing: readonly string[];
}

export type ResourceKind = 'skill' | 'mcp' | 'integration' | 'memory';

export interface ResourceRef {
  readonly resourceId: string;
  readonly revision: number;
}

export type ResourceOwnership =
  | { readonly kind: 'shared' }
  | { readonly kind: 'role'; readonly roleId: string };

export type ResourceEncoding = 'utf8' | 'base64';

export interface SkillPackageFileManifest {
  readonly path: string;
  readonly encoding: ResourceEncoding;
  readonly mediaType: string;
  readonly size: number;
  readonly sha256: string;
}

export interface SkillPackageManifest {
  readonly format: 'sidera-skill-v1';
  readonly root: 'SKILL.md';
  readonly files: readonly SkillPackageFileManifest[];
  readonly totalBytes: number;
  readonly packageHash: string;
}

export interface McpPackageSummary {
  readonly format: 'sidera-mcp-v1';
  readonly transport: 'stdio' | 'http';
  readonly enabled: boolean;
  readonly digest: string;
  readonly credentialIds: readonly string[];
}

export type MemoryConnectionStatus = 'ready' | 'incomplete' | 'data-unavailable' | 'archived';

export interface MemoryConnectionSummary {
  readonly connectionId: string;
  readonly resourceRef: ResourceRef;
  readonly name: string;
  readonly description: string;
  readonly ownership: ResourceOwnership;
  readonly archived: boolean;
  readonly engine: {
    readonly name: 'server-memory';
    readonly version: '2.1.1';
    readonly transport: 'stdio';
  };
  readonly location: {
    readonly scope: 'product-data';
    readonly relativeDirectory: string;
    readonly fileName: 'memory.jsonl';
  };
  readonly status: MemoryConnectionStatus;
  readonly missing: readonly string[];
}

export interface MemoryItemEntity {
  readonly name: string;
  readonly entityType: string;
  readonly observations: readonly string[];
}

export interface MemoryItemRelation {
  readonly from: string;
  readonly to: string;
  readonly relationType: string;
}

export interface MemoryItemsResult {
  readonly connectionId: string;
  readonly archived: boolean;
  readonly entities: readonly MemoryItemEntity[];
  readonly relations: readonly MemoryItemRelation[];
}

export interface MemoryItemAddRequest {
  readonly entityName: string;
  readonly entityType?: string;
  readonly observation: string;
}

export interface MemoryItemDeleteRequest {
  readonly entityName: string;
  readonly observation?: string;
}

export interface MemoryConnectionDraft {
  readonly name: string;
  readonly description?: string;
  readonly ownership?: ResourceOwnership;
}

export interface ResourceSummary {
  readonly resourceId: string;
  readonly kind?: ResourceKind;
  readonly name: string;
  readonly description: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archived: boolean;
  readonly ownership?: ResourceOwnership;
  readonly configuration: Readonly<Record<string, unknown>>;
  readonly package?: SkillPackageManifest | McpPackageSummary;
  readonly missing: readonly string[];
  readonly runnable: boolean;
}

export interface ResourceDraftInput {
  readonly kind?: ResourceKind;
  readonly name?: string;
  readonly description?: string;
  readonly ownership?: ResourceOwnership;
  readonly configuration?: Readonly<Record<string, unknown>>;
}

export interface ResourceSourceFile {
  readonly path: string;
  readonly encoding: ResourceEncoding;
  readonly content: string;
}

export interface SkillPackageInput {
  readonly format: 'sidera-skill-v1';
  readonly files: readonly ResourceSourceFile[];
}

export interface SkillPackageRead {
  readonly manifest: SkillPackageManifest;
  readonly files: readonly ResourceSourceFile[];
}

export type McpTransport = 'stdio' | 'http';
export type McpValue =
  | { readonly kind: 'literal'; readonly value: string }
  | { readonly kind: 'secret'; readonly credentialId: string };

export interface McpStdioDefinition {
  readonly format: 'sidera-mcp-v1';
  readonly transport: 'stdio';
  readonly enabled: boolean;
  readonly command: readonly string[];
  readonly cwd?: string;
  readonly environment?: Readonly<Record<string, McpValue>>;
}

export interface McpHttpDefinition {
  readonly format: 'sidera-mcp-v1';
  readonly transport: 'http';
  readonly enabled: boolean;
  readonly url: string;
  readonly headers?: Readonly<Record<string, McpValue>>;
}

export type McpDefinition = McpStdioDefinition | McpHttpDefinition;

export interface McpDefinitionRead {
  readonly definition: McpDefinition;
  readonly digest: string;
  readonly credentialIds: readonly string[];
}

export interface PreparationResource {
  readonly resourceId: string;
  readonly revision: number;
  readonly kind: 'skill' | 'mcp';
  readonly name: string;
  readonly nativeName: string;
  readonly sourceDigest: string;
  readonly deliveryDigest?: string;
  readonly transport?: McpTransport;
  readonly enabled?: boolean;
  readonly status: string;
  readonly observed: boolean;
  readonly verified: boolean;
  readonly observedAt?: string;
  readonly reasonCode?: string;
}

export interface PreparationResources {
  readonly preparationId: string;
  readonly runtimeId: string;
  readonly scopeId: string;
  readonly snapshotHash: string;
  readonly status: 'ready' | 'unverified' | 'unavailable';
  readonly verified: boolean;
  readonly inspectedAt?: string;
  readonly observedAt?: string;
  readonly resources: readonly PreparationResource[];
}

export type CredentialSource = 'macos_keychain' | 'linux_secret_service' | 'native_account';
export type CredentialUsage = 'model-provider' | 'mcp';
export type CredentialStatus = 'pending' | 'active' | 'revoked' | 'failed';
export interface CredentialSummary {
  readonly credentialId: string;
  readonly alias: string;
  readonly usage?: CredentialUsage;
  readonly providerId?: string;
  readonly source: CredentialSource;
  readonly status: CredentialStatus;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly replacesId?: string;
  readonly failureCode?: string;
}

export interface CapabilitySupport {
  readonly status: 'supported' | 'unsupported' | 'unconfirmed';
  readonly reasonCode: string;
  readonly constraints: Readonly<Record<string, unknown>>;
}

export interface RuntimeBrandInfo {
  readonly kind?: string;
  readonly name: string;
  readonly icon?: string | null;
  readonly light?: string | null;
  readonly dark?: string | null;
  readonly icons?: {
    readonly light?: string;
    readonly dark?: string;
  };
}

export interface DiscoveredHostSkill {
  readonly key: string;
  readonly name: string;
  readonly skillSlug: string;
  readonly description: string;
  readonly sources: readonly string[];
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly packageHash?: string;
  readonly importable: boolean;
  readonly skipReason?: string;
  readonly status: 'new' | 'already_up_to_date' | 'update_available';
  readonly existingResourceId?: string;
}

export interface ImportHostSkillsCounts {
  readonly created: number;
  readonly updated: number;
  readonly upToDate: number;
}

export interface ImportHostSkillsResult {
  readonly imported: readonly ResourceSummary[];
  readonly counts?: ImportHostSkillsCounts;
  readonly role?: RoleSummary;
}

export interface ParsedMcpServerDto {
  readonly name: string;
  readonly definition: McpDefinition;
  readonly formattedJson: string;
}

export interface McpProbedTool {
  readonly name: string;
  readonly description?: string;
}

export interface McpProbeResult {
  readonly ok: boolean;
  readonly transport: 'stdio' | 'http';
  readonly latencyMs: number;
  readonly protocolVersion?: string;
  readonly serverInfo?: { readonly name: string; readonly version?: string };
  readonly tools: readonly McpProbedTool[];
  readonly error?: { readonly code: string; readonly message: string };
}

export interface RuntimeInstallation {
  readonly runtimeId: string;
  readonly kind: string;
  readonly executablePath: string;
  readonly version: string;
  readonly brand?: RuntimeBrandInfo;
  readonly suggestedMinVersion?: string;
  readonly capabilities: Readonly<Record<string, CapabilitySupport>>;
  readonly registeredAt: string;
}

export type RuntimeDiscoverySource =
  | 'path'
  | 'known_location'
  | 'mac_app_bundle'
  | 'login_shell';

export interface RuntimeDiscoveryAdapter {
  readonly status: 'available' | 'not_implemented';
  readonly reasonCode: string;
}

export interface RuntimeDiscoveryCandidate {
  readonly kind: string;
  readonly executablePath: string;
  readonly observedPath: string;
  readonly source: RuntimeDiscoverySource;
  readonly version: string | null;
  readonly adapter: RuntimeDiscoveryAdapter;
  readonly brand?: RuntimeBrandInfo;
  readonly suggestedMinVersion?: string;
  readonly linkedRuntimeId?: string;
}

export type RuntimeNativeAuthStatus =
  | 'present'
  | 'absent'
  | 'ambiguous'
  | 'invalid'
  | 'unknown'
  | 'unsupported';

export interface RuntimeAccountUsageWindow {
  readonly id?: string;
  readonly label: string;
  readonly usedRatio: number;
  readonly usedPercent: number;
  readonly resetsAt?: string;
  readonly durationMs?: number;
  readonly scope?:
    | { readonly kind: 'account' }
    | { readonly kind: 'model'; readonly name: string }
    | { readonly kind: 'models'; readonly name: string };
}

export interface RuntimeAccountUsageSummary {
  readonly status: 'available' | 'reauth_required' | 'unavailable' | 'unsupported';
  readonly reasonCode?: string;
  readonly plan?: string;
  readonly rateLimited?: boolean;
  readonly windows: readonly RuntimeAccountUsageWindow[];
  readonly credits?: {
    readonly available: boolean;
    readonly unlimited?: boolean;
    readonly balance?: string;
  };
}

export interface RuntimeNativeModel {
  readonly providerId: string;
  readonly modelId: string;
  readonly displayName?: string;
  readonly defaultEffort?: string;
  readonly efforts?: readonly string[];
  readonly input?: readonly string[];
  readonly catalogSource?: 'live' | 'bundled' | 'unconfirmed';
  readonly isDefault?: boolean;
}

export interface RuntimeNativeStatus {
  readonly runtimeId: string;
  readonly nativeStore?: {
    readonly status: 'ready' | 'missing' | 'unreadable' | 'unknown';
    readonly reasonCode?: string;
  };
  readonly executablePath: string;
  readonly executableVersion: string;
  readonly checkedAt: string;
  readonly brand?: RuntimeBrandInfo;
  readonly models: readonly RuntimeNativeModel[];
  readonly auth?: {
    readonly providerId: string;
    readonly status: RuntimeNativeAuthStatus;
    readonly reasonCode?: string;
    readonly connectionCount?: number;
    readonly requiredEnvKey?: string;
  };
  readonly accountUsage?: RuntimeAccountUsageSummary;
  readonly login?: {
    readonly executablePath: string;
    readonly argv: readonly string[];
    readonly display: string;
    readonly hint?: string;
  };
  readonly loginAction?: {
    readonly available: boolean;
    readonly label?: string;
    readonly reasonCode?: string;
  };
}

export type RuntimeUsageDays = 7 | 30 | 90;

export interface RuntimeUsageTotals {
  readonly executions: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly interrupted: number;
  readonly running: number;
  readonly successRate: number | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens: number;
  readonly cacheHitRate: number | null;
}

export interface RuntimeUsageDailyBucket {
  readonly date: string;
  readonly executions: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly interrupted: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens: number;
}

export interface RuntimeUsageScopeBreakdown {
  readonly scopeId: string;
  readonly executions: number;
  readonly activeExecutions: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens: number;
  readonly lastUsedAt: string;
}

export interface RuntimeUsageModelBreakdown {
  readonly providerId: string;
  readonly modelId: string;
  readonly variant?: string;
  readonly executions: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens: number;
}

export interface RuntimeUsageLinkedRole {
  readonly roleId: string;
  readonly name: string;
  readonly boundToRuntime: boolean;
  readonly runtimeId?: string;
  readonly runtimeVersion?: string;
  readonly authSource?: 'native_current' | 'workbench_credential';
  readonly model?: ModelSelection;
  readonly executions: number;
  readonly activeExecutions: number;
  readonly totalTokens: number;
  readonly tokenShare: number | null;
  readonly lastUsedAt?: string;
}

export interface RuntimeNativeUsageSummary {
  readonly supported: boolean;
  readonly sessions: number;
  readonly turns: number;
  readonly totalTokens: number;
}

export interface RuntimeUsageSummaryWithRoles {
  readonly contractVersion: string;
  readonly runtimeId: string;
  readonly kind?: string;
  readonly days: number;
  readonly windowStart: string;
  readonly windowEnd: string;
  readonly lastActiveAt?: string;
  readonly activeExecutions: number;
  readonly totals: RuntimeUsageTotals;
  readonly daily: readonly RuntimeUsageDailyBucket[];
  readonly byScope: readonly RuntimeUsageScopeBreakdown[];
  readonly byModel: readonly RuntimeUsageModelBreakdown[];
  readonly linkedRoles: readonly RuntimeUsageLinkedRole[];
  readonly nativeUsage?: RuntimeNativeUsageSummary;
}

export interface RuntimeSyncWarning {
  readonly kind: string;
  readonly executablePath: string;
  readonly reasonCode: string;
  readonly message: string;
}

export interface RuntimeSyncResult {
  readonly installations: readonly RuntimeInstallation[];
  readonly preferences: Readonly<Record<string, string>>;
  readonly discoveryStatus: RuntimeDiscoveryResult['status'];
  readonly warnings: readonly RuntimeSyncWarning[];
  readonly syncedAt: string;
}

export interface RuntimeListWithPreferences {
  readonly installations: readonly RuntimeInstallation[];
  readonly preferences: Readonly<Record<string, string>>;
}

export interface RuntimePreferenceUpdateResult {
  readonly kind: string;
  readonly runtimeId: string;
}

export type RuntimeUpdateStrategy =
  | 'npm_global'
  | 'pnpm_global'
  | 'bun_global'
  | 'homebrew'
  | 'uv_tool'
  | 'native_cli'
  | 'desktop_app'
  | 'manual';

export type RuntimeUpdateStatus =
  | 'update_available'
  | 'up_to_date'
  | 'self_managed'
  | 'managed_externally'
  | 'check_failed'
  | 'unsupported';

export interface RuntimeUpdateInfo {
  readonly runtimeId: string;
  readonly kind: string;
  readonly installedVersion: string;
  readonly latestVersion: string | null;
  readonly status: RuntimeUpdateStatus;
  readonly updateAvailable: boolean;
  readonly canOneClickUpdate: boolean;
  readonly strategy: RuntimeUpdateStrategy;
  readonly strategyLabel: string;
  readonly packageName: string | null;
  readonly displayCommand: string | null;
  readonly reason: string | null;
  readonly checkedAt: string;
}

export type RuntimeUpdateJobStatus = 'queued' | 'running' | 'succeeded' | 'failed';

export interface RuntimeUpdateJobSnapshot {
  readonly jobId: string;
  readonly runtimeId: string;
  readonly kind: string;
  readonly status: RuntimeUpdateJobStatus;
  readonly strategy: RuntimeUpdateStrategy;
  readonly strategyLabel: string;
  readonly lockKey: string | null;
  readonly previousVersion: string;
  readonly targetVersion: string | null;
  readonly currentVersion: string | null;
  readonly updatedRuntimeId: string | null;
  readonly updated: boolean;
  readonly displayCommand: string | null;
  readonly outputSummary: string;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly preferenceMigrated: boolean;
  readonly migratedRuntimeConfigIds: readonly string[];
  readonly queuedAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly durationMs: number | null;
}

export interface RuntimeUpdatesListResult {
  readonly items: Readonly<Record<string, RuntimeUpdateInfo>>;
  readonly jobs?: Readonly<Record<string, RuntimeUpdateJobSnapshot>>;
  readonly checkedAt: string;
  readonly cached: boolean;
}

export interface RuntimeBatchUpdateResult {
  readonly jobs: readonly RuntimeUpdateJobSnapshot[];
}

export type RuntimeAnalyticsScope = 'all' | 'sidera' | 'local';

export interface RuntimeAnalyticsScopeCounter {
  readonly sessions: number;
  readonly requests: number;
  readonly totalTokens: number;
  readonly costUsd: number;
}

export interface RuntimeAnalyticsProviderOption {
  readonly providerId: string;
  readonly requests: number;
  readonly totalTokens: number;
  readonly costUsd: number;
}

export interface RuntimeAnalyticsTotals {
  readonly sessions: number;
  readonly requests: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly running: number;
  readonly inputTokens: number;
  readonly uncachedInputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  readonly cacheHitRate: number | null;
  readonly costUsd: number;
  readonly baseCostUsd: number;
  readonly cacheSavingsUsd: number;
  readonly pricedRequests: number;
  readonly unpricedRequests: number;
}

export interface RuntimeAnalyticsSeriesModelSlice {
  readonly modelKey: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly requests: number;
  readonly totalTokens: number;
  readonly costUsd: number;
}

export interface RuntimeAnalyticsSeriesBucket {
  readonly date: string;
  readonly sessions: number;
  readonly requests: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly byModel: readonly RuntimeAnalyticsSeriesModelSlice[];
}

export interface RuntimeAnalyticsModelRow {
  readonly modelKey: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly runtimeKinds: readonly string[];
  readonly sessions: number;
  readonly requests: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly baseCostUsd: number;
  readonly cacheSavingsUsd: number;
  readonly priced: boolean;
}

export interface RuntimeAnalyticsProviderRow {
  readonly providerId: string;
  readonly sessions: number;
  readonly requests: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number;
}

export interface RuntimeAnalyticsKindRow {
  readonly kind: string;
  readonly sessions: number;
  readonly requests: number;
  readonly totalTokens: number;
  readonly costUsd: number;
}

export interface RuntimeAnalyticsRoleRow {
  readonly roleId: string;
  readonly name: string;
  readonly boundToRuntime: boolean;
  readonly runtimeKind?: string;
  readonly runtimeId?: string;
  readonly runtimeVersion?: string;
  readonly authSource?: 'native_current' | 'workbench_credential';
  readonly model?: ModelSelection;
  readonly sessions: number;
  readonly requests: number;
  readonly activeExecutions: number;
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly tokenShare: number | null;
  readonly lastUsedAt?: string;
}

export interface RuntimeAnalyticsSummary {
  readonly kind: 'all' | string;
  readonly days: RuntimeUsageDays;
  readonly scope: RuntimeAnalyticsScope;
  readonly providerFilter: string | null;
  readonly windowStart: string;
  readonly windowEnd: string;
  readonly computedAt: string;
  readonly stale: boolean;
  readonly refreshing: boolean;
  readonly availableProviders: readonly RuntimeAnalyticsProviderOption[];
  readonly scopeTotals: {
    readonly all: RuntimeAnalyticsScopeCounter;
    readonly sidera: RuntimeAnalyticsScopeCounter;
    readonly local: RuntimeAnalyticsScopeCounter;
  };
  readonly totals: RuntimeAnalyticsTotals;
  readonly series: readonly RuntimeAnalyticsSeriesBucket[];
  readonly byModel: readonly RuntimeAnalyticsModelRow[];
  readonly byProvider: readonly RuntimeAnalyticsProviderRow[];
  readonly byRuntimeKind: readonly RuntimeAnalyticsKindRow[];
  readonly byRole: readonly RuntimeAnalyticsRoleRow[];
}

export interface RuntimeUpdateExecutionResult {
  readonly runtimeId: string;
  readonly updatedRuntimeId: string;
  readonly installation: RuntimeInstallation;
  readonly previousVersion: string;
  readonly currentVersion: string;
  readonly latestVersion: string | null;
  readonly updated: boolean;
  readonly status: RuntimeUpdateStatus;
  readonly strategy: RuntimeUpdateStrategy;
  readonly strategyLabel: string;
  readonly displayCommand: string;
  readonly durationMs: number;
  readonly outputSummary: string;
  readonly preferenceMigrated: boolean;
  readonly migratedRuntimeConfigIds: readonly string[];
}

export interface RuntimeLoginActionResult {
  readonly status: 'opened' | 'busy' | 'unavailable' | 'not_needed' | 'unsupported';
  readonly runtimeId: string;
  readonly providerId?: string;
  readonly reasonCode?: string;
  readonly display?: string;
  readonly hint?: string;
}

export interface RuntimeDiscoveryResult {
  readonly observedAt: string;
  readonly status: 'complete' | 'partial' | 'error';
  readonly reasonCode?: string;
  readonly candidates: readonly RuntimeDiscoveryCandidate[];
}

export interface RuntimeProviderSummary {
  readonly providerId: string;
  readonly canonicalProviderId?: string;
  readonly name: string;
  readonly activation: string;
}
export interface RuntimeModelSummary {
  readonly providerId: string;
  readonly modelId: string;
  readonly name: string;
  readonly variants: readonly string[];
  readonly enabled: boolean;
  readonly nativeStatus: string;
  readonly input?: readonly ('text' | 'image')[];
}
export interface RuntimeModelSelection {
  readonly requestedModel: ModelSelection;
  readonly status: 'matched' | 'mismatch' | 'unverified';
  readonly reasonCode?: string;
}
export interface RuntimeModelInspection {
  readonly contractVersion: string;
  readonly runtimeId: string;
  readonly checkedAt: string;
  readonly status: 'observed' | 'unconfirmed' | 'unsupported';
  readonly providers: readonly RuntimeProviderSummary[];
  readonly models: readonly RuntimeModelSummary[];
  readonly selection?: RuntimeModelSelection;
}
export interface ModelInspectionRequest {
  readonly workspaceDirectory: string;
  readonly scopeId: string;
  readonly providerId?: string;
  readonly credentialId?: string;
  readonly modelId?: string;
  readonly variant?: string;
}

export interface AgentBuilderDraftPayload {
  readonly name?: string;
  readonly description?: string;
  readonly instructions?: string;
  readonly skillIds?: readonly string[];
}

export interface AgentBuilderTurnStartRequest {
  readonly sessionId: string;
  readonly operationId: string;
  readonly runtimeId: string;
  readonly model: ModelSelection;
  readonly thinking?: ThinkingSelection;
  readonly authSource: 'native_current' | 'workbench_credential';
  readonly credentialId?: string;
  readonly userRequest: string;
  readonly currentDraft?: AgentBuilderDraftPayload;
  readonly targetRuntime?: {
    readonly kind: string;
    readonly displayName: string;
    readonly modelId?: string;
    readonly supportsSkills: boolean;
  };
  readonly nativeSessionRef?: {
    readonly runtimeId: string;
    readonly sessionId: string;
  };
}

export interface AgentBuilderTurnStartReceipt {
  readonly executionId: string;
  readonly sessionId: string;
  readonly state: ExecutionSnapshot['state'];
}

export interface AgentBuilderTurnSnapshot {
  readonly executionId: string;
  readonly sessionId: string;
  readonly state: ExecutionSnapshot['state'];
  readonly replyText: string;
  readonly draftStreaming?: boolean;
  readonly draft: AgentBuilderDraftPayload | null;
  readonly draftParseFailed: boolean;
  readonly nativeSessionRef?: {
    readonly runtimeId: string;
    readonly sessionId: string;
  };
  readonly errorMessage?: string;
}

export interface ChatWorkspaceGitDirtySummary {
  readonly modified: number;
  readonly added: number;
  readonly deleted: number;
  readonly renamed: number;
  readonly untracked: number;
  readonly conflicted: number;
  readonly total: number;
}

export type ChatWorkspaceGitFileStatus =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'untracked'
  | 'conflicted';

export interface ChatWorkspaceChangedFile {
  readonly path: string;
  readonly status: ChatWorkspaceGitFileStatus;
  readonly staged: boolean;
  readonly unstaged: boolean;
  readonly originalPath?: string;
  readonly referenceable: boolean;
}

export type ChatWorkspaceGitStatusReasonCode =
  | 'git_status_timeout'
  | 'git_status_overflow'
  | 'git_status_failed';

export interface ChatWorkspaceGitInfo {
  readonly branch: string | null;
  readonly detached: boolean;
  readonly headShortSha: string | null;
  readonly ahead: number;
  readonly behind: number;
  readonly worktreeRoot: string;
  readonly repoRoot: string;
  readonly isWorktree: boolean;
  readonly statusAvailable: boolean;
  readonly statusReasonCode?: ChatWorkspaceGitStatusReasonCode;
  readonly dirtySummary: ChatWorkspaceGitDirtySummary;
  readonly changedFiles: readonly ChatWorkspaceChangedFile[];
  readonly changedFilesTruncated: boolean;
}

export interface ChatWorkspaceSummary {
  readonly chatId: string;
  readonly status: 'ready' | 'no_directory' | 'unauthorized' | 'unavailable';
  readonly reasonCode?:
    | 'project_not_authorized'
    | 'directory_missing'
    | 'not_a_directory'
    | 'filesystem_root_refused';
  readonly workspaceDirectory: string | null;
  readonly directoryName: string | null;
  readonly projectContextAuthorized: boolean;
  readonly isGitRepo: boolean;
  readonly git: ChatWorkspaceGitInfo | null;
}

export interface ChatWorkspaceTreeEntry {
  readonly name: string;
  readonly path: string;
  readonly kind: 'directory' | 'file' | 'symlink' | 'other';
  readonly sizeBytes: number | null;
  readonly expandable: boolean;
  readonly ignoredOrHeavy: boolean;
  readonly referenceable: boolean;
}

export interface ChatWorkspaceTreeResult {
  readonly chatId: string;
  readonly status: 'ready' | 'no_directory';
  readonly relativePath: string;
  readonly entries: readonly ChatWorkspaceTreeEntry[];
  readonly totalEntries: number;
  readonly truncated: boolean;
}

export interface ChatWorkspaceFileDiff {
  readonly path: string;
  readonly status: 'ready' | 'empty' | 'binary' | 'too_large' | 'unavailable';
  readonly untracked: boolean;
  readonly truncated: boolean;
  readonly patch?: string;
  readonly reasonCode?: string;
}

export interface LocalAppDescriptor {
  readonly id: string;
  readonly name: string;
  readonly kind: 'system' | 'editor' | 'terminal';
  readonly available: boolean;
  readonly supportsLine: boolean;
  readonly bundlePath?: string;
  readonly cliPath?: string;
}

export interface LocalAppsResult {
  readonly apps: readonly LocalAppDescriptor[];
}

export interface OpenLocalWorkspaceTargetRequest {
  readonly relativePath?: string;
  readonly line?: number;
  readonly appId?: string;
}

export interface OpenLocalWorkspaceTargetReceipt {
  readonly opened: true;
  readonly appId: string;
  readonly targetPath: string;
  readonly command: string;
  readonly args: readonly string[];
}

export interface ChatWorkspaceTextPreview {
  readonly kind: 'text';
  readonly path: string;
  readonly sizeBytes: number;
  readonly truncated: boolean;
  readonly content: string;
}

export interface ChatTurnChangesSummaryFile {
  readonly file: string;
  readonly status: ChatTurnSnapshotFileStatus;
  readonly additions: number;
  readonly deletions: number;
}

export interface ChatTurnChangesSummary {
  readonly source: 'authoritative' | 'observed_tools';
  readonly fileCount: number;
  readonly additions: number;
  readonly deletions: number;
  readonly more: boolean;
  readonly truncated: boolean;
  readonly files: readonly ChatTurnChangesSummaryFile[];
}
