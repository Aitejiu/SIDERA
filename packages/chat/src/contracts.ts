import type { CatalogService } from '@sidera/catalog';
import type {
  ExecutionPermissionMode,
  ExecutionState,
  ExecutionTurnSnapshot,
  ModelSelection,
  NativeSessionRef,
  RuntimeCompactionReceipt,
  RuntimeExecutionGateway,
  ThinkingSelection,
  Uuid
} from '@sidera/runtime';

export type ChatStatus = 'active' | 'archived';
export type ChatTitleSource = 'default' | 'auto_initial' | 'auto_summary' | 'explicit';
export type ChatTopicGroupScope = 'topic' | 'subtopic';
export type ChatInputKind = 'message' | 'directory_command';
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

export interface ChatSettingsOverrides {
  readonly model?: ModelSelection;
  readonly thinking?: ThinkingSelection;
  readonly permissionMode?: ExecutionPermissionMode;
}

export interface ChatSettingsUpdate {
  readonly expectedRevision: number;
  /** Omit to preserve, null to follow the role again. */
  readonly model?: ModelSelection | null;
  /** Omit to preserve, null to follow the role again. */
  readonly thinking?: ThinkingSelection | null;
  /** Omit to preserve, null to follow the role again. */
  readonly permissionMode?: ExecutionPermissionMode | null;
}

export interface ChatCompactRequest {
  readonly operationId: Uuid;
}

export interface ChatCompactReceipt {
  readonly operationId: Uuid;
  readonly chatId: Uuid;
  readonly status: 'completed' | 'unconfirmed';
  readonly reasonCode?: string;
  readonly nativeSessionRef: NativeSessionRef;
  readonly contextUsage?: RuntimeCompactionReceipt['contextUsage'];
}

/** Chat-owned switch to another responsible role before any native dispatch. */
export interface ChatRoleSwitchRequest {
  /** Caller-stable idempotency id; an exact replay returns the original receipt. */
  readonly operationId: Uuid;
  readonly expectedRevision: number;
  readonly roleId: Uuid;
}

export type ChatRoleSwitchStatus = 'accepted' | 'duplicate';

export interface ChatRoleSwitchReceipt {
  readonly operationId: Uuid;
  readonly chatId: Uuid;
  readonly status: ChatRoleSwitchStatus;
  readonly fromRoleId: Uuid;
  readonly toRoleId: Uuid;
  /** The target role revision observed at the switch; not pinned on the chat. */
  readonly targetRoleRevision: number;
  readonly runtimeId: Uuid;
  /** The chat revision after the switch committed. */
  readonly revision: number;
}

/** Chat-owned explicit boundary after G1 proved the owned session resume missing. */
export interface ChatContextRestartRequest {
  /** Caller-stable idempotency id; an exact replay returns the original receipt. */
  readonly operationId: Uuid;
  readonly expectedRevision: number;
  readonly expectedNativeSessionRef: NativeSessionRef;
  readonly expectedDirectory: string;
  /** The latest ordinary message whose start was rejected by exact resume missing. */
  readonly unavailableInputId: Uuid;
}

export type ChatContextRestartStatus = 'accepted' | 'duplicate';

export interface ChatContextRestartReceipt {
  readonly operationId: Uuid;
  readonly chatId: Uuid;
  readonly status: ChatContextRestartStatus;
  /** The chat revision after the boundary committed. */
  readonly revision: number;
  readonly fromNativeSessionRef: NativeSessionRef;
  readonly unavailableInputId: Uuid;
  readonly unavailableExecutionId: Uuid;
  readonly boundarySequence: number;
  readonly roleId: Uuid;
  readonly runtimeId: Uuid;
  readonly directory: string;
  readonly reasonCode: 'session_resume_not_found';
  readonly queuePaused: true;
  readonly next: 'explicit_input_and_resume';
}

export type ChatTurnSnapshot = ExecutionTurnSnapshot;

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

export interface ChatUpdateTodosRequest {
  readonly items: readonly ChatTodoItem[];
}

export interface ChatUpdateTodosReceipt {
  readonly chatId: Uuid;
  readonly todoSummary?: ChatTodoSummary;
  readonly record: ChatRecord;
}

export interface ChatAgentNoteRequest {
  readonly text: string;
  readonly status?: string;
}

export type ChatUiCommandAction = 'open_file' | 'open_diff' | 'focus_chat';

export type ChatUiCommandDiffSource = 'working-tree' | 'turn';

export interface ChatUiCommandRequest {
  readonly action: ChatUiCommandAction;
  readonly path?: string;
  readonly lineStart?: number;
  readonly lineEnd?: number;
  readonly source?: ChatUiCommandDiffSource;
  readonly layout?: 'unified' | 'split';
  readonly executionId?: string;
}

export interface ChatCallerEnvironmentContext {
  readonly chatId: Uuid;
  readonly roleId: Uuid;
  readonly parentChatId?: Uuid;
  readonly workspaceDirectory: string;
  readonly runtimeId: Uuid;
  readonly nativeSessionRef?: NativeSessionRef;
  readonly permissionMode?: ExecutionPermissionMode;
  readonly operationId: Uuid;
  readonly inputId: Uuid;
}

export interface ChatCallerEnvironmentInjection {
  readonly sessionEnvironment?: Readonly<Record<string, string>>;
  readonly prependPath?: readonly string[];
  readonly appendInstructions?: string;
}

export interface ChatCallerEnvironmentProvider {
  resolveTurnEnvironment(
    context: ChatCallerEnvironmentContext
  ):
    | ChatCallerEnvironmentInjection
    | undefined
    | Promise<ChatCallerEnvironmentInjection | undefined>;
  bindNativeSession?(input: {
    readonly chatId: Uuid;
    readonly nativeSessionRef: NativeSessionRef;
  }): void;
  revokeChat?(chatId: Uuid): void;
}

export interface ChatTitleSummaryTurn {
  readonly turnNumber: number;
  readonly userText: string;
  readonly assistantText: string;
}

export interface ChatTitleSummarizeContext {
  readonly chatId: Uuid;
  readonly roleId: Uuid;
  readonly currentTitle: string;
  readonly titleSource: ChatTitleSource;
  readonly directory?: string;
  readonly projectName?: string;
  readonly topic?: string;
  readonly subtopic?: string;
  readonly turns: readonly ChatTitleSummaryTurn[];
  readonly manual?: boolean;
  readonly signal: AbortSignal;
}

export interface ChatTitleSummarizer {
  summarize(context: ChatTitleSummarizeContext): Promise<string | null | undefined>;
  close?(): Promise<void> | void;
}

export interface ChatSummary {
  readonly chatId: Uuid;
  readonly roleId: Uuid;
  readonly title: string;
  /** Optional custom primary topic label (defaults in UI to project/repo name). */
  readonly topic?: string;
  /** Optional custom subtopic label (defaults in UI to Git branch; never renames physical Git branch). */
  readonly subtopic?: string;
  /** Provenance of `title`; `'explicit'` locks out automatic background summarization. */
  readonly titleSource: ChatTitleSource;
  readonly directory?: string;
  /** Parent chat for a delegated Worktree subtask; omitted for top-level chats. */
  readonly parentChatId?: Uuid;
  /** ISO timestamp when the chat was pinned; omitted when it is not pinned. */
  readonly pinnedAt?: string;
  readonly status: ChatStatus;
  readonly queuePaused: boolean;
  readonly settings: ChatSettingsOverrides;
  readonly revision: number;
  readonly currentInputId?: Uuid;
  readonly currentExecutionId?: Uuid;
  readonly currentExecutionState?: ExecutionState;
  readonly nativeSessionRef?: NativeSessionRef;
  readonly todoSummary?: ChatTodoSummary;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ChatSetDirectoryRequest {
  readonly operationId: Uuid;
  readonly directory: string;
}

export interface ChatSetDirectoryReceipt {
  readonly operationId: Uuid;
  readonly chatId: Uuid;
  readonly status: 'accepted' | 'duplicate';
  readonly changed: boolean;
  readonly handoffArmed: boolean;
  readonly chat: ChatSummary;
  readonly record?: ChatRecord;
}

export interface ChatCreateRequest {
  readonly roleId: Uuid;
  readonly directory?: string;
  readonly title?: string;
  /** Optional provenance override (e.g. `'auto_initial'` for client-derived draft placeholders). */
  readonly titleSource?: ChatTitleSource;
  /** Optional primary topic label. */
  readonly topic?: string;
  /** Optional subtopic label (UI/organization label only; never renames physical Git branch). */
  readonly subtopic?: string;
  readonly permissionMode?: ExecutionPermissionMode;
  /** Optional parent chat; the parent must already exist in the same store. */
  readonly parentChatId?: Uuid;
}

export interface ChatRenameRequest {
  /** Omit for a conflict-free rename of a running chat; pass for CAS. */
  readonly expectedRevision?: number;
  readonly title: string;
}

export interface ChatUpdateMetadataRequest {
  /** Omit for a conflict-free metadata update of a running chat; pass for CAS. */
  readonly expectedRevision?: number;
  /** Omit to preserve; non-empty string renames the chat and locks `titleSource = 'explicit'`. */
  readonly title?: string;
  /** Omit to preserve; null or empty string clears the custom primary topic back to default. */
  readonly topic?: string | null;
  /** Omit to preserve; null or empty string clears the custom subtopic back to default Git branch. */
  readonly subtopic?: string | null;
}

export interface ChatGroupTopicRenameRequest {
  readonly scope: ChatTopicGroupScope;
  /** Explicit chat ids to update (preferred when caller already resolved the exact group membership). */
  readonly chatIds?: readonly Uuid[];
  /** Optional directory prefix / canonical directory filter when `chatIds` is omitted (`null` targets no-directory chats). */
  readonly directory?: string | null;
  /** Optional exact set of worktree directories belonging to the same repository. */
  readonly directories?: readonly string[];
  /** Optional filter matching the current custom topic/subtopic (`null` matches chats with no custom label). */
  readonly fromValue?: string | null;
  /** Target label; `null` or empty string clears the custom topic/subtopic back to default. */
  readonly toValue: string | null;
  /** Include archived chats when updating; defaults to false (active chats only). */
  readonly includeArchived?: boolean;
}

export interface ChatGroupTopicRenameReceipt {
  readonly scope: ChatTopicGroupScope;
  readonly toValue: string | null;
  readonly updatedChatIds: readonly Uuid[];
  readonly chats: readonly ChatSummary[];
}

export interface ChatSummarizeTitleReceipt {
  readonly chatId: Uuid;
  readonly title: string;
  readonly previousTitle: string;
  readonly changed: boolean;
  readonly titleSource: ChatTitleSource;
  readonly chat: ChatSummary;
}

export interface ChatPinRequest {
  readonly pinned: boolean;
}

export interface ChatUnarchiveRequest {
  readonly expectedRevision?: number;
}

export interface ChatDeleteRequest {
  readonly expectedRevision?: number;
}

export interface ChatDeleteReceipt {
  readonly deleted: true;
  readonly chatId: Uuid;
}

export interface ChatArchiveRequest {
  readonly expectedRevision: number;
}

export interface ChatProjectRefRequest {
  /** Relative to the chat's authorized project root; never an absolute host path. */
  readonly relativePath: string;
  /** 1-based inclusive; provide both or neither. */
  readonly lineStart?: number;
  readonly lineEnd?: number;
}

export interface ChatProjectRefView {
  readonly relativePath: string;
  readonly lineStart?: number;
  readonly lineEnd?: number;
  readonly bytes: number;
  readonly sha256: string;
}

export interface ChatAttachmentView {
  readonly attachmentId: Uuid;
  readonly chatId: Uuid;
  readonly clientUploadId: Uuid;
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type ChatImageCapability = 'supported' | 'unsupported' | 'unknown';

export interface ChatImageCapabilityRequest {
  readonly runtimeId: Uuid;
  readonly providerId: string;
  readonly modelId: string;
}

export interface ChatAttachmentUpload {
  readonly clientUploadId: Uuid;
  readonly filename: string;
  readonly contentType: string;
  readonly body: AsyncIterable<Uint8Array>;
}

export interface ChatInputRequest {
  /** Caller-stable idempotency id; a retry with the same id returns the original receipt. */
  readonly inputId: Uuid;
  readonly kind: ChatInputKind;
  readonly text: string;
  readonly projectRefs?: readonly ChatProjectRefRequest[];
  readonly attachmentIds?: readonly Uuid[];
}

export interface ChatInputResponsibleRole {
  readonly roleId: Uuid;
  readonly roleRevision: number;
  readonly runtimeId: Uuid;
}

export interface ChatInputView {
  readonly inputId: Uuid;
  readonly chatId: Uuid;
  readonly kind: ChatInputKind;
  readonly text: string;
  readonly status: ChatInputStatus;
  readonly queueOrder: number;
  readonly revision: number;
  readonly operationId?: Uuid;
  readonly executionId?: Uuid;
  readonly attemptOfInputId?: Uuid;
  readonly reasonCode?: string;
  readonly projectRefs?: readonly ChatProjectRefView[];
  readonly attachments?: readonly ChatAttachmentView[];
  /** Durable effective-next selection; this never changes queueOrder. */
  readonly priority?: true;
  /** Selected role/runtime attribution when all three fields were recorded. */
  readonly responsibleRole?: ChatInputResponsibleRole;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ChatInputReceipt {
  readonly inputId: Uuid;
  readonly chatId: Uuid;
  readonly status: 'accepted' | 'duplicate' | 'rejected';
  readonly reasonCode?: string;
  readonly input?: ChatInputView;
}

export interface ChatInputListOptions {
  readonly afterOrder?: number;
  readonly limit?: number;
}

export interface ChatEditInputRequest {
  readonly expectedRevision: number;
  readonly text: string;
  /** Omit to preserve existing refs; [] explicitly removes them. */
  readonly projectRefs?: readonly ChatProjectRefRequest[];
  /** Omit to preserve existing attachments; [] explicitly removes them. */
  readonly attachmentIds?: readonly Uuid[];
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

export interface ChatWithdrawInputRequest {
  readonly expectedRevision: number;
}

export interface ChatRetryInputRequest {
  readonly inputId: Uuid;
}

export interface ChatStopRequest {
  readonly operationId: Uuid;
}

export type ChatStopStatus = 'accepted' | 'stopped' | 'failed' | 'unknown';

export interface ChatStopReceipt {
  readonly operationId: Uuid;
  readonly chatId: Uuid;
  readonly status: ChatStopStatus;
  readonly reasonCode?: string;
}

export type ChatPriorityState =
  | 'selected'
  | 'waiting_directory'
  | 'consumed'
  | 'cancelled';

export interface ChatInterruptAndSendRequest {
  readonly operationId: Uuid;
  /** The active input the caller observed; never rebound to a later turn. */
  readonly expectedCurrentInputId: Uuid;
}

export interface ChatInterruptAndSendReceipt {
  readonly operationId: Uuid;
  readonly chatId: Uuid;
  readonly inputId: Uuid;
  readonly stop: ChatStopReceipt;
  readonly input: ChatInputView;
  readonly priority: ChatPriorityState;
}

export interface ChatApprovalReplyRequest {
  readonly operationId: Uuid;
  readonly executionId: Uuid;
  readonly expectedCurrentInputId: Uuid;
  readonly decision: 'once' | 'reject';
}

export interface ChatApprovalReplyReceipt {
  readonly operationId: Uuid;
  readonly chatId: Uuid;
  readonly inputId: Uuid;
  readonly executionId: Uuid;
  readonly requestId: string;
  readonly decision: 'once' | 'reject';
  readonly status: 'accepted' | 'unknown';
  readonly reasonCode?: string;
}

export interface ChatResumeReceipt {
  readonly chatId: Uuid;
  readonly queuePaused: false;
  readonly revision: number;
}

export interface ChatRecord {
  readonly chatId: Uuid;
  readonly sequence: number;
  readonly kind: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly executionId?: Uuid;
  readonly runtimeSequence?: number;
  readonly createdAt: string;
}

export interface ChatRecordsPage {
  readonly records: readonly ChatRecord[];
  readonly nextSequence: number;
  readonly hasMore: boolean;
}

export type ChatLocalCommandName = 'help' | 'status';

export interface ChatLocalCommandRequest {
  /** Caller-stable idempotency id; a replay of the raw text returns the original record. */
  readonly commandId: Uuid;
  readonly text: string;
}

export interface ChatLocalCommandHelpCommand {
  readonly name: '/help' | '/status' | '/cd';
  readonly usage: string;
}

export interface ChatLocalCommandHelpResult {
  readonly command: 'help';
  readonly commands: readonly ChatLocalCommandHelpCommand[];
}

export interface ChatLocalCommandStatusCurrent {
  readonly kind: ChatInputKind;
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
  readonly commandId: Uuid;
  readonly command: ChatLocalCommandName;
  readonly result: ChatLocalCommandResult;
}

export interface ChatLocalCommandReceipt {
  readonly commandId: Uuid;
  readonly chatId: Uuid;
  readonly command: ChatLocalCommandName;
  readonly status: 'accepted' | 'duplicate';
  readonly record: ChatRecord;
}

export interface ChatShellCommandRequest {
  readonly commandId: Uuid;
  readonly command: string;
  readonly timeoutMs?: number;
}

export interface ChatShellCommandRecordData {
  readonly schema: 'sidera.chat-shell-command.v1';
  readonly commandId: Uuid;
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
  readonly commandId: Uuid;
  readonly chatId: Uuid;
  readonly status: 'accepted' | 'duplicate';
  readonly record: ChatRecord;
}

export interface ChatSearchHit {
  readonly chatId: Uuid;
  readonly snippet: string;
}

export interface ChatSearchOptions {
  readonly query: string;
  readonly limit?: number;
}

export interface ChatService {
  create(request: ChatCreateRequest): Promise<ChatSummary>;
  read(chatId: Uuid): Promise<ChatSummary>;
  list(options?: { readonly includeArchived?: boolean }): Promise<readonly ChatSummary[]>;
  rename(chatId: Uuid, request: ChatRenameRequest): Promise<ChatSummary>;
  updateMetadata(chatId: Uuid, request: ChatUpdateMetadataRequest): Promise<ChatSummary>;
  renameTopicGroup(request: ChatGroupTopicRenameRequest): Promise<ChatGroupTopicRenameReceipt>;
  summarizeTitle(chatId: Uuid): Promise<ChatSummarizeTitleReceipt>;
  setTitleSummarizer?(
    summarizer: ChatTitleSummarizer | undefined,
    options?: {
      readonly onChatSummaryChanged?: (chat: ChatSummary, reason: string) => void;
    }
  ): void;
  archive(chatId: Uuid, request: ChatArchiveRequest): Promise<ChatSummary>;
  setPinned(chatId: Uuid, request: ChatPinRequest): Promise<ChatSummary>;
  unarchive(chatId: Uuid, request: ChatUnarchiveRequest): Promise<ChatSummary>;
  deleteArchived(chatId: Uuid, request: ChatDeleteRequest): Promise<ChatDeleteReceipt>;
  switchRole(chatId: Uuid, request: ChatRoleSwitchRequest): Promise<ChatRoleSwitchReceipt>;
  setDirectory(
    chatId: Uuid,
    request: ChatSetDirectoryRequest
  ): Promise<ChatSetDirectoryReceipt>;
  restartContext(
    chatId: Uuid,
    request: ChatContextRestartRequest
  ): Promise<ChatContextRestartReceipt>;

  submit(chatId: Uuid, input: ChatInputRequest): Promise<ChatInputReceipt>;
  runLocalCommand(
    chatId: Uuid,
    request: ChatLocalCommandRequest
  ): Promise<ChatLocalCommandReceipt>;
  runShellCommand(
    chatId: Uuid,
    request: ChatShellCommandRequest
  ): Promise<ChatShellCommandReceipt>;
  search(options: ChatSearchOptions): Promise<readonly ChatSearchHit[]>;
  inputs(chatId: Uuid, options?: ChatInputListOptions): Promise<readonly ChatInputView[]>;
  readInput(chatId: Uuid, inputId: Uuid): Promise<ChatInputView>;
  projectContext(chatId: Uuid): Promise<ChatProjectContext>;
  directorySuggestions(chatId: Uuid): Promise<ChatDirectorySuggestions>;
  stageAttachment(chatId: Uuid, upload: ChatAttachmentUpload): Promise<ChatAttachmentView>;
  readAttachment(chatId: Uuid, clientUploadId: Uuid): Promise<ChatAttachmentView>;
  editPending(chatId: Uuid, inputId: Uuid, request: ChatEditInputRequest): Promise<ChatInputView>;
  withdraw(chatId: Uuid, inputId: Uuid, request: ChatWithdrawInputRequest): Promise<ChatInputView>;
  retry(chatId: Uuid, inputId: Uuid, request: ChatRetryInputRequest): Promise<ChatInputReceipt>;

  stop(chatId: Uuid, request: ChatStopRequest): Promise<ChatStopReceipt>;
  interruptAndSend(
    chatId: Uuid,
    inputId: Uuid,
    request: ChatInterruptAndSendRequest
  ): Promise<ChatInterruptAndSendReceipt>;
  replyApproval(
    chatId: Uuid,
    requestId: string,
    request: ChatApprovalReplyRequest
  ): Promise<ChatApprovalReplyReceipt>;
  resumeQueue(chatId: Uuid): Promise<ChatResumeReceipt>;
  updateSettings(chatId: Uuid, request: ChatSettingsUpdate): Promise<ChatSummary>;
  compact(chatId: Uuid, request: ChatCompactRequest): Promise<ChatCompactReceipt>;

  records(chatId: Uuid, afterSequence?: number, limit?: number): Promise<ChatRecordsPage>;
  reconcile(chatId: Uuid): Promise<ChatSummary>;
  turnSnapshot(chatId: Uuid, executionId: Uuid): Promise<ChatTurnSnapshot>;
  updateTodos(chatId: Uuid, request: ChatUpdateTodosRequest): Promise<ChatUpdateTodosReceipt>;
  appendAgentNote(chatId: Uuid, request: ChatAgentNoteRequest): Promise<ChatRecord>;
  appendUiCommand(chatId: Uuid, request: ChatUiCommandRequest): Promise<ChatRecord>;

  /** Called by the HTTP layer; listener receives persisted records after the call. */
  subscribeRecords(
    chatId: Uuid,
    listener: (record: ChatRecord) => void,
    onClose?: () => void
  ): () => void;

  close(): Promise<void>;
}

export type ChatModuleErrorCode =
  | 'chat_unavailable'
  | 'chat_not_found'
  | 'invalid_request'
  | 'input_not_found'
  | 'input_conflict'
  | 'input_not_editable'
  | 'revision_conflict'
  | 'chat_busy'
  | 'chat_archived'
  | 'chat_not_archived'
  | 'chat_not_runnable'
  | 'operation_conflict'
  | 'feature_unavailable'
  | 'chat_closed'
  | 'role_not_found'
  | 'role_not_runnable'
  | 'queue_paused'
  | 'same_role'
  | 'runtime_incompatible';

export class ChatModuleError extends Error {
  readonly code: ChatModuleErrorCode;
  readonly reasonCode?: string;

  constructor(code: ChatModuleErrorCode, message: string, reasonCode?: string) {
    super(message);
    this.name = 'ChatModuleError';
    this.code = code;
    this.reasonCode = reasonCode;
  }
}

export interface ModuleMigration {
  readonly id: string;
  readonly statements: readonly string[];
}

export interface ChatStatement {
  run(...params: unknown[]): { changes: number };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface ChatDatabase {
  prepare(sql: string): ChatStatement;
  exec(sql: string): void;
  transaction<T>(fn: () => T): () => T;
}

export type ChatCatalogPort = Pick<CatalogService, 'getRole' | 'resolveExecution'>;
export type ChatRuntimePort = Pick<
  RuntimeExecutionGateway,
  | 'start'
  | 'getOperation'
  | 'observe'
  | 'events'
  | 'interrupt'
  | 'replyApproval'
  | 'reconcile'
  | 'reconcileExisting'
  | 'moveSessionForAttempt'
  | 'verifySessionMove'
  | 'executionTurnSnapshot'
  | 'compactSession'
>;

export interface ChatModuleOptions {
  readonly service?: ChatService;
  readonly database?: ChatDatabase;
  readonly catalog?: ChatCatalogPort;
  readonly runtime?: ChatRuntimePort;
  readonly defaultWorkspaceDirectory?: string;
  readonly projectRoots?: readonly string[];
  /** Headless host callback for roots authorized after startup (e.g. native picker). */
  readonly additionalProjectRoots?: () => readonly string[];
  readonly showProjectRootsInComposer?: boolean;
  readonly attachmentsDirectory?: string;
  readonly imageCapability?: (
    request: ChatImageCapabilityRequest
  ) => Promise<ChatImageCapability>;
  readonly pollIntervalMs?: number;
  readonly now?: () => string;
  readonly idFactory?: () => string;
  readonly callerEnvironmentProvider?: ChatCallerEnvironmentProvider;
  readonly titleSummarizer?: ChatTitleSummarizer;
  readonly onChatSummaryChanged?: (chat: ChatSummary, reason: string) => void;
}
