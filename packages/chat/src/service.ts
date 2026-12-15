import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { isExecutionPermissionMode } from '@sidera/runtime';

import type {
  ChatCatalogPort,
  ChatAgentNoteRequest,
  ChatApprovalReplyReceipt,
  ChatApprovalReplyRequest,
  ChatAttachmentUpload,
  ChatAttachmentView,
  ChatCallerEnvironmentProvider,
  ChatCompactReceipt,
  ChatCompactRequest,
  ChatContextRestartReceipt,
  ChatContextRestartRequest,
  ChatCreateRequest,
  ChatDeleteReceipt,
  ChatDeleteRequest,
  ChatEditInputRequest,
  ChatGroupTopicRenameReceipt,
  ChatGroupTopicRenameRequest,
  ChatInputReceipt,
  ChatImageCapability,
  ChatImageCapabilityRequest,
  ChatInputRequest,
  ChatDirectorySuggestions,
  ChatInputView,
  ChatInterruptAndSendReceipt,
  ChatInterruptAndSendRequest,
  ChatLocalCommandReceipt,
  ChatLocalCommandRecordData,
  ChatLocalCommandRequest,
  ChatLocalCommandStatusResult,
  ChatPinRequest,
  ChatProjectContext,
  ChatPriorityState,
  ChatModuleErrorCode,
  ChatRecord,
  ChatRecordsPage,
  ChatRenameRequest,
  ChatRoleSwitchReceipt,
  ChatRoleSwitchRequest,
  ChatRuntimePort,
  ChatSetDirectoryReceipt,
  ChatSetDirectoryRequest,
  ChatSearchHit,
  ChatSearchOptions,
  ChatService,
  ChatSettingsOverrides,
  ChatSettingsUpdate,
  ChatShellCommandReceipt,
  ChatShellCommandRecordData,
  ChatShellCommandRequest,
  ChatStopReceipt,
  ChatStopRequest,
  ChatSummarizeTitleReceipt,
  ChatTitleSource,
  ChatTitleSummarizer,
  ChatTitleSummaryTurn,
  ChatTurnSnapshot,
  ChatSummary,
  ChatUiCommandRequest,
  ChatUnarchiveRequest,
  ChatUpdateMetadataRequest,
  ChatUpdateTodosReceipt,
  ChatUpdateTodosRequest
} from './contracts.js';
import { ChatModuleError } from './contracts.js';
import {
  assertInputBudgets,
  attachmentContentType,
  attachmentFilename,
  attachmentPath,
  composeInputPrompt,
  isImageAttachment,
  isTextAttachment,
  MAX_INPUT_IMAGE_BYTES,
  normalizeAttachmentIds,
  publishAttachment,
  readAttachmentImage,
  readAttachmentText,
  receiveAttachment,
  removeAttachmentDirectory,
  removeAttachmentFile,
  removeTempFile
} from './attachments.js';
import {
  assertPromptBudget,
  authorizedProjectDirectory,
  canonicalProjectRoot,
  composePrompt,
  normalizeProjectRefs,
  resolveProjectRefs,
  selectionOf
} from './projectRefs.js';
import {
  parseDirectoryCommand,
  resolveDirectoryCommandPath
} from './directoryCommand.js';
import {
  localCommandHelpResult,
  parseLocalCommand,
  parseLocalCommandReceipt
} from './localCommand.js';
import {
  ChatStore,
  type ChatAttachmentRow,
  type ChatControlRow,
  type ChatDirectoryCommandRow,
  type ChatInputAttachmentRow,
  type ChatInputRow,
  type ChatPendingHandoff,
  type ChatRow,
  type RoleSwitchReceiptBinding,
  parsePriorityControlReceipt,
  parseRoleSwitchReceipt,
  parseSetDirectoryReceipt,
  toChatSummary,
  toInputView
} from './store.js';
import {
  capHandoffHistoryForRuntime,
  computeHandoffByteBudget,
  extractCompletedChatTurns,
  formatConversationHandoffPrompt,
  selectHandoffTurns,
  type ExtractedChatTurn
} from './handoff-budget.js';
import {
  deriveAutoChatTitle,
  deriveMultiTurnFallbackTitle,
  isDefaultChatTitle,
  sanitizeSummarizedTitle
} from './titleDerivation.js';
import {
  buildTodoSummary,
  createTodoToolTracker,
  extractMarkdownTodoSummary,
  publicTodoSummary,
  type TodoToolTracker
} from './todoSummary.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TERMINAL: ReadonlySet<string> = new Set(['succeeded', 'failed', 'interrupted']);
const EXECUTION_STATES: ReadonlySet<string> = new Set([
  'preparing',
  'running',
  'waiting',
  'succeeded',
  'failed',
  'interrupted',
  'unknown'
]);


type StartFailureFact =
  | { readonly kind: 'busy'; readonly attempt: number; readonly reasonCode?: string }
  | { readonly kind: 'rejected'; readonly reasonCode: string }
  | { readonly kind: 'unknown'; readonly reasonCode: string };

function assertUuid(value: string, field: string): void {
  if (!UUID.test(value)) throw new ChatModuleError('invalid_request', `'${field}' must be a UUID.`);
}
function assertText(value: string, field: string): string {
  if (value.trim() === '') throw new ChatModuleError('invalid_request', `'${field}' must not be empty.`);
  return value;
}
const MAX_TOPIC_LABEL_CHARS = 120;
const VALID_TITLE_SOURCES: ReadonlySet<string> = new Set([
  'default',
  'auto_initial',
  'auto_summary',
  'explicit'
]);
function normalizeTopicLabel(
  value: unknown,
  field: 'topic' | 'subtopic',
  allowNull: true
): string | null | undefined;
function normalizeTopicLabel(
  value: unknown,
  field: 'topic' | 'subtopic',
  allowNull: false
): string | undefined;
function normalizeTopicLabel(
  value: unknown,
  field: 'topic' | 'subtopic',
  allowNull: boolean
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) {
    if (allowNull) return null;
    throw new ChatModuleError('invalid_request', `'${field}' must be a string.`, 'invalid_request');
  }
  if (typeof value !== 'string') {
    throw new ChatModuleError('invalid_request', `'${field}' must be a string.`, 'invalid_request');
  }
  if (/[\0\r\n]/.test(value)) {
    throw new ChatModuleError(
      'invalid_request',
      `'${field}' must be a single line without control characters.`,
      'invalid_request'
    );
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    return allowNull ? null : undefined;
  }
  if (Array.from(trimmed).length > MAX_TOPIC_LABEL_CHARS) {
    throw new ChatModuleError(
      'invalid_request',
      `'${field}' must be at most ${MAX_TOPIC_LABEL_CHARS} characters.`,
      'invalid_request'
    );
  }
  return trimmed;
}
function projectNameFromDirectory(directory: string | undefined): string | undefined {
  if (directory === undefined) return undefined;
  const trimmed = directory.replace(/[\\/]+$/, '');
  if (trimmed === '' || trimmed === '/') return undefined;
  const base = path.basename(trimmed);
  return base === '' ? undefined : base;
}
function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
const SESSION_LOST_REASONS: ReadonlySet<string> = new Set([
  'session_not_found',
  'session_resume_not_found',
  'session_unavailable',
  'oar_session_unavailable',
  'oar_resume_cwd_unsupported',
  'session_directory_mismatch',
  'exact_native_session_missing'
]);
/**
 * Deterministic child operation id so a crash/replay of the same lost-resume
 * turn cannot start two different handoff sessions.
 */
function deriveHandoffOperationId(operationId: string): string {
  const hex = createHash('sha256')
    .update(`sidera-handoff:${operationId}`)
    .digest('hex')
    .slice(0, 32)
    .split('');
  hex[12] = '5';
  hex[16] = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8).join('')}-${hex.slice(8, 12).join('')}-${hex
    .slice(12, 16)
    .join('')}-${hex.slice(16, 20).join('')}-${hex.slice(20, 32).join('')}`;
}
function priorityRequestHash(inputId: string, expectedCurrentInputId: string): string {
  return hash({
    action: 'interrupt_and_send',
    inputId,
    expectedCurrentInputId
  });
}
function approvalRequestHash(input: {
  readonly chatId: string;
  readonly inputId: string;
  readonly executionId: string;
  readonly requestId: string;
  readonly operationId: string;
  readonly decision: 'once' | 'reject';
}): string {
  return hash({
    action: 'approval_reply',
    chatId: input.chatId,
    inputId: input.inputId,
    executionId: input.executionId,
    requestId: input.requestId,
    operationId: input.operationId,
    decision: input.decision
  });
}
function roleSwitchRequestHash(input: {
  readonly chatId: string;
  readonly expectedRevision: number;
  readonly roleId: string;
}): string {
  return hash({
    action: 'role_switch',
    version: 1,
    chatId: input.chatId,
    expectedRevision: input.expectedRevision,
    roleId: input.roleId
  });
}
function contextRestartRequestHash(input: {
  readonly chatId: string;
  readonly expectedRevision: number;
  readonly expectedNativeSessionRef: { readonly runtimeId: string; readonly sessionId: string };
  readonly expectedDirectory: string;
  readonly unavailableInputId: string;
}): string {
  return hash({
    action: 'context_restart',
    version: 1,
    chatId: input.chatId,
    expectedRevision: input.expectedRevision,
    expectedNativeSessionRef: {
      runtimeId: input.expectedNativeSessionRef.runtimeId,
      sessionId: input.expectedNativeSessionRef.sessionId
    },
    expectedDirectory: input.expectedDirectory,
    unavailableInputId: input.unavailableInputId
  });
}
function sameNativeSessionRef(
  left: { readonly runtimeId: string; readonly sessionId: string } | undefined,
  right: { readonly runtimeId: string; readonly sessionId: string }
): boolean {
  return (
    left !== undefined &&
    left.runtimeId === right.runtimeId &&
    left.sessionId === right.sessionId
  );
}
const DEFINITIVE_APPROVAL_REFUSALS: ReadonlySet<string> = new Set([
  'approval_not_found',
  'approval_reply_conflict',
  'approval_ownership_changed',
  'execution_terminal',
  'invalid_request',
  'local_owner_required',
  'runtime_preparation_denied'
]);
const UNKNOWN_APPROVAL_REASONS: ReadonlySet<string> = new Set([
  'approval_reply_unknown',
  'approval_session_unavailable',
  'approval_state_unavailable'
]);
function approvalError(reasonCode: string): ChatModuleError {
  switch (reasonCode) {
    case 'approval_not_found':
      return new ChatModuleError(
        'input_not_found',
        'The approval request is not pending on the current owned execution.',
        reasonCode
      );
    case 'approval_reply_conflict':
    case 'approval_ownership_changed':
      return new ChatModuleError(
        'operation_conflict',
        'The approval request already has a different reply or ownership.',
        reasonCode
      );
    case 'execution_terminal':
      return new ChatModuleError(
        'chat_busy',
        'The execution is already terminal.',
        reasonCode
      );
    case 'approval_always_unavailable':
      return new ChatModuleError(
        'input_conflict',
        'Always grants are not available on this approval path.',
        reasonCode
      );
    case 'chat_archived':
      return new ChatModuleError(
        'chat_archived',
        'Archived chats cannot start a new approval reply.',
        reasonCode
      );
    case 'invalid_request':
      return new ChatModuleError(
        'invalid_request',
        'The approval reply was invalid.',
        reasonCode
      );
    default:
      return new ChatModuleError(
        'chat_busy',
        'The approval reply was not accepted.',
        reasonCode
      );
  }
}
function runtimeInstallationMissing(assignment: {
  readonly missing: readonly string[];
}): boolean {
  return assignment.missing.some((entry) => entry.startsWith('runtime-'));
}
const MAX_CHAT_ERROR_MESSAGE_CHARS = 1_000;
const PRE_START_STOP_WAIT_MS = 25;

function errorReason(error: unknown, fallback: string): string {
  if (error instanceof ChatModuleError) return error.reasonCode ?? error.code;
  if (typeof error === 'object' && error !== null && 'reasonCode' in error) {
    const value = (error as { reasonCode?: unknown }).reasonCode;
    if (typeof value === 'string') return value;
  }
  return fallback;
}

function sanitizeErrorMessage(raw: unknown): string | undefined {
  const text = raw instanceof Error ? raw.message : typeof raw === 'string' ? raw : undefined;
  if (text === undefined) return undefined;
  const redacted = text
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, '[REDACTED]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi, '$1[REDACTED]$3')
    .replace(
      /\b([A-Za-z0-9_-]*(?:api[_-]?key|token|secret|password|passwd|authorization))\s*[:=]\s*(['"]?)[^\s,'";}]+\2/gi,
      '$1=[REDACTED]'
    )
    .replace(/\s+/g, ' ')
    .trim();
  if (redacted === '') return undefined;
  return redacted.length <= MAX_CHAT_ERROR_MESSAGE_CHARS
    ? redacted
    : `${redacted.slice(0, MAX_CHAT_ERROR_MESSAGE_CHARS - 1)}…`;
}
function mergeSettings(
  current: ChatSettingsOverrides,
  update: ChatSettingsUpdate
): ChatSettingsOverrides {
  const next: {
    model?: ChatSettingsOverrides['model'];
    thinking?: ChatSettingsOverrides['thinking'];
    permissionMode?: ChatSettingsOverrides['permissionMode'];
  } = {
    ...current
  };
  if (update.model === null) delete next.model;
  else if (update.model !== undefined) next.model = update.model;
  if (update.thinking === null) delete next.thinking;
  else if (update.thinking !== undefined) next.thinking = update.thinking;
  if (update.permissionMode === null) delete next.permissionMode;
  else if (update.permissionMode !== undefined) next.permissionMode = update.permissionMode;
  return next;
}

function assertValidPermissionMode(value: unknown, allowNull = false): void {
  if (value === undefined) return;
  if (allowNull && value === null) return;
  if (!isExecutionPermissionMode(value)) {
    throw new ChatModuleError(
      'invalid_request',
      "'permissionMode' must be one of 'full-access', 'auto', 'accept-edits', 'plan', or 'inherit'.",
      'invalid_request'
    );
  }
}
/** A root is eligible only if it can be inserted as one literal `/cd` argument. */
function directorySuggestionText(value: string): string | undefined {
  if (value.includes('\n') || value.includes('\r') || value.includes('\0')) return undefined;
  const hasDouble = value.includes('"');
  const hasSingle = value.includes("'");
  if (hasDouble && hasSingle) return undefined;
  if (!hasDouble && !hasSingle && !/\s/.test(value)) return value;
  const delimiter = hasDouble ? "'" : '"';
  return delimiter + value + delimiter;
}

function assertDirectory(value: string): string {
  if (!path.isAbsolute(value)) {
    throw new ChatModuleError('invalid_request', "'directory' must be an absolute path.");
  }
  try {
    if (!statSync(value).isDirectory()) {
      throw new ChatModuleError('invalid_request', "'directory' must be a directory.");
    }
  } catch (error) {
    if (error instanceof ChatModuleError) throw error;
    throw new ChatModuleError('invalid_request', "'directory' is not accessible.");
  }
  return value;
}

export interface ChatServiceImplOptions {
  readonly database: import('./contracts.js').ChatDatabase;
  readonly catalog: ChatCatalogPort;
  readonly runtime: ChatRuntimePort;
  readonly defaultWorkspaceDirectory: string;
  readonly projectRoots?: readonly string[];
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

interface PreparedDispatchHandoff {
  readonly ledger: ChatPendingHandoff;
  readonly selectedTurns: readonly ExtractedChatTurn[];
  readonly omittedTurnCount: number;
  readonly allTurns: readonly ExtractedChatTurn[];
  readonly promptText: string;
}

function parseShellCommandReceipt(
  value: string | undefined
): ChatShellCommandReceipt | undefined {
  if (typeof value !== 'string') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const receipt = parsed as Record<string, unknown>;
  if (
    typeof receipt.commandId !== 'string' ||
    typeof receipt.chatId !== 'string' ||
    (receipt.status !== 'accepted' && receipt.status !== 'duplicate')
  ) {
    return undefined;
  }
  const rawRecord = receipt.record;
  if (typeof rawRecord !== 'object' || rawRecord === null) return undefined;
  const record = rawRecord as Record<string, unknown>;
  if (
    record.chatId !== receipt.chatId ||
    record.kind !== 'chat.shell_command' ||
    typeof record.sequence !== 'number' ||
    !Number.isInteger(record.sequence) ||
    record.sequence < 1 ||
    typeof record.createdAt !== 'string' ||
    typeof record.data !== 'object' ||
    record.data === null
  ) {
    return undefined;
  }
  const data = record.data as Record<string, unknown>;
  if (data.schema !== 'sidera.chat-shell-command.v1') return undefined;
  return parsed as unknown as ChatShellCommandReceipt;
}

function withAppendedInstructions<T extends { readonly instructions: readonly string[] }>(
  settings: T,
  appendInstructions: string | undefined
): T {
  const trimmed = appendInstructions?.trim();
  if (trimmed === undefined || trimmed === '') return settings;
  return {
    ...settings,
    instructions: [...settings.instructions, trimmed]
  };
}

export class ChatServiceImpl implements ChatService {
  readonly #store: ChatStore;
  readonly #catalog: ChatCatalogPort;
  readonly #runtime: ChatRuntimePort;
  readonly #defaultWorkspaceDirectory: string;
  readonly #projectRoots: readonly string[];
  readonly #additionalProjectRoots: (() => readonly string[]) | undefined;
  readonly #showProjectRootsInComposer: boolean;
  readonly #attachmentsDirectory: string | undefined;
  readonly #imageCapability:
    | ((request: ChatImageCapabilityRequest) => Promise<ChatImageCapability>)
    | undefined;
  readonly #uploading = new Map<string, number>();
  #defaultWorkspaceRoot: string | undefined;
  readonly #pollIntervalMs: number;
  readonly #now: () => string;
  readonly #idFactory: () => string;
  readonly #callerEnvironmentProvider: ChatCallerEnvironmentProvider | undefined;
  #titleSummarizer: ChatTitleSummarizer | undefined;
  #onChatSummaryChanged: ((chat: ChatSummary, reason: string) => void) | undefined;
  readonly #titleSummaryAbort = new AbortController();
  readonly #chatTitleSummaryControllers = new Map<string, AbortController>();
  readonly #pendingTitleSummaries = new Set<Promise<void>>();
  readonly #autoSummaryTriggerCount = new Map<string, number>();
  readonly #listeners = new Map<string, Set<(record: ChatRecord) => void>>();
  /** Input ids whose project files are being read for this acceptance. */
  readonly #preparingInputs = new Map<string, { chatId: string; requestHash: string }>();
  readonly #todoTrackers = new Map<string, TodoToolTracker>();
  readonly #directorySwitchingChats = new Set<string>();
  readonly #runningShellCommands = new Map<
    string,
    {
      readonly chatId: string;
      readonly requestHash: string;
      readonly promise: Promise<ChatShellCommandReceipt>;
    }
  >();
  readonly #closeListeners = new Set<() => void>();
  readonly #tasks = new Set<Promise<unknown>>();
  readonly #shellChildren = new Set<ChildProcess>();
  readonly #advancing = new Set<string>();
  readonly #interrupting = new Set<string>();
  readonly #inFlightStarts = new Map<string, Promise<void>>();
  readonly #preStartInterrupting = new Set<string>();
  readonly #compactingChats = new Set<string>();
  /** Original turns present at service construction; consumed at most once. */
  readonly #startupReconcile = new Map<
    string,
    { readonly chatId: string; readonly inputId: string; readonly executionId: string }
  >();
  /** Startup-unknown executions stay pinned until an explicit reconcile. */
  readonly #startupUnknown = new Set<string>();
  /** One explicit stop target may drain its terminal tail through the pin. */
  readonly #startupTailAllowance = new Set<string>();
  /** Keep repeated post-stop read failures from appending duplicate diagnostics. */
  readonly #startupStopFailureReported = new Set<string>();
  readonly #closeSignal: Promise<void>;
  #closeResolve: () => void = () => undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #closed = false;
  #closePromise: Promise<void> | undefined;

  constructor(options: ChatServiceImplOptions) {
    this.#store = new ChatStore(options.database, options.now ?? (() => new Date().toISOString()));
    this.#catalog = options.catalog;
    this.#runtime = options.runtime;
    this.#defaultWorkspaceDirectory = options.defaultWorkspaceDirectory;
    this.#defaultWorkspaceRoot = canonicalProjectRoot(options.defaultWorkspaceDirectory);
    this.#attachmentsDirectory = options.attachmentsDirectory;
    this.#imageCapability = options.imageCapability;
    this.#projectRoots = (options.projectRoots ?? []).map((root) => {
      const canonical = canonicalProjectRoot(root);
      if (canonical === undefined) {
        throw new Error(`projectRoots must contain existing directories: '${root}'.`);
      }
      return canonical;
    });
    this.#additionalProjectRoots = options.additionalProjectRoots;
    this.#showProjectRootsInComposer = options.showProjectRootsInComposer === true;
    this.#pollIntervalMs = Math.max(20, options.pollIntervalMs ?? 250);
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#idFactory = options.idFactory ?? randomUUID;
    this.#callerEnvironmentProvider = options.callerEnvironmentProvider;
    this.#titleSummarizer = options.titleSummarizer;
    this.#onChatSummaryChanged = options.onChatSummaryChanged;
    this.#closeSignal = new Promise<void>((resolve) => {
      this.#closeResolve = resolve;
    });
    this.#store.resetRecoveryAttempts();
    this.#store.recoverInterruptedCompacts();
    for (const chatId of this.#store.activeChatIds()) {
      const chat = this.#store.getChat(chatId);
      if (
        chat?.currentExecutionId !== undefined &&
        chat.currentInputId !== undefined &&
        (chat.currentExecutionState === 'running' ||
          chat.currentExecutionState === 'waiting')
      ) {
        this.#startupReconcile.set(chat.currentExecutionId, {
          chatId: chat.chatId,
          inputId: chat.currentInputId,
          executionId: chat.currentExecutionId
        });
      }
    }
    queueMicrotask(() => {
      if (!this.#closed && this.#store.activeChatIds().length > 0) this.#ensureLoop();
    });
  }

  setTitleSummarizer(
    summarizer: ChatTitleSummarizer | undefined,
    options?: {
      readonly onChatSummaryChanged?: (chat: ChatSummary, reason: string) => void;
    }
  ): void {
    this.#titleSummarizer = summarizer;
    if (options?.onChatSummaryChanged !== undefined) {
      this.#onChatSummaryChanged = options.onChatSummaryChanged;
    }
  }

  async create(request: ChatCreateRequest): Promise<ChatSummary> {
    this.#assertOpen();
    assertUuid(request.roleId, 'roleId');
    assertValidPermissionMode(request.permissionMode, false);
    if (request.parentChatId !== undefined) assertUuid(request.parentChatId, 'parentChatId');
    if (request.titleSource !== undefined && !VALID_TITLE_SOURCES.has(request.titleSource)) {
      throw new ChatModuleError(
        'invalid_request',
        "'titleSource' must be 'default', 'auto_initial', 'auto_summary', or 'explicit'.",
        'invalid_request'
      );
    }
    const topic = normalizeTopicLabel(request.topic, 'topic', false);
    const subtopic = normalizeTopicLabel(request.subtopic, 'subtopic', false);
    const role = await this.#catalog.getRole({ roleId: request.roleId });
    this.#assertOpen();
    const directory = request.directory === undefined ? undefined : assertDirectory(request.directory);
    const initialSettings: ChatSettingsOverrides =
      request.permissionMode === undefined ? {} : { permissionMode: request.permissionMode };
    const rawTitle = request.title?.trim();
    const title = rawTitle || role.name || 'Untitled chat';
    const hasExplicitNonDefaultTitle =
      rawTitle !== undefined && rawTitle !== '' && !isDefaultChatTitle(rawTitle, role.name);
    const titleSource: ChatTitleSource =
      request.titleSource !== undefined
        ? request.titleSource
        : hasExplicitNonDefaultTitle
          ? 'explicit'
          : 'default';
    const now = this.#now();
    const chatId = this.#idFactory();
    const row = this.#store.createChat({
      chatId,
      roleId: role.roleId,
      title,
      ...(topic === undefined ? {} : { topic }),
      ...(subtopic === undefined ? {} : { subtopic }),
      titleSource,
      ...(directory === undefined ? {} : { directory }),
      ...(request.parentChatId === undefined ? {} : { parentChatId: request.parentChatId }),
      settings: initialSettings,
      now
    });
    if (row === undefined) {
      throw new ChatModuleError(
        'chat_not_found',
        'Parent chat was not found.',
        'parent_chat_not_found'
      );
    }
    await this.#appendRecord(chatId, 'chat.created', {
      roleId: role.roleId,
      revision: row.revision,
      ...(directory === undefined ? {} : { directory }),
      ...(topic === undefined ? {} : { topic }),
      ...(subtopic === undefined ? {} : { subtopic }),
      ...(request.parentChatId === undefined ? {} : { parentChatId: request.parentChatId })
    });
    if (this.#closed) return toChatSummary(row);
    return toChatSummary(this.#store.getChat(chatId)!);
  }

  async read(chatId: string): Promise<ChatSummary> {
    this.#assertOpen();
    return toChatSummary(this.#chat(chatId));
  }

  async list(options: { readonly includeArchived?: boolean } = {}): Promise<readonly ChatSummary[]> {
    this.#assertOpen();
    return this.#store.listChats(options.includeArchived === true).map(toChatSummary);
  }

  async rename(chatId: string, request: ChatRenameRequest): Promise<ChatSummary> {
    this.#assertOpen();
    const chat = this.#chat(chatId);
    if (chat.status === 'archived') {
      throw new ChatModuleError('chat_archived', 'Archived chats cannot be renamed.', 'chat_archived');
    }
    const title = assertText(request.title, 'title');
    this.#abortChatTitleSummary(chatId);
    if (request.expectedRevision !== undefined) {
      if (!Number.isInteger(request.expectedRevision) || request.expectedRevision < 1) {
        throw new ChatModuleError(
          'invalid_request',
          "'expectedRevision' must be a positive integer.",
          'invalid_request'
        );
      }
      const row = this.#store.renameChat(chatId, request.expectedRevision, title);
      if (!row) {
        throw new ChatModuleError('revision_conflict', 'Chat revision changed.', 'revision_conflict');
      }
      await this.#appendRecord(chatId, 'chat.renamed', { title: row.title, revision: row.revision });
      const summary = toChatSummary(row);
      this.#notifySummaryChanged(summary, 'renamed');
      return summary;
    }
    // Conflict-free rename: never compares a revision that a running turn may
    // advance between the caller's read and this write.
    const row = this.#store.renameChatUnconditional(chatId, title);
    if (!row) {
      // The chat was read as active immediately above and this path has no
      // await, so only an unexpected storage failure can reach here.
      throw new ChatModuleError('chat_busy', 'Chat could not be renamed.', 'chat_busy');
    }
    await this.#appendRecord(chatId, 'chat.renamed', { title: row.title, revision: row.revision });
    const summary = toChatSummary(row);
    this.#notifySummaryChanged(summary, 'renamed');
    return summary;
  }

  async updateMetadata(chatId: string, request: ChatUpdateMetadataRequest): Promise<ChatSummary> {
    this.#assertOpen();
    assertUuid(chatId, 'chatId');
    if (request === null || typeof request !== 'object') {
      throw new ChatModuleError('invalid_request', 'Metadata update must be an object.', 'invalid_request');
    }
    if (
      request.title === undefined &&
      request.topic === undefined &&
      request.subtopic === undefined
    ) {
      throw new ChatModuleError(
        'invalid_request',
        "At least one of 'title', 'topic', or 'subtopic' must be provided.",
        'invalid_request'
      );
    }
    if (
      request.expectedRevision !== undefined &&
      (!Number.isInteger(request.expectedRevision) || request.expectedRevision < 1)
    ) {
      throw new ChatModuleError(
        'invalid_request',
        "'expectedRevision' must be a positive integer.",
        'invalid_request'
      );
    }
    const title = request.title === undefined ? undefined : assertText(request.title, 'title').trim();
    const topic = normalizeTopicLabel(request.topic, 'topic', true);
    const subtopic = normalizeTopicLabel(request.subtopic, 'subtopic', true);
    if (title !== undefined) {
      this.#abortChatTitleSummary(chatId);
    }
    const result = this.#store.updateChatMetadata({
      chatId,
      ...(request.expectedRevision === undefined ? {} : { expectedRevision: request.expectedRevision }),
      ...(title === undefined ? {} : { title }),
      ...(topic === undefined ? {} : { topic }),
      ...(subtopic === undefined ? {} : { subtopic })
    });
    if (result.status === 'missing') {
      throw new ChatModuleError('chat_not_found', 'Chat was not found.', 'chat_not_found');
    }
    if (result.status === 'archived') {
      throw new ChatModuleError(
        'chat_archived',
        'Archived chats cannot be updated.',
        'chat_archived'
      );
    }
    if (result.status === 'revision') {
      throw new ChatModuleError('revision_conflict', 'Chat revision changed.', 'revision_conflict');
    }
    if (!this.#closed) {
      for (const rec of result.records) {
        this.#publishRecord(rec);
      }
    }
    const summary = toChatSummary(result.chat);
    if (result.changed) {
      this.#notifySummaryChanged(summary, title !== undefined ? 'renamed' : 'metadata_updated');
    }
    return summary;
  }

  async renameTopicGroup(
    request: ChatGroupTopicRenameRequest
  ): Promise<ChatGroupTopicRenameReceipt> {
    this.#assertOpen();
    if (request === null || typeof request !== 'object') {
      throw new ChatModuleError('invalid_request', 'Topic group rename must be an object.', 'invalid_request');
    }
    if (request.scope !== 'topic' && request.scope !== 'subtopic') {
      throw new ChatModuleError(
        'invalid_request',
        "'scope' must be 'topic' or 'subtopic'.",
        'invalid_request'
      );
    }
    const toValue = normalizeTopicLabel(request.toValue, request.scope, true);
    if (toValue === undefined) {
      throw new ChatModuleError(
        'invalid_request',
        "'toValue' must be a string or null.",
        'invalid_request'
      );
    }
    let chatIds: string[] | undefined;
    if (request.chatIds !== undefined) {
      if (!Array.isArray(request.chatIds)) {
        throw new ChatModuleError('invalid_request', "'chatIds' must be an array of UUIDs.", 'invalid_request');
      }
      chatIds = [];
      for (const id of request.chatIds) {
        if (typeof id !== 'string') {
          throw new ChatModuleError('invalid_request', "'chatIds' must contain UUID strings.", 'invalid_request');
        }
        assertUuid(id, 'chatIds');
        chatIds.push(id);
      }
    }
    let directories: string[] | undefined;
    if (request.directories !== undefined) {
      if (!Array.isArray(request.directories)) {
        throw new ChatModuleError('invalid_request', "'directories' must be an array of paths.", 'invalid_request');
      }
      directories = [];
      for (const dir of request.directories) {
        if (typeof dir !== 'string' || dir.trim() === '') {
          throw new ChatModuleError(
            'invalid_request',
            "'directories' must contain non-empty strings.",
            'invalid_request'
          );
        }
        directories.push(dir.trim());
      }
    }
    if (
      request.directory !== undefined &&
      request.directory !== null &&
      (typeof request.directory !== 'string' || request.directory.trim() === '')
    ) {
      throw new ChatModuleError(
        'invalid_request',
        "'directory' must be a non-empty string or null.",
        'invalid_request'
      );
    }
    const fromValue =
      request.fromValue === undefined
        ? undefined
        : request.fromValue === null
          ? null
          : normalizeTopicLabel(request.fromValue, request.scope, true);
    if (
      chatIds === undefined &&
      request.directory === undefined &&
      (directories === undefined || directories.length === 0) &&
      fromValue === undefined
    ) {
      throw new ChatModuleError(
        'invalid_request',
        "At least one target filter ('chatIds', 'directory', 'directories', or 'fromValue') is required.",
        'invalid_request'
      );
    }

    const result = this.#store.renameChatTopicGroup({
      scope: request.scope,
      ...(chatIds === undefined ? {} : { chatIds }),
      ...(request.directory === undefined
        ? {}
        : { directory: request.directory === null ? null : request.directory.trim() }),
      ...(directories === undefined ? {} : { directories }),
      ...(fromValue === undefined ? {} : { fromValue }),
      toValue,
      ...(request.includeArchived === undefined ? {} : { includeArchived: request.includeArchived })
    });

    if (!this.#closed) {
      for (const rec of result.records) {
        this.#publishRecord(rec);
      }
    }
    const summaries = result.chats.map(toChatSummary);
    if (summaries.length > 0) {
      this.#notifySummaryChanged(
        summaries[0]!,
        request.scope === 'topic' ? 'topic_group_renamed' : 'subtopic_group_renamed'
      );
    }
    return {
      scope: request.scope,
      toValue,
      updatedChatIds: summaries.map((chat) => chat.chatId),
      chats: summaries
    };
  }

  async summarizeTitle(chatId: string): Promise<ChatSummarizeTitleReceipt> {
    this.#assertOpen();
    const chat = this.#chat(chatId);
    if (chat.status === 'archived') {
      throw new ChatModuleError(
        'chat_archived',
        'Archived chats cannot be summarized.',
        'chat_archived'
      );
    }
    const initialTitle = chat.title;
    this.#abortChatTitleSummary(chatId);

    const turns = this.#extractTurnsForTitleSummary(chatId, true);
    if (turns.length === 0) {
      throw new ChatModuleError(
        'invalid_request',
        'Chat has no messages to summarize yet.',
        'no_messages_to_summarize'
      );
    }

    const projectName = projectNameFromDirectory(chat.directory);
    const sanitizeOptions = {
      ...(projectName === undefined ? {} : { projectName }),
      ...(chat.topic === undefined ? {} : { topic: chat.topic }),
      ...(chat.subtopic === undefined ? {} : { subtopic: chat.subtopic })
    };

    const controller = new AbortController();
    this.#chatTitleSummaryControllers.set(chatId, controller);
    const onCloseAbort = () => controller.abort();
    if (this.#titleSummaryAbort.signal.aborted) {
      controller.abort();
    } else {
      this.#titleSummaryAbort.signal.addEventListener('abort', onCloseAbort, { once: true });
    }

    let resolveDrain!: () => void;
    const drainPromise = new Promise<void>((resolve) => {
      resolveDrain = resolve;
    });
    this.#pendingTitleSummaries.add(drainPromise);

    try {
      let candidate: string | undefined;
      if (this.#titleSummarizer !== undefined) {
        try {
          const raw = await this.#titleSummarizer.summarize({
            chatId: chat.chatId,
            roleId: chat.roleId,
            currentTitle: initialTitle,
            titleSource: chat.titleSource,
            ...(chat.directory === undefined ? {} : { directory: chat.directory }),
            ...(projectName === undefined ? {} : { projectName }),
            ...(chat.topic === undefined ? {} : { topic: chat.topic }),
            ...(chat.subtopic === undefined ? {} : { subtopic: chat.subtopic }),
            turns,
            manual: true,
            signal: controller.signal
          });
          if (!controller.signal.aborted && typeof raw === 'string') {
            const cleaned = sanitizeSummarizedTitle(raw, sanitizeOptions);
            if (cleaned !== '') candidate = cleaned;
          }
        } catch {
          // Fall through to deterministic multi-turn heuristic fallback unless aborted.
        }
      }

      this.#assertOpen();

      // If aborted while in flight (e.g. concurrent manual rename, archive, or a
      // newer summary call), skip fallback & writeback and return the latest state.
      if (controller.signal.aborted) {
        const latest = this.#store.getChat(chatId);
        if (latest === undefined) {
          throw new ChatModuleError('chat_not_found', 'Chat was not found.', 'chat_not_found');
        }
        if (latest.status === 'archived') {
          throw new ChatModuleError(
            'chat_archived',
            'Archived chats cannot be summarized.',
            'chat_archived'
          );
        }
        return {
          chatId,
          title: latest.title,
          previousTitle: initialTitle,
          changed: false,
          titleSource: latest.titleSource,
          chat: toChatSummary(latest)
        };
      }

      if (candidate === undefined) {
        const fallback = deriveMultiTurnFallbackTitle(turns, sanitizeOptions);
        if (fallback !== '') candidate = fallback;
      }

      const latestBeforeApply = this.#store.getChat(chatId);
      if (latestBeforeApply === undefined) {
        throw new ChatModuleError('chat_not_found', 'Chat was not found.', 'chat_not_found');
      }
      if (latestBeforeApply.status === 'archived') {
        throw new ChatModuleError(
          'chat_archived',
          'Archived chats cannot be summarized.',
          'chat_archived'
        );
      }
      if (candidate === undefined || latestBeforeApply.title !== initialTitle) {
        return {
          chatId,
          title: latestBeforeApply.title,
          previousTitle: initialTitle,
          changed: false,
          titleSource: latestBeforeApply.titleSource,
          chat: toChatSummary(latestBeforeApply)
        };
      }

      const applied = this.#store.applyAutoSummaryTitle({
        chatId,
        title: candidate,
        manual: true,
        expectedTitle: initialTitle,
        now: this.#now()
      });
      if (applied === undefined) {
        throw new ChatModuleError(
          'chat_archived',
          'Archived chats cannot be summarized.',
          'chat_archived'
        );
      }
      if (applied.record !== undefined && !this.#closed) {
        this.#publishRecord(applied.record);
      }
      const summary = toChatSummary(applied.chat);
      if (applied.changed) {
        this.#notifySummaryChanged(summary, 'auto_title_summary');
      }
      return {
        chatId,
        title: summary.title,
        previousTitle: initialTitle,
        changed: applied.changed,
        titleSource: summary.titleSource,
        chat: summary
      };
    } finally {
      this.#titleSummaryAbort.signal.removeEventListener('abort', onCloseAbort);
      if (this.#chatTitleSummaryControllers.get(chatId) === controller) {
        this.#chatTitleSummaryControllers.delete(chatId);
      }
      this.#pendingTitleSummaries.delete(drainPromise);
      resolveDrain();
    }
  }

  async archive(chatId: string, request: { readonly expectedRevision: number }): Promise<ChatSummary> {
    this.#assertOpen();
    this.#assertNoDirectorySwitch(chatId);
    const chat = this.#chat(chatId);
    if (
      chat.currentInputId !== undefined ||
      this.#compactingChats.has(chatId) ||
      this.#store.hasActiveCompactControl(chatId)
    ) {
      throw new ChatModuleError(
        'chat_busy',
        'Stop or finish the current input or context compaction before archiving.',
        'chat_busy'
      );
    }
    const row = this.#store.archiveChat(chatId, request.expectedRevision);
    if (!row) {
      const latest = this.#store.getChat(chatId);
      if (
        latest?.currentInputId !== undefined ||
        latest?.currentExecutionId !== undefined ||
        this.#compactingChats.has(chatId) ||
        this.#store.hasActiveCompactControl(chatId)
      ) {
        throw new ChatModuleError(
          'chat_busy',
          'Stop or finish the current input or context compaction before archiving.',
          'chat_busy'
        );
      }
      throw new ChatModuleError(
        'revision_conflict',
        'Chat revision changed or the chat still has an active input.',
        'revision_conflict'
      );
    }
    this.#abortChatTitleSummary(chatId);
    this.#callerEnvironmentProvider?.revokeChat?.(chatId);
    await this.#appendRecord(chatId, 'chat.archived', { revision: row.revision });
    return toChatSummary(row);
  }

  async setPinned(chatId: string, request: ChatPinRequest): Promise<ChatSummary> {
    this.#assertOpen();
    assertUuid(chatId, 'chatId');
    if (typeof request.pinned !== 'boolean') {
      throw new ChatModuleError('invalid_request', "'pinned' must be a boolean.", 'invalid_request');
    }
    const result = this.#store.setPinned(chatId, request.pinned);
    if (result.status === 'missing') {
      throw new ChatModuleError('chat_not_found', 'Chat was not found.', 'chat_not_found');
    }
    if (result.status === 'archived') {
      throw new ChatModuleError(
        'chat_archived',
        'Archived chats cannot be pinned.',
        'chat_archived'
      );
    }
    if (!result.changed) return toChatSummary(result.chat);
    await this.#appendRecord(
      chatId,
      request.pinned ? 'chat.pinned' : 'chat.unpinned',
      request.pinned
        ? { pinnedAt: result.chat.pinnedAt, revision: result.chat.revision }
        : { revision: result.chat.revision }
    );
    return toChatSummary(result.chat);
  }

  async unarchive(chatId: string, request: ChatUnarchiveRequest = {}): Promise<ChatSummary> {
    this.#assertOpen();
    assertUuid(chatId, 'chatId');
    if (
      request.expectedRevision !== undefined &&
      (!Number.isInteger(request.expectedRevision) || request.expectedRevision < 1)
    ) {
      throw new ChatModuleError(
        'invalid_request',
        "'expectedRevision' must be a positive integer.",
        'invalid_request'
      );
    }
    const result = this.#store.unarchive(chatId, request.expectedRevision);
    if (result.status === 'missing') {
      throw new ChatModuleError('chat_not_found', 'Chat was not found.', 'chat_not_found');
    }
    if (result.status === 'revision') {
      throw new ChatModuleError('revision_conflict', 'Chat revision changed.', 'revision_conflict');
    }
    if (!result.changed) return toChatSummary(result.chat);
    await this.#appendRecord(chatId, 'chat.unarchived', {
      revision: result.chat.revision,
      queuePaused: result.chat.queuePaused
    });
    return toChatSummary(result.chat);
  }

  async deleteArchived(chatId: string, request: ChatDeleteRequest = {}): Promise<ChatDeleteReceipt> {
    this.#assertOpen();
    this.#assertNoDirectorySwitch(chatId);
    assertUuid(chatId, 'chatId');
    if (
      request.expectedRevision !== undefined &&
      (!Number.isInteger(request.expectedRevision) || request.expectedRevision < 1)
    ) {
      throw new ChatModuleError(
        'invalid_request',
        "'expectedRevision' must be a positive integer.",
        'invalid_request'
      );
    }
    const chat = this.#chat(chatId);
    if (chat.status !== 'archived') {
      throw new ChatModuleError(
        'chat_not_archived',
        'Archive the chat before deleting it permanently.',
        'chat_not_archived'
      );
    }
    if (
      chat.currentInputId !== undefined ||
      chat.currentExecutionId !== undefined ||
      this.#compactingChats.has(chatId) ||
      this.#store.hasActiveCompactControl(chatId) ||
      this.#hasPreparingInput(chatId) ||
      this.#hasUploadingAttachment(chatId)
    ) {
      throw new ChatModuleError(
        'chat_busy',
        'Finish the current input, upload or compaction before deleting the chat.',
        'chat_busy'
      );
    }
    const result = this.#store.deleteArchived(chatId, request.expectedRevision);
    if (result.status === 'missing') {
      throw new ChatModuleError('chat_not_found', 'Chat was not found.', 'chat_not_found');
    }
    if (result.status === 'not_archived') {
      throw new ChatModuleError(
        'chat_not_archived',
        'Archive the chat before deleting it permanently.',
        'chat_not_archived'
      );
    }
    if (result.status === 'revision') {
      throw new ChatModuleError('revision_conflict', 'Chat revision changed.', 'revision_conflict');
    }
    this.#abortChatTitleSummary(chatId);
    this.#autoSummaryTriggerCount.delete(chatId);
    this.#callerEnvironmentProvider?.revokeChat?.(chatId);
    this.#listeners.delete(chatId);
    if (this.#attachmentsDirectory !== undefined) {
      await removeAttachmentDirectory(this.#attachmentsDirectory, chatId);
    }
    return { deleted: true, chatId };
  }

  #hasUploadingAttachment(chatId: string): boolean {
    const prefix = `${chatId}:`;
    for (const key of this.#uploading.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }

  async switchRole(
    chatId: string,
    request: ChatRoleSwitchRequest
  ): Promise<ChatRoleSwitchReceipt> {
    this.#assertOpen();
    this.#assertNoDirectorySwitch(chatId);
    assertUuid(chatId, 'chatId');
    assertUuid(request.operationId, 'operationId');
    assertUuid(request.roleId, 'roleId');
    if (!Number.isInteger(request.expectedRevision) || request.expectedRevision < 1) {
      throw new ChatModuleError(
        'invalid_request',
        "'expectedRevision' must be a positive integer.",
        'invalid_request'
      );
    }
    const requestHash = roleSwitchRequestHash({
      chatId,
      expectedRevision: request.expectedRevision,
      roleId: request.roleId
    });
    // A committed operation is authoritative; an exact replay never re-reads
    // the role or re-runs the idle checks.
    const committedBeforeCatalog = this.#committedRoleSwitch(
      chatId,
      request.operationId,
      requestHash,
      request.roleId,
      request.expectedRevision
    );
    if (committedBeforeCatalog !== undefined) return committedBeforeCatalog;
    const chat = this.#chat(chatId);
    if (chat.status === 'archived') {
      throw new ChatModuleError(
        'chat_archived',
        'Archived chats cannot switch roles.',
        'chat_archived'
      );
    }
    if (chat.revision !== request.expectedRevision) {
      throw new ChatModuleError('revision_conflict', 'Chat revision changed.', 'revision_conflict');
    }
    if (chat.queuePaused) {
      throw new ChatModuleError('queue_paused', 'Resume the queue before switching roles.', 'queue_paused');
    }
    if (this.#compactingChats.has(chatId) || this.#store.hasActiveCompactControl(chatId)) {
      throw new ChatModuleError('chat_busy', 'The chat is currently compacting.', 'control_pending');
    }
    if (chat.roleId === request.roleId) {
      throw new ChatModuleError('same_role', 'The chat already uses this role.', 'same_role');
    }
    if (this.#hasPreparingInput(chatId)) {
      throw new ChatModuleError(
        'chat_busy',
        'An input is still being prepared for this chat.',
        'input_in_flight'
      );
    }

    // Best-effort source runtime attribution only. A missing/archived source
    // role or an uninstalled old Runtime must never block switching away.
    let sourceRuntimeId: string | undefined = chat.nativeSessionRef?.runtimeId;
    try {
      const sourceRole = await this.#catalog.getRole({ roleId: chat.roleId });
      this.#assertOpen();
      const source = await this.#catalog.resolveExecution({
        roleRef: { roleId: sourceRole.roleId, revision: sourceRole.revision }
      });
      this.#assertOpen();
      sourceRuntimeId = source.runtimeId ?? sourceRuntimeId;
    } catch {
      if (this.#closed) {
        throw new ChatModuleError('chat_closed', 'The chat module is closed.', 'chat_closed');
      }
      const committed = this.#committedRoleSwitch(
        chatId,
        request.operationId,
        requestHash,
        request.roleId,
        request.expectedRevision
      );
      if (committed !== undefined) return committed;
      // The old role/runtime no longer resolves. Continue with whatever
      // attribution the chat still has; the target role decides runnability.
    }

    let targetRole: Awaited<ReturnType<ChatCatalogPort['getRole']>> | undefined;
    try {
      targetRole = await this.#catalog.getRole({ roleId: request.roleId });
      this.#assertOpen();
    } catch (error) {
      if (this.#closed) {
        throw new ChatModuleError('chat_closed', 'The chat module is closed.', 'chat_closed');
      }
      const committed = this.#committedRoleSwitch(
        chatId,
        request.operationId,
        requestHash,
        request.roleId,
        request.expectedRevision
      );
      if (committed !== undefined) return committed;
      if (errorReason(error, '') === 'role_not_found') {
        throw new ChatModuleError('role_not_found', 'The target role was not found.', 'role_not_found');
      }
      throw new ChatModuleError(
        'role_not_runnable',
        'The target role could not be read.',
        'role_not_runnable'
      );
    }
    if (targetRole === undefined) {
      throw new ChatModuleError('role_not_found', 'The target role was not found.', 'role_not_found');
    }

    let target: Awaited<ReturnType<ChatCatalogPort['resolveExecution']>> | undefined;
    try {
      target = await this.#catalog.resolveExecution({
        roleRef: { roleId: targetRole.roleId, revision: targetRole.revision }
      });
      this.#assertOpen();
    } catch (error) {
      if (this.#closed) {
        throw new ChatModuleError('chat_closed', 'The chat module is closed.', 'chat_closed');
      }
      const committed = this.#committedRoleSwitch(
        chatId,
        request.operationId,
        requestHash,
        request.roleId,
        request.expectedRevision
      );
      if (committed !== undefined) return committed;
      throw new ChatModuleError(
        'role_not_runnable',
        'The target role cannot be resolved.',
        'role_not_runnable'
      );
    }
    if (target === undefined) {
      throw new ChatModuleError(
        'role_not_runnable',
        'The target role cannot be resolved.',
        'role_not_runnable'
      );
    }
    const committedAfterCatalog = this.#committedRoleSwitch(
      chatId,
      request.operationId,
      requestHash,
      request.roleId,
      request.expectedRevision
    );
    if (committedAfterCatalog !== undefined) return committedAfterCatalog;
    // A directory switch may have started during the Catalog awaits. Recheck
    // the mutual-exclusion lock before the role-switch transaction.
    this.#assertNoDirectorySwitch(chatId);
    // A submit may have started reading files while the Catalog call waited.
    // Recheck synchronously before the transaction so the switch, not the
    // late input, is the operation that is rejected.
    if (this.#hasPreparingInput(chatId)) {
      throw new ChatModuleError(
        'chat_busy',
        'An input is still being prepared for this chat.',
        'input_in_flight'
      );
    }
    if (targetRole.archived) {
      throw new ChatModuleError('role_not_runnable', 'The target role is archived.', 'role_archived');
    }
    if (
      target.runtimeId === undefined ||
      runtimeInstallationMissing(target)
    ) {
      throw new ChatModuleError(
        'runtime_incompatible',
        'The target installation is not confirmed.',
        'runtime_incompatible'
      );
    }
    if (!target.runnable || target.settings.model === undefined) {
      throw new ChatModuleError(
        'role_not_runnable',
        'The target role is not runnable.',
        'role_not_runnable'
      );
    }

    let outcome: import('./store.js').RoleSwitchStoreResult;
    try {
      outcome = this.#store.switchRole({
        operationId: request.operationId,
        chatId,
        expectedRevision: request.expectedRevision,
        targetRoleId: targetRole.roleId,
        targetRoleRevision: targetRole.revision,
        runtimeId: target.runtimeId,
        ...(sourceRuntimeId === undefined ? {} : { sourceRuntimeId }),
        requestHash
      });
    } catch (error) {
      if (error instanceof ChatModuleError) throw error;
      throw new ChatModuleError(
        'chat_unavailable',
        'The role switch could not be persisted.',
        'role_switch_failed'
      );
    }
    switch (outcome.status) {
      case 'accepted':
        this.#callerEnvironmentProvider?.revokeChat?.(chatId);
        if (!this.#closed) this.#publishRecord(outcome.record);
        return outcome.receipt;
      case 'duplicate':
        return outcome.receipt;
      case 'conflict':
        throw new ChatModuleError(
          'operation_conflict',
          'The operation id was already used.',
          'operation_conflict'
        );
      case 'missing':
        throw new ChatModuleError('chat_not_found', 'The chat was not found.', 'chat_not_found');
      case 'archived':
        throw new ChatModuleError(
          'chat_archived',
          'Archived chats cannot switch roles.',
          'chat_archived'
        );
      case 'revision':
        throw new ChatModuleError('revision_conflict', 'Chat revision changed.', 'revision_conflict');
      case 'paused':
        throw new ChatModuleError(
          'queue_paused',
          'Resume the queue before switching roles.',
          'queue_paused'
        );
      case 'same_role':
        throw new ChatModuleError('same_role', 'The chat already uses this role.', 'same_role');
      case 'busy':
        throw new ChatModuleError('chat_busy', 'The chat is not idle.', outcome.reasonCode);
    }
  }

  async setDirectory(
    chatId: string,
    request: ChatSetDirectoryRequest
  ): Promise<ChatSetDirectoryReceipt> {
    this.#assertOpen();
    assertUuid(chatId, 'chatId');
    assertUuid(request.operationId, 'operationId');
    if (typeof request.directory !== 'string') {
      throw new ChatModuleError(
        'invalid_request',
        'The target directory is invalid.',
        'invalid_directory'
      );
    }
    const trimmedDirectory = request.directory.trim();
    if (
      trimmedDirectory === '' ||
      trimmedDirectory !== request.directory ||
      /[\0\r\n]/.test(trimmedDirectory) ||
      !path.isAbsolute(trimmedDirectory)
    ) {
      throw new ChatModuleError(
        'invalid_request',
        'The target directory is invalid.',
        'invalid_directory'
      );
    }
    const canonicalDirectory = canonicalProjectRoot(trimmedDirectory);
    if (canonicalDirectory === undefined) {
      throw new ChatModuleError(
        'invalid_request',
        'The target directory does not exist or is not a directory.',
        'invalid_directory'
      );
    }
    if (
      authorizedProjectDirectory(canonicalDirectory, this.#projectRootsNow()) === undefined
    ) {
      throw new ChatModuleError(
        'invalid_request',
        'The target directory is not authorized.',
        'project_not_authorized'
      );
    }
    const requestHash = hash({
      action: 'set_directory',
      directory: canonicalDirectory
    });
    const existing = this.#store.getControl(request.operationId);
    if (existing !== undefined) {
      if (
        existing.chatId !== chatId ||
        existing.kind !== 'set_directory' ||
        existing.requestHash !== requestHash
      ) {
        throw new ChatModuleError(
          'operation_conflict',
          'The operation id was already used with a different request.',
          'operation_conflict'
        );
      }
      const receipt = parseSetDirectoryReceipt(existing.receiptJson);
      if (receipt === undefined || receipt.chatId !== chatId) {
        throw new ChatModuleError(
          'operation_conflict',
          'The directory receipt could not be verified.',
          'operation_conflict'
        );
      }
      return { ...receipt, status: 'duplicate' };
    }
    if (this.#directorySwitchingChats.has(chatId)) {
      throw new ChatModuleError(
        'chat_busy',
        'A directory switch is already in progress.',
        'directory_switch_in_progress'
      );
    }
    this.#directorySwitchingChats.add(chatId);
    try {
      const chat = this.#chat(chatId);
      if (chat.status === 'archived') {
        throw new ChatModuleError('chat_archived', 'Archived chats are read-only.', 'chat_archived');
      }
      this.#assertSetDirectoryIdle(chat);
      // create() stores the caller's path verbatim, so an alias path such as
      // macOS /tmp/foo must be canonicalized before equality is decided. A
      // stale/deleted old directory keeps its raw value and is still unequal,
      // allowing the chat to move away. The CAS below still uses the raw
      // persisted value.
      const currentCanonical =
        chat.directory === undefined
          ? undefined
          : (canonicalProjectRoot(chat.directory) ?? chat.directory);
      const changed = currentCanonical !== canonicalDirectory;
      let nextNativeSessionRef: { readonly runtimeId: string; readonly sessionId: string } | null =
        chat.nativeSessionRef ?? null;
      let nextPendingHandoff: ChatPendingHandoff | undefined;
      if (changed && chat.nativeSessionRef !== undefined) {
        let moved: import('@sidera/runtime').RuntimeSessionMoveSubmission;
        try {
          moved = await this.#runtime.moveSessionForAttempt(
            chat.nativeSessionRef,
            canonicalDirectory,
            request.operationId
          );
        } catch {
          this.#assertOpen();
          throw new ChatModuleError(
            'chat_busy',
            'The native session directory move could not be verified.',
            'directory_move_unverified'
          );
        }
        this.#assertOpen();
        if (moved.status === 'confirmed') {
          if (
            moved.directory !== canonicalDirectory ||
            moved.runtimeId !== chat.nativeSessionRef.runtimeId ||
            typeof moved.sessionId !== 'string' ||
            moved.sessionId === ''
          ) {
            throw new ChatModuleError(
              'chat_busy',
              'The native session directory move could not be verified.',
              'directory_move_unverified'
            );
          }
          nextNativeSessionRef = {
            runtimeId: moved.runtimeId,
            sessionId: moved.sessionId
          };
        } else if (moved.status === 'refused') {
          if (
            moved.reasonCode === 'session_busy' ||
            moved.reasonCode === 'session_move_in_progress'
          ) {
            throw new ChatModuleError(
              'chat_busy',
              'The native session is busy with another operation.',
              'session_busy'
            );
          }
          nextNativeSessionRef = null;
          nextPendingHandoff = {
            handoffId: this.#idFactory(),
            reason: 'directory_switched',
            fromRuntimeId: chat.nativeSessionRef.runtimeId,
            createdAt: this.#now()
          };
        } else {
          throw new ChatModuleError(
            'chat_busy',
            'The native session directory move could not be verified.',
            'directory_move_unverified'
          );
        }
      }
      if (this.#hasPreparingInput(chatId) || this.#compactingChats.has(chatId)) {
        throw new ChatModuleError(
          'chat_busy',
          'An input or compaction started during the directory switch.',
          'chat_busy'
        );
      }
      const outcome = this.#store.completeSetDirectory({
        chatId,
        operationId: request.operationId,
        requestHash,
        targetDirectory: canonicalDirectory,
        expectedFromDirectory: chat.directory ?? null,
        expectedNativeSessionRef: chat.nativeSessionRef ?? null,
        nextNativeSessionRef,
        ...(nextPendingHandoff === undefined ? {} : { nextPendingHandoff }),
        changed
      });
      if (outcome.status === 'duplicate') {
        return outcome.receipt!;
      }
      if (outcome.status === 'conflict') {
        throw new ChatModuleError(
          'operation_conflict',
          'The operation id was already used with a different request.',
          'operation_conflict'
        );
      }
      if (outcome.status === 'missing') {
        throw new ChatModuleError('chat_not_found', 'The chat was not found.', 'chat_not_found');
      }
      if (outcome.status === 'archived') {
        throw new ChatModuleError('chat_archived', 'Archived chats are read-only.', 'chat_archived');
      }
      if (outcome.status === 'busy') {
        throw new ChatModuleError(
          'chat_busy',
          'Finish the current input or control before changing directories.',
          'chat_busy'
        );
      }
      if (outcome.status === 'stale' || outcome.receipt === undefined) {
        throw new ChatModuleError(
          'chat_busy',
          'The chat directory changed while the request was in flight.',
          'chat_busy'
        );
      }
      if (!this.#closed && outcome.record !== undefined) {
        this.#publishRecord(outcome.record);
      }
      return outcome.receipt;
    } finally {
      this.#directorySwitchingChats.delete(chatId);
    }
  }

  #assertNoDirectorySwitch(chatId: string): void {
    if (this.#directorySwitchingChats.has(chatId)) {
      throw new ChatModuleError(
        'chat_busy',
        'A directory switch is in progress for this chat.',
        'directory_switch_in_progress'
      );
    }
  }

  #assertSetDirectoryIdle(chat: ChatRow): void {
    if (
      this.#compactingChats.has(chat.chatId) ||
      this.#hasPreparingInput(chat.chatId) ||
      this.#store.hasSetDirectoryBlockingState(chat)
    ) {
      throw new ChatModuleError(
        'chat_busy',
        'Finish the current input or control before changing directories.',
        'chat_busy'
      );
    }
  }

  async restartContext(
    chatId: string,
    request: ChatContextRestartRequest
  ): Promise<ChatContextRestartReceipt> {
    this.#assertOpen();
    this.#assertNoDirectorySwitch(chatId);
    assertUuid(chatId, 'chatId');
    assertUuid(request.operationId, 'operationId');
    assertUuid(request.unavailableInputId, 'unavailableInputId');
    if (!Number.isInteger(request.expectedRevision) || request.expectedRevision < 1) {
      throw new ChatModuleError(
        'invalid_request',
        "'expectedRevision' must be a positive integer.",
        'invalid_request'
      );
    }
    const expectedNativeSessionRef = request.expectedNativeSessionRef;
    if (
      typeof expectedNativeSessionRef !== 'object' ||
      expectedNativeSessionRef === null ||
      Array.isArray(expectedNativeSessionRef)
    ) {
      throw new ChatModuleError(
        'invalid_request',
        "'expectedNativeSessionRef' must be an object.",
        'invalid_request'
      );
    }
    const refKeys = Object.keys(expectedNativeSessionRef);
    if (
      refKeys.length !== 2 ||
      !refKeys.includes('runtimeId') ||
      !refKeys.includes('sessionId')
    ) {
      throw new ChatModuleError(
        'invalid_request',
        "'expectedNativeSessionRef' must contain only runtimeId and sessionId.",
        'invalid_request'
      );
    }
    assertUuid(expectedNativeSessionRef.runtimeId, 'expectedNativeSessionRef.runtimeId');
    if (
      typeof expectedNativeSessionRef.sessionId !== 'string' ||
      expectedNativeSessionRef.sessionId.trim() === ''
    ) {
      throw new ChatModuleError(
        'invalid_request',
        "'expectedNativeSessionRef.sessionId' must be a non-empty string.",
        'invalid_request'
      );
    }
    if (typeof request.expectedDirectory !== 'string' || request.expectedDirectory.trim() === '') {
      throw new ChatModuleError(
        'invalid_request',
        "'expectedDirectory' must be a non-empty string.",
        'invalid_request'
      );
    }
    const expectedDirectory = request.expectedDirectory;
    const expectedRef = {
      runtimeId: expectedNativeSessionRef.runtimeId,
      sessionId: expectedNativeSessionRef.sessionId
    };
    const requestHash = contextRestartRequestHash({
      chatId,
      expectedRevision: request.expectedRevision,
      expectedNativeSessionRef: expectedRef,
      expectedDirectory,
      unavailableInputId: request.unavailableInputId
    });
    function refuse(code: ChatModuleErrorCode, message: string, reasonCode: string): never {
      throw new ChatModuleError(code, message, reasonCode);
    }
    // A committed operation is authoritative; an exact replay never reads
    // Catalog/Runtime or re-runs the idle checks.
    const replay = this.#store.contextRestartReplay({
      operationId: request.operationId,
      chatId,
      requestHash,
      expectedRevision: request.expectedRevision,
      expectedNativeSessionRef: expectedRef,
      expectedDirectory,
      unavailableInputId: request.unavailableInputId
    });
    if (replay.status === 'duplicate') return replay.receipt;
    if (replay.status === 'conflict') {
      refuse('operation_conflict', 'The operation id was already used.', 'operation_conflict');
    }

    const chat = this.#chat(chatId);
    if (chat.status === 'archived') {
      refuse('chat_archived', 'Archived chats are read-only.', 'chat_archived');
    }
    if (chat.revision !== request.expectedRevision) {
      refuse('revision_conflict', 'Chat revision changed.', 'revision_conflict');
    }
    if (!chat.queuePaused) {
      refuse('chat_busy', 'The chat queue is not paused.', 'context_still_bound');
    }
    if (chat.nativeSessionRef === undefined) {
      refuse('chat_busy', 'The chat has no session to replace.', 'native_session_missing');
    }
    if (!sameNativeSessionRef(chat.nativeSessionRef, expectedRef)) {
      refuse('chat_busy', 'The chat session reference changed.', 'context_evidence_stale');
    }
    if ((chat.directory ?? this.#defaultWorkspaceDirectory) !== expectedDirectory) {
      refuse('chat_busy', 'The chat directory changed.', 'context_evidence_stale');
    }
    if (this.#compactingChats.has(chatId) || this.#store.hasActiveCompactControl(chatId)) {
      refuse('chat_busy', 'Cannot restart context while compaction is in progress.', 'control_pending');
    }
    if (
      chat.currentInputId !== undefined ||
      chat.currentExecutionId !== undefined ||
      chat.currentExecutionState !== undefined
    ) {
      refuse('chat_busy', 'The chat still has current work.', 'context_busy');
    }
    const latest = this.#store.latestInput(chatId);
    if (latest === undefined || latest.inputId !== request.unavailableInputId) {
      refuse('chat_busy', 'The unavailable input is no longer the latest input.', 'context_evidence_stale');
    }
    if (
      latest.status === 'pending' ||
      latest.status === 'preparing' ||
      latest.status === 'accepted' ||
      latest.status === 'waiting' ||
      latest.status === 'running' ||
      latest.status === 'unknown'
    ) {
      refuse(
        'chat_busy',
        'The latest input is not terminal.',
        latest.status === 'pending' ? 'queue_not_empty' : 'context_busy'
      );
    }
    if (latest.kind !== 'message') {
      refuse(
        'chat_busy',
        'The unavailable evidence is not an ordinary message.',
        'context_unavailable_unproven'
      );
    }
    if (latest.status !== 'rejected') {
      refuse(
        'chat_busy',
        'The latest input is not a definitive rejection.',
        latest.status === 'succeeded' ? 'context_still_bound' : 'context_unavailable_unproven'
      );
    }
    if (
      latest.reasonCode !== 'session_resume_not_found' ||
      latest.operationId === undefined
    ) {
      refuse(
        'chat_busy',
        'The resume failure is not an exact session-missing fact.',
        'context_unavailable_unproven'
      );
    }
    if (
      latest.responsibleRoleId !== chat.roleId ||
      latest.responsibleRuntimeId !== expectedRef.runtimeId ||
      latest.responsibleRoleRevision === undefined
    ) {
      refuse(
        'chat_busy',
        'The failed attempt has no matching role/runtime attribution.',
        'context_evidence_stale'
      );
    }

    await this.#resolveContextRestartAssignment(chat.roleId);

    let unavailable: import('@sidera/runtime').ExecutionStartReceipt;
    try {
      unavailable = await this.#runtime.getOperation(latest.operationId);
      this.#assertOpen();
    } catch {
      if (this.#closed) {
        throw new ChatModuleError('chat_closed', 'The chat module is closed.', 'chat_closed');
      }
      refuse(
        'chat_busy',
        'The original operation receipt is unavailable.',
        'context_unavailable_unproven'
      );
    }
    if (
      unavailable.operationId !== latest.operationId ||
      unavailable.status !== 'rejected' ||
      unavailable.reasonCode !== 'session_resume_not_found' ||
      unavailable.executionId === undefined
    ) {
      refuse(
        'chat_busy',
        'The original operation is not an exact session-missing rejection.',
        'context_unavailable_unproven'
      );
    }
    if (!sameNativeSessionRef(unavailable.nativeSessionRef, expectedRef)) {
      refuse(
        'chat_busy',
        'The original rejection does not carry the expected session reference.',
        'context_evidence_stale'
      );
    }
    if (
      latest.executionId !== undefined &&
      latest.executionId !== unavailable.executionId
    ) {
      refuse(
        'chat_busy',
        'The original rejection execution does not match the chat input.',
        'context_evidence_stale'
      );
    }
    // Catalog is outside the Chat transaction. Re-confirm the current role's
    // installation after the Runtime read; this is the last async boundary
    // before the atomic commit. The target runtime may differ from the failed
    // session's runtime when the role was reconfigured.
    const resolved = await this.#resolveContextRestartAssignment(chat.roleId);
    // The helper checks open before it returns, but the caller resumes after
    // that promise. Close is synchronous with the following transaction; this
    // final gate prevents a boundary from committing after Chat.close().
    this.#assertOpen();
    // Likewise, a directory switch may have started during the Runtime read;
    // never commit a boundary that would invalidate an in-flight native move.
    this.#assertNoDirectorySwitch(chatId);

    let outcome: import('./store.js').ContextRestartStoreResult;
    try {
      outcome = this.#store.restartContext({
        operationId: request.operationId,
        chatId,
        requestHash,
        expectedRevision: request.expectedRevision,
        expectedNativeSessionRef: expectedRef,
        expectedDirectory,
        defaultDirectory: this.#defaultWorkspaceDirectory,
        unavailableInputId: request.unavailableInputId,
        unavailableInputRevision: latest.revision,
        unavailableOperationId: latest.operationId,
        unavailableExecutionId: unavailable.executionId,
        roleId: chat.roleId,
        runtimeId: resolved.assignment.runtimeId!
      });
    } catch {
      if (this.#closed) {
        throw new ChatModuleError('chat_closed', 'The chat module is closed.', 'chat_closed');
      }
      throw new ChatModuleError(
        'chat_unavailable',
        'The context boundary could not be persisted.',
        'context_restart_failed'
      );
    }
    switch (outcome.status) {
      case 'accepted':
        this.#callerEnvironmentProvider?.revokeChat?.(chatId);
        if (!this.#closed) this.#publishRecord(outcome.record);
        return outcome.receipt;
      case 'duplicate':
        return outcome.receipt;
      case 'conflict':
        refuse('operation_conflict', 'The operation id was already used.', 'operation_conflict');
      case 'missing':
        refuse('chat_not_found', 'The chat was not found.', 'chat_not_found');
      case 'archived':
        refuse('chat_archived', 'Archived chats are read-only.', 'chat_archived');
      case 'revision':
        refuse('revision_conflict', 'Chat revision changed.', 'revision_conflict');
      case 'not_paused':
        refuse('chat_busy', 'The chat queue is not paused.', 'context_still_bound');
      case 'busy':
        refuse('chat_busy', 'The chat is not idle.', outcome.reasonCode);
      case 'stale':
        refuse('chat_busy', 'The context evidence changed.', outcome.reasonCode);
    }
  }

  async #resolveContextRestartAssignment(
    roleId: string
  ): Promise<{
    readonly role: Awaited<ReturnType<ChatCatalogPort['getRole']>>;
    readonly assignment: Awaited<ReturnType<ChatCatalogPort['resolveExecution']>>;
  }> {
    let role: Awaited<ReturnType<ChatCatalogPort['getRole']>>;
    try {
      role = await this.#catalog.getRole({ roleId });
      this.#assertOpen();
    } catch (error) {
      if (this.#closed) {
        throw new ChatModuleError('chat_closed', 'The chat module is closed.', 'chat_closed');
      }
      if (errorReason(error, '') === 'role_not_found') {
        throw new ChatModuleError('role_not_found', 'The current role was not found.', 'role_not_found');
      }
      throw new ChatModuleError(
        'role_not_runnable',
        'The current role could not be read.',
        'role_not_runnable'
      );
    }
    if (role.roleId !== roleId) {
      throw new ChatModuleError(
        'chat_busy',
        'The current role identity changed.',
        'context_evidence_stale'
      );
    }
    if (role.archived) {
      throw new ChatModuleError(
        'role_not_runnable',
        'The current role is archived.',
        'role_archived'
      );
    }
    let assignment: Awaited<ReturnType<ChatCatalogPort['resolveExecution']>>;
    try {
      assignment = await this.#catalog.resolveExecution({
        roleRef: { roleId: role.roleId, revision: role.revision }
      });
      this.#assertOpen();
    } catch {
      if (this.#closed) {
        throw new ChatModuleError('chat_closed', 'The chat module is closed.', 'chat_closed');
      }
      throw new ChatModuleError(
        'role_not_runnable',
        'The current role cannot be resolved.',
        'role_not_runnable'
      );
    }
    if (assignment.runtimeId === undefined || runtimeInstallationMissing(assignment)) {
      throw new ChatModuleError(
        'runtime_incompatible',
        'The current role installation cannot be confirmed.',
        'runtime_incompatible'
      );
    }
    if (assignment.role.roleId !== roleId) {
      throw new ChatModuleError(
        'chat_busy',
        'The current role identity changed.',
        'context_evidence_stale'
      );
    }
    if (!assignment.runnable || assignment.settings.model === undefined) {
      throw new ChatModuleError(
        'role_not_runnable',
        'The current role is not runnable.',
        'role_not_runnable'
      );
    }
    // The final admission uses Catalog's current-head opt-in so a role
    // revision/archive or Runtime config change before this read cannot be
    // mistaken for current evidence.
    let currentAssignment: Awaited<ReturnType<ChatCatalogPort['resolveExecution']>>;
    try {
      currentAssignment = await this.#catalog.resolveExecution({
        roleRef: { roleId, revision: role.revision },
        requireCurrentRoleRevision: true
      });
      this.#assertOpen();
    } catch (error) {
      if (this.#closed) {
        throw new ChatModuleError('chat_closed', 'The chat module is closed.', 'chat_closed');
      }
      const reason = errorReason(error, 'role_not_runnable');
      if (reason === 'revision_conflict') {
        throw new ChatModuleError(
          'chat_busy',
          'The current role revision changed during validation.',
          'context_evidence_stale'
        );
      }
      if (reason === 'role_archived') {
        throw new ChatModuleError(
          'role_not_runnable',
          'The current role is archived.',
          'role_archived'
        );
      }
      if (reason === 'not_found' || reason === 'role_not_found') {
        throw new ChatModuleError(
          'role_not_found',
          'The current role was not found.',
          'role_not_found'
        );
      }
      throw new ChatModuleError(
        'role_not_runnable',
        'The current role cannot be resolved.',
        'role_not_runnable'
      );
    }
    if (
      currentAssignment.role.roleId !== roleId ||
      currentAssignment.role.revision !== role.revision
    ) {
      throw new ChatModuleError(
        'chat_busy',
        'The current role identity changed.',
        'context_evidence_stale'
      );
    }
    if (
      currentAssignment.runtimeId === undefined ||
      runtimeInstallationMissing(currentAssignment)
    ) {
      throw new ChatModuleError(
        'runtime_incompatible',
        'The current role installation changed during validation.',
        'runtime_incompatible'
      );
    }
    if (!currentAssignment.runnable || currentAssignment.settings.model === undefined) {
      throw new ChatModuleError(
        'role_not_runnable',
        'The current role is not runnable.',
        'role_not_runnable'
      );
    }
    return { role, assignment: currentAssignment };
  }

  async #assertImageAdmission(
    chat: ChatRow,
    attachments: readonly ChatInputAttachmentRow[]
  ) {
    if (!attachments.some((attachment) => isImageAttachment(attachment))) return undefined;
    if (this.#imageCapability === undefined) {
      throw new ChatModuleError(
        'invalid_request',
        'Image delivery cannot be confirmed for this runtime.',
        'attachment_image_unsupported'
      );
    }
    this.#assertActive(chat.chatId);
    const role = await this.#catalog.getRole({ roleId: chat.roleId });
    this.#assertActive(chat.chatId);
    const assignment = await this.#catalog.resolveExecution({
      roleRef: { roleId: role.roleId, revision: role.revision },
      ...(Object.keys(chat.settings).length === 0 ? {} : { overrides: chat.settings })
    });
    const model = assignment.settings.model;
    if (
      !assignment.runnable ||
      assignment.runtimeId === undefined ||
      model === undefined
    ) {
      throw new ChatModuleError(
        'invalid_request',
        'The selected runtime/model does not report usable image input.',
        'attachment_image_unsupported'
      );
    }
    this.#assertActive(chat.chatId);
    let capability: ChatImageCapability;
    try {
      capability = await this.#imageCapability({
        runtimeId: assignment.runtimeId,
        providerId: model.providerId,
        modelId: model.modelId
      });
    } catch {
      capability = 'unknown';
    }
    const currentChat = this.#assertActive(chat.chatId);
    if (JSON.stringify(currentChat.settings) !== JSON.stringify(chat.settings)) {
      throw new ChatModuleError(
        'invalid_request',
        'The chat selection changed while image capability was checked.',
        'attachment_image_unsupported'
      );
    }
    // The settings that produced this capability/route result. The caller
    // compares this again synchronously at the actual insert/edit boundary so
    // a change during the final re-resolve cannot commit a stale result.
    const admittedSettings = currentChat.settings;
    // Inherited role/config changes do not modify Chat settings. Re-resolve the
    // effective selection with the existing Catalog port and compare the route
    // without probing the old/new model again.
    const currentRole = await this.#catalog.getRole({ roleId: currentChat.roleId });
    this.#assertActive(chat.chatId);
    const currentAssignment = await this.#catalog.resolveExecution({
      roleRef: { roleId: currentRole.roleId, revision: currentRole.revision },
      ...(Object.keys(admittedSettings).length === 0
        ? {}
        : { overrides: admittedSettings })
    });
    this.#assertActive(chat.chatId);
    const currentModel = currentAssignment.settings.model;
    if (
      !currentAssignment.runnable ||
      currentAssignment.runtimeId === undefined ||
      currentModel === undefined ||
      currentAssignment.runtimeId !== assignment.runtimeId ||
      currentModel.providerId !== model.providerId ||
      currentModel.modelId !== model.modelId
    ) {
      throw new ChatModuleError(
        'invalid_request',
        'The effective runtime/model changed while image capability was checked.',
        'attachment_image_unsupported'
      );
    }
    if (capability !== 'supported') {
      throw new ChatModuleError(
        'invalid_request',
        'The selected runtime/model does not support image input.',
        'attachment_image_unsupported'
      );
    }
    return admittedSettings;
  }

  async submit(chatId: string, input: ChatInputRequest): Promise<ChatInputReceipt> {
    this.#assertOpen();
    this.#assertNoDirectorySwitch(chatId);
    const chat = this.#chat(chatId);
    if (chat.status === 'archived') {
      throw new ChatModuleError('chat_archived', 'Archived chats cannot submit inputs.', 'chat_archived');
    }
    const admissionRole = {
      roleId: chat.roleId,
      roleSwitchCount: this.#store.countRoleSwitches(chatId)
    };
    assertUuid(input.inputId, 'inputId');
    if (input.kind !== 'message' && input.kind !== 'directory_command') {
      throw new ChatModuleError('invalid_request', "'kind' is not supported.", 'invalid_request');
    }
    if (typeof input.text !== 'string') {
      throw new ChatModuleError('invalid_request', "'text' must be a string.", 'invalid_request');
    }
    const selections = normalizeProjectRefs(input.projectRefs);
    const attachmentIds = normalizeAttachmentIds(input.attachmentIds);
    if (
      input.kind === 'directory_command' &&
      (selections.length > 0 || attachmentIds.length > 0)
    ) {
      throw new ChatModuleError(
        'invalid_request',
        'Directory commands cannot carry attachments or project files.',
        'project_ref_invalid'
      );
    }
    const hasRefs = selections.length > 0;
    const hasAttachments = attachmentIds.length > 0;
    const text = hasRefs || hasAttachments ? input.text : assertText(input.text, 'text');
    // Pure text keeps the pre-A1 idempotency identity. A request that explicitly
    // carries projectRefs includes the ordered selection (even an explicit [])
    // in its identity, so it is never silently collapsed into the legacy
    // pure-text request. A replay still never re-reads or reinterprets files.
    const requestHash =
      input.projectRefs === undefined && input.attachmentIds === undefined
        ? hash({ kind: input.kind, text })
        : hash({
            kind: input.kind,
            text,
            ...(input.projectRefs === undefined ? {} : { projectRefs: selections }),
            ...(input.attachmentIds === undefined ? {} : { attachmentIds })
          });
    const existing = this.#store.getInput(input.inputId);
    if (existing) {
      if (existing.chatId !== chatId || existing.requestHash !== requestHash) {
        throw new ChatModuleError('input_conflict', 'The input id was already used.', 'input_conflict');
      }
      return {
        inputId: existing.inputId,
        chatId,
        status: 'duplicate',
        input: toInputView(existing)
      };
    }
    const preparing = this.#preparingInputs.get(input.inputId);
    if (preparing) {
      if (preparing.chatId !== chatId || preparing.requestHash !== requestHash) {
        throw new ChatModuleError('input_conflict', 'The input id was already used.', 'input_conflict');
      }
      // The original acceptance is still reading its project files. A client
      // must not treat this as a durable 404 while that read is in flight.
      throw new ChatModuleError(
        'input_conflict',
        'The input is still being prepared.',
        'input_in_flight'
      );
    }
    if (this.#compactingChats.has(chatId) || this.#store.hasActiveCompactControl(chatId)) {
      throw new ChatModuleError(
        'chat_busy',
        'Cannot submit inputs while context compaction is in progress.',
        'compaction_in_progress'
      );
    }
    if (input.kind === 'directory_command') {
      const parsed = parseDirectoryCommand(input.text);
      if (!parsed.ok) {
        throw new ChatModuleError(
          'invalid_request',
          parsed.reasonCode === 'directory_command_missing_path'
            ? 'A directory command requires one path.'
            : 'The directory command is malformed.',
          parsed.reasonCode
        );
      }
    }
    this.#preparingInputs.set(input.inputId, { chatId, requestHash });
    let row: ChatInputRow;
    try {
      let refs: Awaited<ReturnType<typeof resolveProjectRefs>> = [];
      let attachments: ChatInputAttachmentRow[] = [];
      let admittedSettings: ChatSettingsOverrides | undefined;
      try {
        if (hasRefs) {
          const authorized = this.#authorizedProjectDirectory(chat);
          if (!authorized) {
            throw new ChatModuleError(
              'invalid_request',
              'This chat cannot read project files; no authorized project root contains its directory.',
              'project_not_authorized'
            );
          }
          refs = await resolveProjectRefs(
            authorized.directory,
            authorized.rootDirectory,
            selections,
            this.#now()
          );
          assertPromptBudget(text, refs);
        }
        if (hasAttachments) {
          const root = this.#attachmentRoot();
          const projectBytes = refs.reduce((total, ref) => total + ref.snapshotBytes, 0);
          let remaining = Math.max(0, 256 * 1024 - projectBytes);
          let imageBytes = 0;
          for (const attachmentId of attachmentIds) {
            this.#assertActive(chatId);
            const attachment = this.#store.getAttachment(attachmentId);
            if (attachment === undefined || attachment.chatId !== chatId) {
              throw new ChatModuleError(
                'invalid_request',
                'An attachment is not available in this chat.',
                'attachment_unavailable'
              );
            }
            if (isTextAttachment(attachment)) {
              const row = await readAttachmentText(root, attachment, remaining);
              remaining -= Buffer.byteLength(row.snapshotText, 'utf8');
              attachments.push(row);
            } else if (isImageAttachment(attachment)) {
              await readAttachmentImage(root, attachment, MAX_INPUT_IMAGE_BYTES - imageBytes);
              imageBytes += attachment.sizeBytes;
              attachments.push({ ...attachment, snapshotText: '' });
            } else {
              throw new ChatModuleError(
                'invalid_request',
                `Attachment '${attachment.filename}' is not supported for delivery.`,
                'attachment_unsupported'
              );
            }
          }
          assertInputBudgets(text, refs, attachments);
        }
        if (attachments.some((attachment) => isImageAttachment(attachment))) {
          this.#assertActive(chatId);
          admittedSettings = await this.#assertImageAdmission(chat, attachments);
        }
      } catch (error) {
        if (this.#closed) {
          throw new ChatModuleError('chat_closed', 'The chat module is closed.', 'chat_closed');
        }
        // Reuse the existing active guard before the durable winner lookup. It
        // confirms open and the current archive state, so an archived chat
        // always returns chat_archived and cannot fall through to duplicate.
        this.#assertActive(chatId);
        // File/image preparation can yield while another facade commits the same
        // caller-stable input. The durable winner (same chat/hash) determines the
        // result; otherwise keep the original bounded failure and write nothing.
        const winner = this.#persistedInputReceipt(chatId, input.inputId, requestHash);
        if (winner !== undefined) return winner;
        throw error;
      }
      // File/capability resolution yields; the chat may have been archived or
      // had its effective selection changed in the meantime. Recheck
      // synchronously before insert so neither a stale image result nor an
      // archived chat can gain a newly accepted input.
      const latest = this.#assertActive(chatId);
      // A concurrent submit may have persisted this caller-stable id while the
      // reads were in flight. The durable winner wins over any stale image or
      // role decision, so a late facade still returns duplicate/conflict.
      const raced = this.#store.getInput(input.inputId);
      if (raced) {
        if (raced.chatId !== chatId || raced.requestHash !== requestHash) {
          throw new ChatModuleError('input_conflict', 'The input id was already used.', 'input_conflict');
        }
        return {
          inputId: raced.inputId,
          chatId,
          status: 'duplicate',
          input: toInputView(raced)
        };
      }
      if (
        admittedSettings !== undefined &&
        JSON.stringify(latest.settings) !== JSON.stringify(admittedSettings)
      ) {
        throw new ChatModuleError(
          'invalid_request',
          'The chat selection changed while image capability was checked.',
          'attachment_image_unsupported'
        );
      }
      if (
        latest.roleId !== admissionRole.roleId ||
        this.#store.countRoleSwitches(chatId) !== admissionRole.roleSwitchCount
      ) {
        throw new ChatModuleError(
          'chat_busy',
          'The chat responsibilities changed while the input was prepared.',
          'role_switched'
        );
      }
      const inserted = this.#store.insertInput(
        {
          inputId: input.inputId,
          chatId,
          kind: input.kind,
          text,
          requestHash,
          now: this.#now()
        },
        refs,
        attachments,
        admissionRole
      );
      if (inserted === 'compaction_in_progress') {
        throw new ChatModuleError(
          'chat_busy',
          'Cannot submit inputs while context compaction is in progress.',
          'compaction_in_progress'
        );
      }
      if (inserted === 'role_changed') {
        throw new ChatModuleError(
          'chat_busy',
          'The chat responsibilities changed while the input was prepared.',
          'role_switched'
        );
      }
      row = inserted;
    } finally {
      this.#preparingInputs.delete(input.inputId);
    }
    await this.#appendRecord(chatId, 'input.submitted', {
      inputId: row.inputId,
      kind: row.kind,
      text: row.text,
      queueOrder: row.queueOrder,
      ...(row.attachments.length === 0
        ? {}
        : { attachmentIds: row.attachments.map((attachment) => attachment.attachmentId) })
    });
    this.#kick(chatId);
    if (
      input.kind === 'message' &&
      this.#store.isFirstMessageInput(chatId, row.inputId)
    ) {
      await this.#autoTitleFirstMessage(row);
    }
    return { inputId: row.inputId, chatId, status: 'accepted', input: toInputView(row) };
  }

  async #autoTitleFirstMessage(row: ChatInputRow): Promise<void> {
    if (this.#closed) return;
    const current = this.#store.getChat(row.chatId);
    if (current === undefined || current.status !== 'active') return;
    let roleName: string | undefined;
    try {
      const role = await this.#catalog.getRole({ roleId: current.roleId });
      this.#assertOpen();
      roleName = role.name;
    } catch {
      if (this.#closed) return;
    }
    if (current.titleSource === 'explicit' || !isDefaultChatTitle(current.title, roleName)) return;
    const title = deriveAutoChatTitle(row.text, row.projectRefs, row.attachments);
    if (title === '' || title === current.title) return;
    const record = this.#store.autoTitleChat({
      chatId: row.chatId,
      expectedTitle: current.title,
      title,
      now: this.#now()
    });
    if (record !== undefined && !this.#closed) {
      this.#publishRecord(record);
      const updated = this.#store.getChat(row.chatId);
      if (updated !== undefined) {
        this.#notifySummaryChanged(toChatSummary(updated), 'auto_initial_title');
      }
    }
  }

  #maybeUpdateTodoSummary(
    chatId: string,
    executionId: string,
    kind: string,
    data: Readonly<Record<string, unknown>>,
    occurredAt: string,
    currentRecordSequence: number
  ): void {
    if (kind !== 'tool.start' && kind !== 'tool.update' && kind !== 'terminal') return;
    if (kind === 'terminal') {
      if (typeof data.text === 'string') {
        const current = this.#store.getChat(chatId);
        if (current?.todoSummary?.source !== 'tool') {
          const markdown = extractMarkdownTodoSummary(data.text, occurredAt);
          if (markdown !== undefined) this.#store.setTodoSummary(chatId, markdown);
        }
      }
      this.#todoTrackers.delete(executionId);
      return;
    }
    let tracker = this.#todoTrackers.get(executionId);
    if (tracker === undefined) {
      tracker = createTodoToolTracker();
      // Rebuild the call-id correlation from durable records, stopping before
      // the event that is being applied now so a delta is never counted twice.
      for (const record of this.#store.executionToolRecords(chatId, executionId)) {
        if (record.sequence >= currentRecordSequence) break;
        tracker.ingest({ kind: record.kind, data: record.data }, record.createdAt);
      }
      this.#todoTrackers.set(executionId, tracker);
    }
    const summary = tracker.ingest({ kind, data }, occurredAt);
    if (summary !== undefined) this.#store.setTodoSummary(chatId, summary);
  }

  async runLocalCommand(
    chatId: string,
    request: ChatLocalCommandRequest
  ): Promise<ChatLocalCommandReceipt> {
    this.#assertOpen();
    assertUuid(chatId, 'chatId');
    assertUuid(request.commandId, 'commandId');
    if (typeof request.text !== 'string') {
      throw new ChatModuleError(
        'invalid_request',
        "'text' must be a string.",
        'invalid_request'
      );
    }
    const requestHash = hash({ action: 'local_command', text: request.text });
    const outcome = this.#store.completeLocalCommand({
      chatId,
      commandId: request.commandId,
      requestHash,
      build: ({ chat, current, pendingCount }) => {
        const parsed = parseLocalCommand(request.text);
        if (!parsed.ok) {
          throw new ChatModuleError(
            'invalid_request',
            parsed.reasonCode === 'local_command_invalid'
              ? 'The local command is invalid.'
              : 'The local command is not available.',
            parsed.reasonCode
          );
        }
        return {
          command: parsed.command,
          result:
            parsed.command === 'help'
              ? localCommandHelpResult()
              : this.#localCommandStatus(chat, current, pendingCount)
        };
      }
    });

    if (outcome.status === 'missing') {
      throw new ChatModuleError('chat_not_found', 'The chat was not found.', 'chat_not_found');
    }
    if (outcome.status === 'archived') {
      throw new ChatModuleError('chat_archived', 'Archived chats are read-only.', 'chat_archived');
    }
    if (outcome.status === 'existing') {
      if (
        outcome.control.chatId !== chatId ||
        outcome.control.kind !== 'local_command' ||
        outcome.control.requestHash !== requestHash
      ) {
        throw new ChatModuleError(
          'operation_conflict',
          'The command id was already used with a different operation.',
          'operation_conflict'
        );
      }
      const receipt = parseLocalCommandReceipt(outcome.control.receiptJson);
      if (
        receipt === undefined ||
        receipt.commandId !== request.commandId ||
        receipt.chatId !== chatId
      ) {
        throw new ChatModuleError(
          'operation_conflict',
          'The command receipt could not be verified.',
          'operation_conflict'
        );
      }
      return { ...receipt, status: 'duplicate' };
    }

    const data = outcome.record.data as Partial<ChatLocalCommandRecordData>;
    if (data.command !== 'help' && data.command !== 'status') {
      throw new ChatModuleError(
        'operation_conflict',
        'The command record could not be verified.',
        'operation_conflict'
      );
    }
    if (!this.#closed) this.#publishRecord(outcome.record);
    return {
      commandId: request.commandId,
      chatId,
      command: data.command,
      status: 'accepted',
      record: outcome.record
    };
  }

  async runShellCommand(
    chatId: string,
    request: ChatShellCommandRequest
  ): Promise<ChatShellCommandReceipt> {
    this.#assertOpen();
    assertUuid(chatId, 'chatId');
    assertUuid(request.commandId, 'commandId');
    if (typeof request.command !== 'string' || request.command.includes('\0')) {
      throw new ChatModuleError(
        'invalid_request',
        'The shell command is invalid.',
        'shell_command_invalid'
      );
    }
    const command = request.command.trim();
    if (command.length < 1 || command.length > 8192) {
      throw new ChatModuleError(
        'invalid_request',
        'The shell command is invalid.',
        'shell_command_invalid'
      );
    }
    let timeoutMs = 30_000;
    if (request.timeoutMs !== undefined) {
      if (typeof request.timeoutMs !== 'number' || !Number.isFinite(request.timeoutMs)) {
        throw new ChatModuleError(
          'invalid_request',
          'The shell command timeout is invalid.',
          'shell_command_invalid'
        );
      }
      timeoutMs = Math.min(Math.max(Math.trunc(request.timeoutMs), 500), 120_000);
    }
    const requestHash = hash({ action: 'shell_command', command });
    const existing = this.#store.getControl(request.commandId);
    if (existing !== undefined) {
      return this.#duplicateShellCommand(chatId, request.commandId, requestHash, existing);
    }
    const running = this.#runningShellCommands.get(request.commandId);
    if (running !== undefined) {
      if (running.chatId !== chatId || running.requestHash !== requestHash) {
        throw new ChatModuleError(
          'operation_conflict',
          'The command id is already running with a different operation.',
          'operation_conflict'
        );
      }
      const receipt = await running.promise;
      return { ...receipt, status: 'duplicate' };
    }
    const promise = this.#runShellCommandNow(chatId, request, command, timeoutMs, requestHash);
    this.#runningShellCommands.set(request.commandId, {
      chatId,
      requestHash,
      promise
    });
    try {
      return await promise;
    } finally {
      this.#runningShellCommands.delete(request.commandId);
    }
  }

  async #runShellCommandNow(
    chatId: string,
    request: ChatShellCommandRequest,
    command: string,
    timeoutMs: number,
    requestHash: string
  ): Promise<ChatShellCommandReceipt> {
    const chat = this.#store.getChat(chatId);
    if (chat === undefined) {
      throw new ChatModuleError('chat_not_found', 'The chat was not found.', 'chat_not_found');
    }
    if (chat.status === 'archived') {
      throw new ChatModuleError('chat_archived', 'Archived chats are read-only.', 'chat_archived');
    }
    if (chat.directory === undefined || chat.directory.trim() === '') {
      throw new ChatModuleError(
        'chat_not_runnable',
        'A bound workspace directory is required to run shell commands.',
        'workspace_directory_required'
      );
    }
    const authorized = authorizedProjectDirectory(chat.directory, this.#projectRootsNow());
    if (authorized === undefined) {
      if (canonicalProjectRoot(chat.directory) === undefined) {
        throw new ChatModuleError(
          'chat_not_runnable',
          'The bound workspace directory is unavailable.',
          'workspace_unavailable'
        );
      }
      throw new ChatModuleError(
        'invalid_request',
        'The bound workspace directory is not authorized.',
        'workspace_unauthorized'
      );
    }
    const canonicalDirectory = authorized.directory;
    const shell = this.#shellExecutable();
    const startedAt = Date.now();
    const result = await this.#executeShellCommand(shell, command, canonicalDirectory, timeoutMs);
    this.#assertOpen();

    const data: ChatShellCommandRecordData = {
      schema: 'sidera.chat-shell-command.v1',
      commandId: request.commandId,
      command,
      directory: canonicalDirectory,
      exitCode: result.exitCode,
      signal: result.signal,
      timedOut: result.timedOut,
      truncated: result.truncated,
      stdout: result.stdout,
      stderr: result.stderr,
      durationMs: Math.max(0, Date.now() - startedAt)
    };
    const outcome = this.#store.completeShellCommand({
      chatId,
      commandId: request.commandId,
      requestHash,
      data
    });
    if (outcome.status === 'missing') {
      throw new ChatModuleError('chat_not_found', 'The chat was not found.', 'chat_not_found');
    }
    if (outcome.status === 'archived') {
      throw new ChatModuleError('chat_archived', 'Archived chats are read-only.', 'chat_archived');
    }
    if (outcome.status === 'existing') {
      return this.#duplicateShellCommand(chatId, request.commandId, requestHash, outcome.control);
    }
    if (!this.#closed) this.#publishRecord(outcome.record);
    return { ...outcome.receipt, status: 'accepted' };
  }

  #duplicateShellCommand(
    chatId: string,
    commandId: string,
    requestHash: string,
    control: ChatControlRow
  ): ChatShellCommandReceipt {
    if (
      control.chatId !== chatId ||
      control.kind !== 'shell_command' ||
      control.requestHash !== requestHash
    ) {
      throw new ChatModuleError(
        'operation_conflict',
        'The command id was already used with a different operation.',
        'operation_conflict'
      );
    }
    const receipt = parseShellCommandReceipt(control.receiptJson);
    if (receipt === undefined || receipt.commandId !== commandId || receipt.chatId !== chatId) {
      throw new ChatModuleError(
        'operation_conflict',
        'The command receipt could not be verified.',
        'operation_conflict'
      );
    }
    return { ...receipt, status: 'duplicate' };
  }

  #shellExecutable(): string {
    const configured = process.env.SHELL;
    if (typeof configured === 'string' && path.isAbsolute(configured)) {
      try {
        if (statSync(configured).isFile()) return configured;
      } catch {
        // Fall through to the portable default.
      }
    }
    return '/bin/sh';
  }

  #terminateShellChild(child: ChildProcess): void {
    const pid = child.pid;
    if (pid === undefined) return;
    const kill = (signal: NodeJS.Signals): void => {
      try {
        process.kill(-pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          // The process already exited.
        }
      }
    };
    kill('SIGTERM');
    const timer = setTimeout(() => kill('SIGKILL'), 250);
    timer.unref?.();
  }

  #executeShellCommand(
    shell: string,
    command: string,
    directory: string,
    timeoutMs: number
  ): Promise<{
    readonly exitCode: number | null;
    readonly signal: string | null;
    readonly timedOut: boolean;
    readonly truncated: boolean;
    readonly stdout: string;
    readonly stderr: string;
  }> {
    return new Promise((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = spawn(shell, ['-c', command], {
          cwd: directory,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: process.env
        });
      } catch (error) {
        reject(
          new ChatModuleError(
            'chat_not_runnable',
            'The shell command could not be started.',
            'shell_command_failed'
          )
        );
        return;
      }
      this.#shellChildren.add(child);
      const maxBytes = 65_536;
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let truncated = false;
      let timedOut = false;
      let settled = false;
      const collect = (chunks: Buffer[], current: number, chunk: Buffer): number => {
        if (current >= maxBytes) {
          truncated = true;
          return current;
        }
        const remaining = maxBytes - current;
        if (chunk.length > remaining) {
          chunks.push(chunk.subarray(0, remaining));
          truncated = true;
          return maxBytes;
        }
        chunks.push(chunk);
        return current + chunk.length;
      };
      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutBytes = collect(stdout, stdoutBytes, chunk);
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrBytes = collect(stderr, stderrBytes, chunk);
      });
      const killTimer = setTimeout(() => {
        timedOut = true;
        this.#terminateShellChild(child);
      }, timeoutMs);
      killTimer.unref?.();
      const finish = (
        exitCode: number | null,
        signal: NodeJS.Signals | null,
        failure?: Error
      ): void => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        this.#shellChildren.delete(child);
        if (failure !== undefined && exitCode === null && !timedOut) {
          reject(
            new ChatModuleError(
              'chat_not_runnable',
              'The shell command could not be started.',
              'shell_command_failed'
            )
          );
          return;
        }
        resolve({
          exitCode,
          signal: signal ?? null,
          timedOut,
          truncated,
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: Buffer.concat(stderr).toString('utf8')
        });
      };
      child.on('error', (error) => finish(null, null, error));
      child.on('close', (code, signal) => finish(code, signal));
    });
  }

  async search(options: ChatSearchOptions): Promise<readonly ChatSearchHit[]> {
    this.#assertOpen();
    const query = typeof options.query === 'string' ? options.query.trim() : '';
    if (query === '') return [];
    const rawLimit = options.limit;
    const limit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit)
        ? Math.min(Math.max(Math.trunc(rawLimit), 1), 50)
        : 25;
    return this.#store.searchChats(query, limit);
  }

  #localCommandStatus(
    chat: ChatRow,
    current: ChatInputRow | undefined,
    pendingCount: number
  ): ChatLocalCommandStatusResult {
    const executionState =
      current !== undefined &&
      current.executionId !== undefined &&
      chat.currentExecutionId !== undefined &&
      current.executionId === chat.currentExecutionId &&
      chat.currentExecutionState !== undefined &&
      EXECUTION_STATES.has(chat.currentExecutionState)
        ? (chat.currentExecutionState as ChatSummary['currentExecutionState'])
        : undefined;
    return {
      command: 'status',
      directory: chat.directory ?? null,
      queuePaused: chat.queuePaused,
      pendingCount,
      current:
        current === undefined
          ? null
          : {
              kind: current.kind,
              status: current.status,
              ...(executionState === undefined ? {} : { executionState })
            },
      nativeSession: chat.nativeSessionRef === undefined ? 'none' : 'recorded',
      modelOverride: chat.settings.model !== undefined,
      thinkingOverride: chat.settings.thinking !== undefined
    };
  }

  async inputs(chatId: string, options: { afterOrder?: number; limit?: number } = {}): Promise<readonly ChatInputView[]> {
    this.#assertOpen();
    this.#chat(chatId);
    const after = Number.isInteger(options.afterOrder) && options.afterOrder! >= 0 ? options.afterOrder! : 0;
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 200);
    return this.#store.listInputs(chatId, after, limit).map(toInputView);
  }

  async readInput(chatId: string, inputId: string): Promise<ChatInputView> {
    this.#assertOpen();
    const row = this.#store.getInputInChat(chatId, inputId);
    if (row) return toInputView(row);
    if (this.#preparingInputs.get(inputId)?.chatId === chatId) {
      throw new ChatModuleError(
        'input_conflict',
        'The input is still being prepared.',
        'input_in_flight'
      );
    }
    throw new ChatModuleError('input_not_found', 'The input was not found.', 'input_not_found');
  }

  #projectRootsNow(): readonly string[] {
    const roots = new Set<string>();
    for (const root of this.#projectRoots) {
      if (canonicalProjectRoot(root) === root) roots.add(root);
    }
    for (const root of this.#additionalProjectRoots?.() ?? []) {
      if (canonicalProjectRoot(root) === root) roots.add(root);
    }
    if (
      this.#defaultWorkspaceRoot !== undefined &&
      canonicalProjectRoot(this.#defaultWorkspaceRoot) === this.#defaultWorkspaceRoot
    ) {
      roots.add(this.#defaultWorkspaceRoot);
    }
    return [...roots];
  }

  #authorizedProjectDirectory(chat: ChatRow): ReturnType<typeof authorizedProjectDirectory> {
    return authorizedProjectDirectory(
      chat.directory ?? this.#defaultWorkspaceDirectory,
      this.#projectRootsNow()
    );
  }

  async projectContext(chatId: string): Promise<ChatProjectContext> {
    this.#assertOpen();
    const chat = this.#chat(chatId);
    const authorized = this.#authorizedProjectDirectory(chat);
    return authorized === undefined
      ? { authorized: false, reasonCode: 'project_not_authorized' }
      : { authorized: true };
  }

  async directorySuggestions(chatId: string): Promise<ChatDirectorySuggestions> {
    this.#assertOpen();
    const chat = this.#chat(chatId);
    const empty: ChatDirectorySuggestions = {
      chatId: chat.chatId,
      scope: 'authorized-roots',
      suggestions: [],
      truncated: false
    };
    if (chat.status !== 'active' || !this.#showProjectRootsInComposer) return empty;
    const eligible: ChatDirectorySuggestions['suggestions'][number][] = [];
    const seen = new Set<string>();
    for (const root of this.#projectRoots) {
      if (root === this.#defaultWorkspaceRoot) continue;
      if (seen.has(root) || canonicalProjectRoot(root) !== root) continue;
      if (directorySuggestionText(root) === undefined) continue;
      seen.add(root);
      eligible.push({ path: root, label: path.basename(root) || root });
    }
    const suggestions = eligible.slice(0, 8);
    return {
      chatId: chat.chatId,
      scope: 'authorized-roots',
      suggestions,
      truncated: eligible.length > suggestions.length
    };
  }

  #attachmentRoot(): string {
    if (this.#attachmentsDirectory === undefined) {
      throw new ChatModuleError(
        'feature_unavailable',
        'Attachment storage is not configured.',
        'attachment_storage_unavailable'
      );
    }
    return this.#attachmentsDirectory;
  }

  #attachmentView(row: {
    readonly attachmentId: string;
    readonly chatId: string;
    readonly clientUploadId: string;
    readonly filename: string;
    readonly contentType: string;
    readonly sizeBytes: number;
    readonly sha256: string;
    readonly createdAt: string;
    readonly updatedAt: string;
  }): ChatAttachmentView {
    return {
      attachmentId: row.attachmentId,
      chatId: row.chatId,
      clientUploadId: row.clientUploadId,
      filename: row.filename,
      contentType: row.contentType,
      sizeBytes: row.sizeBytes,
      sha256: row.sha256,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt
    };
  }

  async stageAttachment(chatId: string, upload: ChatAttachmentUpload): Promise<ChatAttachmentView> {
    this.#assertOpen();
    assertUuid(chatId, 'chatId');
    assertUuid(upload.clientUploadId, 'clientUploadId');
    const chat = this.#chat(chatId);
    if (chat.status === 'archived') {
      throw new ChatModuleError('chat_archived', 'Archived chats cannot upload attachments.', 'chat_archived');
    }
    const filename = attachmentFilename(upload.filename);
    const contentType = attachmentContentType(upload.contentType);
    const root = this.#attachmentRoot();
    const key = `${chatId}:${upload.clientUploadId}`;
    this.#uploading.set(key, (this.#uploading.get(key) ?? 0) + 1);
    let tempPath: string | undefined;
    try {
      const received = await receiveAttachment(root, upload.body);
      tempPath = received.tempPath;
      this.#assertOpen();
      if (this.#chat(chatId).status === 'archived') {
        throw new ChatModuleError('chat_archived', 'Archived chats cannot upload attachments.', 'chat_archived');
      }
      const existing = this.#store.getAttachmentByUpload(chatId, upload.clientUploadId);
      if (existing !== undefined) {
        if (existing.sizeBytes === received.sizeBytes && existing.sha256 === received.sha256) {
          await removeTempFile(received.tempPath);
          tempPath = undefined;
          return this.#attachmentView(existing);
        }
        throw new ChatModuleError(
          'input_conflict',
          'The upload id was already used for different bytes.',
          'attachment_conflict'
        );
      }
      const attachmentId = this.#idFactory();
      const now = this.#now();
      await publishAttachment(root, chatId, attachmentId, received.tempPath);
      tempPath = undefined;
      try {
        this.#assertOpen();
        if (this.#chat(chatId).status === 'archived') {
          throw new ChatModuleError(
            'chat_archived',
            'Archived chats cannot upload attachments.',
            'chat_archived'
          );
        }
        const row = this.#store.insertAttachment({
          attachmentId,
          chatId,
          clientUploadId: upload.clientUploadId,
          filename,
          contentType,
          sizeBytes: received.sizeBytes,
          sha256: received.sha256,
          createdAt: now,
          updatedAt: now
        });
        return this.#attachmentView(row);
      } catch (error) {
        let raced: ChatAttachmentRow | undefined;
        if (!this.#closed) {
          try {
            raced = this.#store.getAttachmentByUpload(chatId, upload.clientUploadId);
          } catch {
            raced = undefined;
          }
        }
        await removeAttachmentFile(root, chatId, attachmentId);
        if (raced !== undefined) {
          if (
            raced.sizeBytes === received.sizeBytes &&
            raced.sha256 === received.sha256
          ) {
            return this.#attachmentView(raced);
          }
          throw new ChatModuleError(
            'input_conflict',
            'The upload id was already used for different bytes.',
            'attachment_conflict'
          );
        }
        throw error;
      }
    } finally {
      if (tempPath !== undefined) await removeTempFile(tempPath);
      const remaining = (this.#uploading.get(key) ?? 1) - 1;
      if (remaining <= 0) this.#uploading.delete(key);
      else this.#uploading.set(key, remaining);
    }
  }

  async readAttachment(chatId: string, clientUploadId: string): Promise<ChatAttachmentView> {
    this.#assertOpen();
    assertUuid(chatId, 'chatId');
    assertUuid(clientUploadId, 'clientUploadId');
    this.#chat(chatId);
    const row = this.#store.getAttachmentByUpload(chatId, clientUploadId);
    if (row !== undefined) return this.#attachmentView(row);
    if ((this.#uploading.get(`${chatId}:${clientUploadId}`) ?? 0) > 0) {
      throw new ChatModuleError('input_conflict', 'The attachment is still uploading.', 'attachment_in_flight');
    }
    throw new ChatModuleError('input_not_found', 'The attachment was not found.', 'attachment_not_found');
  }

  async editPending(
    chatId: string,
    inputId: string,
    request: ChatEditInputRequest
  ): Promise<ChatInputView> {
    this.#assertOpen();
    const chat = this.#chat(chatId);
    if (chat.status === 'archived') {
      throw new ChatModuleError('chat_archived', 'Archived chats are read-only.', 'chat_archived');
    }
    const existing = this.#store.getInputInChat(chatId, inputId);
    if (!existing) throw new ChatModuleError('input_not_found', 'The input was not found.', 'input_not_found');
    if (existing.status !== 'pending') {
      throw new ChatModuleError('input_not_editable', 'Only a pending input can be edited.', 'input_not_editable');
    }
    if (existing.revision !== request.expectedRevision) {
      throw new ChatModuleError('revision_conflict', 'Input revision changed.', 'revision_conflict');
    }
    if (existing.kind === 'directory_command') {
      if (
        (request.projectRefs !== undefined && request.projectRefs.length > 0) ||
        (request.attachmentIds !== undefined && request.attachmentIds.length > 0)
      ) {
        throw new ChatModuleError(
          'invalid_request',
          'Directory commands cannot carry attachments or project files.',
          'project_ref_invalid'
        );
      }
      if (typeof request.text !== 'string') {
        throw new ChatModuleError('invalid_request', "'text' must be a string.", 'invalid_request');
      }
      const parsed = parseDirectoryCommand(request.text);
      if (!parsed.ok) {
        throw new ChatModuleError(
          'invalid_request',
          parsed.reasonCode === 'directory_command_missing_path'
            ? 'A directory command requires one path.'
            : 'The directory command is malformed.',
          parsed.reasonCode
        );
      }
      const row = this.#store.editDirectoryCommand(
        chatId,
        inputId,
        request.expectedRevision,
        request.text
      );
      if (row === undefined) {
        throw new ChatModuleError(
          'input_not_editable',
          'Only a pending directory command can be edited.',
          'input_not_editable'
        );
      }
      await this.#appendRecord(chatId, 'input.edited', {
        inputId,
        revision: row.revision,
        text: row.text
      });
      return toInputView(row);
    }
    const selections =
      request.projectRefs === undefined ? undefined : normalizeProjectRefs(request.projectRefs);
    let refs: Awaited<ReturnType<typeof resolveProjectRefs>> | undefined;
    if (selections !== undefined && selections.length > 0) {
      const authorized = this.#authorizedProjectDirectory(chat);
      if (!authorized) {
        throw new ChatModuleError(
          'invalid_request',
          'This chat cannot read project files; no authorized project root contains its directory.',
          'project_not_authorized'
        );
      }
      refs = await resolveProjectRefs(
        authorized.directory,
        authorized.rootDirectory,
        selections,
        this.#now()
      );
    } else if (selections !== undefined) {
      refs = [];
    }
    const attachmentSelections =
      request.attachmentIds === undefined
        ? undefined
        : normalizeAttachmentIds(request.attachmentIds);
    let attachments: ChatInputAttachmentRow[] | undefined;
    if (attachmentSelections !== undefined) {
      attachments = [];
      if (attachmentSelections.length > 0) {
        const root = this.#attachmentRoot();
        const effectiveRefsForRead = refs ?? existing.projectRefs;
        let remaining = Math.max(
          0,
          256 * 1024 -
            effectiveRefsForRead.reduce((total, ref) => total + ref.snapshotBytes, 0)
        );
        let imageBytes = 0;
        for (const attachmentId of attachmentSelections) {
          this.#assertActive(chatId);
          const attachment = this.#store.getAttachment(attachmentId);
          if (attachment === undefined || attachment.chatId !== chatId) {
            throw new ChatModuleError(
              'invalid_request',
              'An attachment is not available in this chat.',
              'attachment_unavailable'
            );
          }
          if (isTextAttachment(attachment)) {
            const row = await readAttachmentText(root, attachment, remaining);
            remaining -= Buffer.byteLength(row.snapshotText, 'utf8');
            attachments.push(row);
          } else if (isImageAttachment(attachment)) {
            await readAttachmentImage(root, attachment, MAX_INPUT_IMAGE_BYTES - imageBytes);
            imageBytes += attachment.sizeBytes;
            attachments.push({ ...attachment, snapshotText: '' });
          } else {
            throw new ChatModuleError(
              'invalid_request',
              `Attachment '${attachment.filename}' is not supported for delivery.`,
              'attachment_unsupported'
            );
          }
        }
      }
    }
    const effectiveRefs = refs ?? existing.projectRefs;
    const effectiveAttachments = attachments ?? existing.attachments;
    const text =
      effectiveRefs.length > 0 || effectiveAttachments.length > 0
        ? request.text
        : assertText(request.text, 'text');
    if (effectiveRefs.length > 0 || effectiveAttachments.length > 0) {
      assertInputBudgets(text, effectiveRefs, effectiveAttachments);
    }
    this.#assertActive(chatId);
    const admittedSettings = await this.#assertImageAdmission(chat, effectiveAttachments);
    const latest = this.#assertActive(chatId);
    if (
      admittedSettings !== undefined &&
      JSON.stringify(latest.settings) !== JSON.stringify(admittedSettings)
    ) {
      throw new ChatModuleError(
        'invalid_request',
        'The chat selection changed while image capability was checked.',
        'attachment_image_unsupported'
      );
    }
    const row = this.#store.editInput(
      chatId,
      inputId,
      request.expectedRevision,
      text,
      refs,
      attachments
    );
    if (!row) throw new ChatModuleError('input_not_editable', 'Only a pending input can be edited.', 'input_not_editable');
    await this.#appendRecord(chatId, 'input.edited', {
      inputId,
      revision: row.revision,
      text: row.text
    });
    return toInputView(row);
  }

  async withdraw(
    chatId: string,
    inputId: string,
    request: { expectedRevision: number }
  ): Promise<ChatInputView> {
    this.#assertOpen();
    const chat = this.#chat(chatId);
    if (chat.status === 'archived') {
      throw new ChatModuleError('chat_archived', 'Archived chats are read-only.', 'chat_archived');
    }
    const existing = this.#store.getInputInChat(chatId, inputId);
    if (!existing) throw new ChatModuleError('input_not_found', 'The input was not found.', 'input_not_found');
    if (existing.status !== 'pending') {
      throw new ChatModuleError('input_not_editable', 'Only a pending input can be withdrawn.', 'input_not_editable');
    }
    if (existing.revision !== request.expectedRevision) {
      throw new ChatModuleError('revision_conflict', 'Input revision changed.', 'revision_conflict');
    }
    const row =
      existing.kind === 'directory_command'
        ? this.#store.withdrawDirectoryCommand(
            chatId,
            inputId,
            request.expectedRevision
          )
        : this.#store.withdrawInput(chatId, inputId, request.expectedRevision);
    if (!row) throw new ChatModuleError('input_not_editable', 'Only a pending input can be withdrawn.', 'input_not_editable');
    await this.#appendRecord(chatId, 'input.withdrawn', { inputId, revision: row.revision });
    this.#kick(chatId);
    return toInputView(row);
  }

  async retry(
    chatId: string,
    inputId: string,
    request: { inputId: string }
  ): Promise<ChatInputReceipt> {
    this.#assertOpen();
    const chat = this.#chat(chatId);
    if (chat.status === 'archived') {
      throw new ChatModuleError('chat_archived', 'Archived chats are read-only.', 'chat_archived');
    }
    const original = this.#store.getInputInChat(chatId, inputId);
    if (!original) throw new ChatModuleError('input_not_found', 'The input was not found.', 'input_not_found');
    if (!['failed', 'rejected'].includes(original.status)) {
      throw new ChatModuleError('input_conflict', 'Only a definitively failed input can be retried.', 'input_not_retryable');
    }
    if (original.kind === 'directory_command') {
      const parsed = parseDirectoryCommand(original.text);
      if (!parsed.ok) {
        throw new ChatModuleError(
          'input_conflict',
          'The original directory command is no longer valid.',
          'directory_command_invalid'
        );
      }
    }
    assertUuid(request.inputId, 'inputId');
    if (this.#store.getInput(request.inputId)) {
      throw new ChatModuleError('input_conflict', 'The retry input id was already used.', 'input_conflict');
    }
    assertInputBudgets(original.text, original.projectRefs, original.attachments);
    const row = this.#store.insertInput(
      {
        inputId: request.inputId,
        chatId,
        kind: original.kind,
        text: original.text,
        attemptOfInputId: original.inputId,
        requestHash: hash({
          kind: original.kind,
          text: original.text,
          retryOf: original.inputId,
          ...(original.projectRefs.length === 0
            ? {}
            : { projectRefs: original.projectRefs.map(selectionOf) }),
          ...(original.attachments.length === 0
            ? {}
            : {
                attachmentIds: original.attachments.map(
                  (attachment) => attachment.attachmentId
                )
              })
        }),
        now: this.#now()
      },
      original.projectRefs,
      original.attachments
    );
    if (row === 'compaction_in_progress') {
      throw new ChatModuleError(
        'chat_busy',
        'Cannot submit inputs while context compaction is in progress.',
        'compaction_in_progress'
      );
    }
    if (row === 'role_changed') {
      throw new ChatModuleError(
        'chat_busy',
        'The chat responsibilities changed before the retry was accepted.',
        'role_switched'
      );
    }
    await this.#appendRecord(chatId, 'input.retry', {
      inputId: row.inputId,
      attemptOfInputId: original.inputId
    });
    this.#kick(chatId);
    return { inputId: row.inputId, chatId, status: 'accepted', input: toInputView(row) };
  }

  async stop(chatId: string, request: ChatStopRequest): Promise<ChatStopReceipt> {
    this.#assertOpen();
    assertUuid(request.operationId, 'operationId');
    const chat = this.#chat(chatId);
    if (chat.status === 'archived') {
      throw new ChatModuleError('chat_archived', 'Archived chats are read-only.', 'chat_archived');
    }
    const existing = this.#store.getControl(request.operationId);
    if (existing) {
      if (
        existing.chatId !== chatId ||
        existing.kind !== 'stop' ||
        existing.requestHash !== 'stop'
      ) {
        throw new ChatModuleError('operation_conflict', 'The stop operation id was already used.', 'operation_conflict');
      }
      if (existing.status === 'stopped' || existing.status === 'failed') {
        return this.#stopReceipt(existing);
      }
      const wait = this.#ensureStopControl(existing);
      const closed = await this.#closedFirst(wait);
      return this.#stopReceipt(
        closed || this.#closed ? existing : this.#store.getControl(request.operationId) ?? existing
      );
    }
    if (this.#store.findControl(chatId, 'stop', 'accepted')) {
      const winner = this.#store.getControl(request.operationId);
      if (winner) {
        if (
          winner.chatId !== chatId ||
          winner.kind !== 'stop' ||
          winner.requestHash !== 'stop'
        ) {
          throw new ChatModuleError(
            'operation_conflict',
            'The stop operation id was already used.',
            'operation_conflict'
          );
        }
        const wait = this.#ensureStopControl(winner);
        const closed = await this.#closedFirst(wait);
        return this.#stopReceipt(
          closed || this.#closed ? winner : this.#store.getControl(request.operationId) ?? winner
        );
      }
      throw new ChatModuleError('operation_conflict', 'A stop is already being processed.', 'operation_conflict');
    }
    const initial: ChatStopReceipt = {
      operationId: request.operationId,
      chatId,
      status: 'accepted',
      reasonCode: 'stop_requested'
    };
    const began = this.#store.beginStop({
      operationId: request.operationId,
      chatId,
      requestHash: 'stop',
      receipt: { ...initial },
      ...(chat.currentInputId === undefined ? {} : { targetInputId: chat.currentInputId }),
      ...(chat.currentExecutionId === undefined
        ? {}
        : { targetExecutionId: chat.currentExecutionId })
    });
    if (!began) {
      const raced = this.#store.getControl(request.operationId);
      if (raced) {
        if (
          raced.chatId !== chatId ||
          raced.kind !== 'stop' ||
          raced.requestHash !== 'stop'
        ) {
          throw new ChatModuleError(
            'operation_conflict',
            'The stop operation id was already used.',
            'operation_conflict'
          );
        }
        const wait = this.#ensureStopControl(raced);
        const closed = await this.#closedFirst(wait);
        return this.#stopReceipt(
          closed || this.#closed ? raced : this.#store.getControl(request.operationId) ?? raced
        );
      }
      throw new ChatModuleError('operation_conflict', 'The stop operation could not be persisted.', 'operation_conflict');
    }
    const control = this.#store.getControl(request.operationId)!;
    await this.#appendRecord(chatId, 'queue.paused', {
      operationId: request.operationId,
      reasonCode: 'user_stop'
    });
    if (this.#closed) return this.#stopReceipt(control);
    const wait = this.#ensureStopControl(control);
    const closed = await this.#closedFirst(wait);
    return this.#stopReceipt(
      closed || this.#closed ? control : this.#store.getControl(request.operationId) ?? control
    );
  }

  async interruptAndSend(
    chatId: string,
    inputId: string,
    request: ChatInterruptAndSendRequest
  ): Promise<ChatInterruptAndSendReceipt> {
    this.#assertOpen();
    assertUuid(chatId, 'chatId');
    assertUuid(inputId, 'inputId');
    assertUuid(request.operationId, 'operationId');
    assertUuid(request.expectedCurrentInputId, 'expectedCurrentInputId');
    const chat = this.#chat(chatId);
    if (chat.status === 'archived') {
      throw new ChatModuleError('chat_archived', 'Archived chats are read-only.', 'chat_archived');
    }
    const requestHash = priorityRequestHash(inputId, request.expectedCurrentInputId);
    const existing = this.#store.getControl(request.operationId);
    if (existing !== undefined) {
      this.#assertPriorityControl(existing, chatId, inputId, request.expectedCurrentInputId, requestHash);
      if (existing.status === 'stopped' || existing.status === 'failed') {
        return this.#interruptAndSendReceipt(existing);
      }
      const captured = this.#interruptAndSendReceipt(existing);
      const wait = this.#ensureStopControl(existing);
      const closed = await this.#closedFirst(wait);
      if (closed || this.#closed) return captured;
      return this.#interruptAndSendReceipt(
        this.#store.getControl(request.operationId) ?? existing
      );
    }
    const began = this.#store.beginInterruptAndSend({
      operationId: request.operationId,
      chatId,
      inputId,
      expectedCurrentInputId: request.expectedCurrentInputId,
      requestHash
    });
    if (began === 'operation_exists') {
      const raced = this.#store.getControl(request.operationId);
      if (raced === undefined) {
        throw new ChatModuleError(
          'operation_conflict',
          'The interrupt-and-send operation could not be persisted.',
          'operation_conflict'
        );
      }
      this.#assertPriorityControl(raced, chatId, inputId, request.expectedCurrentInputId, requestHash);
      if (raced.status === 'stopped' || raced.status === 'failed') {
        return this.#interruptAndSendReceipt(raced);
      }
      const captured = this.#interruptAndSendReceipt(raced);
      const wait = this.#ensureStopControl(raced);
      const closed = await this.#closedFirst(wait);
      if (closed || this.#closed) return captured;
      return this.#interruptAndSendReceipt(
        this.#store.getControl(request.operationId) ?? raced
      );
    }
    if (began !== 'inserted') {
      this.#throwInterruptAndSendAdmission(began);
    }
    const control = this.#store.getControl(request.operationId)!;
    const captured = this.#interruptAndSendReceipt(control);
    const receipt = parsePriorityControlReceipt(control.receiptJson);
    await this.#appendRecord(chatId, 'queue.paused', {
      operationId: request.operationId,
      inputId,
      reasonCode: 'interrupt_and_send'
    });
    await this.#appendRecord(chatId, 'input.priority', {
      inputId,
      operationId: request.operationId,
      priority: receipt?.priority ?? 'selected'
    });
    if (this.#closed) return captured;
    const wait = this.#ensureStopControl(control);
    const closed = await this.#closedFirst(wait);
    if (closed || this.#closed) return captured;
    await this.#settlePriority(chatId);
    if (this.#closed) return captured;
    return this.#interruptAndSendReceipt(
      this.#store.getControl(request.operationId) ?? control
    );
  }

  #assertPriorityControl(
    control: import('./store.js').ChatControlRow,
    chatId: string,
    inputId: string,
    expectedCurrentInputId: string,
    requestHash: string
  ): void {
    const receipt = parsePriorityControlReceipt(control.receiptJson);
    if (
      control.chatId !== chatId ||
      control.kind !== 'stop' ||
      control.requestHash !== requestHash ||
      receipt === undefined ||
      receipt.inputId !== inputId ||
      receipt.expectedCurrentInputId !== expectedCurrentInputId
    ) {
      throw new ChatModuleError(
        'operation_conflict',
        'The interrupt-and-send operation id was already used with a different target.',
        'operation_conflict'
      );
    }
  }

  #throwInterruptAndSendAdmission(status: string): never {
    switch (status) {
      case 'target_changed':
        throw new ChatModuleError(
          'chat_busy',
          'The expected current input is no longer active.',
          'interrupt_target_changed'
        );
      case 'chat_not_running':
        throw new ChatModuleError(
          'chat_busy',
          'The chat has no active input to interrupt.',
          'chat_not_running'
        );
      case 'input_not_found':
        throw new ChatModuleError('input_not_found', 'The input was not found.', 'input_not_found');
      case 'input_not_message':
        throw new ChatModuleError(
          'input_not_editable',
          'Only a pending message can be promoted.',
          'directory_command_not_prioritizable'
        );
      case 'input_not_pending':
        throw new ChatModuleError(
          'input_not_editable',
          'Only a pending message can be promoted.',
          'input_not_editable'
        );
      case 'priority_in_progress':
        throw new ChatModuleError(
          'operation_conflict',
          'A priority operation is already active.',
          'priority_in_progress'
        );
      case 'stop_in_progress':
        throw new ChatModuleError(
          'operation_conflict',
          'A stop is already being processed.',
          'stop_in_progress'
        );
      case 'queue_paused':
        throw new ChatModuleError(
          'chat_busy',
          'The queue is independently paused.',
          'queue_paused'
        );
      default:
        throw new ChatModuleError(
          'operation_conflict',
          'The interrupt-and-send operation could not be persisted.',
          'operation_conflict'
        );
    }
  }

  #interruptAndSendReceipt(
    control: import('./store.js').ChatControlRow
  ): ChatInterruptAndSendReceipt {
    const receipt = parsePriorityControlReceipt(control.receiptJson);
    if (receipt === undefined) {
      throw new ChatModuleError(
        'operation_conflict',
        'The interrupt-and-send control has no receipt.',
        'operation_conflict'
      );
    }
    const input = this.#store.getInputInChat(control.chatId, receipt.inputId);
    if (input === undefined) {
      throw new ChatModuleError('input_not_found', 'The input was not found.', 'input_not_found');
    }
    return {
      operationId: control.operationId,
      chatId: control.chatId,
      inputId: input.inputId,
      stop: {
        operationId: control.operationId,
        chatId: control.chatId,
        status: control.status as ChatStopReceipt['status'],
        ...(receipt.reasonCode === undefined ? {} : { reasonCode: receipt.reasonCode })
      },
      input: toInputView(input),
      priority: this.#priorityState(control, receipt, input)
    };
  }

  #priorityState(
    control: import('./store.js').ChatControlRow,
    receipt: import('./store.js').ChatPriorityControlReceipt,
    input: ChatInputRow
  ): ChatPriorityState {
    if (receipt.priority === 'consumed' || receipt.priority === 'cancelled') {
      return receipt.priority;
    }
    if (input.priorityOperationId === control.operationId) {
      return this.#store.hasBlockingDirectoryBefore(control.chatId, input.queueOrder)
        ? 'waiting_directory'
        : 'selected';
    }
    return receipt.priority;
  }

  async #settlePriority(chatId: string): Promise<boolean> {
    if (this.#closed) return false;
    const operationId = this.#store.activePriorityOperationId(chatId);
    if (operationId === undefined) return false;
    const control = this.#store.getControl(operationId);
    const receipt = parsePriorityControlReceipt(control?.receiptJson);
    if (control === undefined || receipt === undefined) {
      const input = this.#store.priorityInput(operationId);
      if (input !== undefined) {
        this.#store.cancelPriorityForInput(chatId, input.inputId, 'priority_control_missing');
        await this.#appendRecord(chatId, 'queue.priority_cancelled', {
          inputId: input.inputId,
          operationId,
          reasonCode: 'priority_control_missing'
        });
      }
      return false;
    }
    if (control.status === 'accepted') return false;
    if (control.status === 'unknown') return false;
    if (control.status === 'failed') {
      await this.#cancelPriority(control, 'stop_failed');
      return false;
    }
    if (control.status !== 'stopped') return false;
    const target =
      control.targetInputId === undefined
        ? undefined
        : this.#store.getInputInChat(chatId, control.targetInputId);
    const chat = this.#store.getChat(chatId);
    if (
      chat?.currentInputId !== undefined &&
      chat.currentInputId !== target?.inputId
    ) {
      return false;
    }
    if (
      chat !== undefined &&
      target !== undefined &&
      chat.currentInputId === target.inputId &&
      control.targetExecutionId !== undefined &&
      chat.currentExecutionId === control.targetExecutionId
    ) {
      return false;
    }
    const noCurrent =
      chat !== undefined &&
      chat.currentInputId === undefined &&
      chat.currentExecutionId === undefined;
    const interrupted =
      target?.kind === 'message' && target.status === 'interrupted';
    const directoryCommitted =
      target?.kind === 'directory_command' && target.status === 'succeeded';
    const targetBusy =
      receipt.priorityReleaseReason === 'target_start_busy' &&
      target?.status === 'pending';
    if (
      target !== undefined &&
      target.status !== 'pending' &&
      target.status !== 'rejected' &&
      target.status !== 'succeeded' &&
      target.status !== 'failed' &&
      target.status !== 'interrupted'
    ) {
      return false;
    }
    if (
      (receipt.priority === 'selected' || receipt.priority === 'waiting_directory') &&
      (receipt.priorityReason === 'execution_interrupted' ||
        receipt.priorityReason === 'directory_committed' ||
        receipt.priorityReason === 'target_start_busy')
    ) {
      return false;
    }
    if (noCurrent && (interrupted || directoryCommitted || targetBusy)) {
      const reasonCode = interrupted
        ? 'execution_interrupted'
        : directoryCommitted
          ? 'directory_committed'
          : 'target_start_busy';
      if (this.#store.releasePriority(operationId, reasonCode)) {
        await this.#appendRecord(chatId, 'queue.priority_ready', {
          inputId: receipt.inputId,
          operationId,
          reasonCode
        });
        this.#ensureLoop();
        return true;
      }
    }
    const cancelReason = interrupted
      ? 'execution_interrupted'
      : target === undefined
        ? 'target_missing'
        : target.kind === 'directory_command' && target.status === 'rejected'
          ? 'directory_refused'
          : target.status === 'unknown'
            ? 'target_unknown'
            : target.status === 'failed'
              ? 'execution_failed'
              : 'execution_terminal';
    await this.#cancelPriority(control, cancelReason);
    return false;
  }

  async #cancelPriority(
    control: import('./store.js').ChatControlRow,
    reasonCode: string
  ): Promise<void> {
    if (this.#closed) return;
    const inputId = this.#store.cancelPriorityForOperation(control.operationId, reasonCode);
    if (inputId === undefined) return;
    await this.#appendRecord(control.chatId, 'queue.priority_cancelled', {
      inputId,
      operationId: control.operationId,
      reasonCode
    });
  }

  async #ensureStopControl(control: import('./store.js').ChatControlRow): Promise<void> {
    if (control.status !== 'accepted') return;
    const chat = this.#store.getChat(control.chatId);
    if (!chat) return;
    let targetExecutionId = control.targetExecutionId;
    if (control.targetInputId !== undefined) {
      if (chat.currentInputId !== control.targetInputId) {
        const target = this.#store.getInputInChat(control.chatId, control.targetInputId);
        if (
          target !== undefined &&
          (target.executionId === undefined
            ? target.kind === 'directory_command'
              ? ['succeeded', 'rejected', 'failed', 'interrupted'].includes(target.status)
              : target.status === 'rejected' && target.operationId === undefined
            : ['succeeded', 'failed', 'interrupted'].includes(target.status))
        ) {
          const terminalWithExecution =
            target.executionId !== undefined &&
            ['succeeded', 'failed', 'interrupted'].includes(target.status);
          const receipt: Record<string, unknown> = {
            operationId: control.operationId,
            chatId: control.chatId,
            status: 'stopped',
            reasonCode: terminalWithExecution ? 'execution_terminal' : 'target_not_started',
            ...(target.kind === 'directory_command' && target.status === 'succeeded'
              ? { priorityReleaseReason: 'directory_committed' }
              : {})
          };
          this.#store.updateControlUnlessTerminal(control.operationId, 'stopped', receipt);
          await this.#settlePriority(control.chatId);
        }
        return;
      }
      if (targetExecutionId === undefined && chat.currentExecutionId !== undefined) {
        const targetInput = this.#store.getInputInChat(control.chatId, control.targetInputId);
        if (targetInput?.kind !== 'directory_command') {
          this.#store.setControlTargetExecution(control.operationId, chat.currentExecutionId);
          targetExecutionId = chat.currentExecutionId;
        }
      }
    }
    if (targetExecutionId === undefined) {
      if (chat.currentInputId === undefined && chat.currentExecutionId === undefined) {
        const receipt: ChatStopReceipt = {
          operationId: control.operationId,
          chatId: control.chatId,
          status: 'stopped',
          reasonCode: 'queue_paused'
        };
        this.#store.updateControlUnlessTerminal(control.operationId, receipt.status, { ...receipt });
        await this.#settlePriority(control.chatId);
        return;
      }
      if (chat.currentInputId !== undefined && chat.currentExecutionId === undefined) {
        const targetInput = this.#store.getInputInChat(chat.chatId, chat.currentInputId);
        if (
          targetInput !== undefined &&
          targetInput.kind === 'message' &&
          targetInput.status === 'preparing' &&
          targetInput.operationId !== undefined &&
          this.#inFlightStarts.has(targetInput.operationId) &&
          !this.#preStartInterrupting.has(targetInput.operationId)
        ) {
          const abortTask = this.#abortInFlightStart(control.operationId, targetInput.operationId);
          this.#track(abortTask, chat.chatId);
          let timer: ReturnType<typeof setTimeout> | undefined;
          const boundedWait = new Promise<void>((resolve) => {
            timer = setTimeout(resolve, PRE_START_STOP_WAIT_MS);
            timer.unref?.();
          });
          try {
            await Promise.race([this.#closedFirst(abortTask), boundedWait]);
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
        }
      }
      return;
    }
    if (chat.currentExecutionId !== targetExecutionId || control.interruptSent) return;
    if (this.#interrupting.has(control.operationId)) return;
    this.#interrupting.add(control.operationId);
    try {
      const receipt = await this.#interrupt(chat, control.operationId);
      if (this.#closed) return;
      this.#store.markControlInterruptResult(control.operationId, receipt);
      if (receipt.status === 'stopped') {
        // Runtime is terminal, but Chat must first persist the event tail. Give
        // this exact target one new bounded observation chance even if a
        // previous unknown result had stopped scheduling it.
        const current = this.#store.getChat(chat.chatId);
        if (
          current?.currentExecutionId === targetExecutionId &&
          current.currentInputId !== undefined &&
          (control.targetInputId === undefined ||
            control.targetInputId === current.currentInputId)
        ) {
          this.#store.allowNextRecoveryObservation(
            chat.chatId,
            current.currentInputId,
            targetExecutionId
          );
          if (this.#startupUnknown.has(targetExecutionId)) {
            this.#startupTailAllowance.add(targetExecutionId);
            this.#startupStopFailureReported.delete(targetExecutionId);
          }
          this.#ensureLoop();
        }
        return;
      }
      await this.#appendRecord(chat.chatId, 'stop.result', { ...receipt });
      if (this.#closed) return;
      await this.#settlePriority(control.chatId);
    } finally {
      this.#interrupting.delete(control.operationId);
    }
  }

  /** Chat ownership/current-target guard and durable reservation; no dispatch. */
  async replyApproval(
    chatId: string,
    requestId: string,
    request: ChatApprovalReplyRequest
  ): Promise<ChatApprovalReplyReceipt> {
    this.#assertOpen();
    assertUuid(chatId, 'chatId');
    assertUuid(request.operationId, 'operationId');
    assertUuid(request.executionId, 'executionId');
    assertUuid(request.expectedCurrentInputId, 'expectedCurrentInputId');
    if (typeof requestId !== 'string' || requestId.trim() === '') {
      throw new ChatModuleError(
        'invalid_request',
        "'requestId' must be a non-empty string.",
        'invalid_request'
      );
    }
    // The HTTP boundary forwards 'always' only so this stable refusal runs
    // before any reservation or Runtime call.
    const decision = request.decision as string;
    if (decision === 'always') {
      throw new ChatModuleError(
        'input_conflict',
        'Always grants are not available on this approval path.',
        'approval_always_unavailable'
      );
    }
    if (decision !== 'once' && decision !== 'reject') {
      throw new ChatModuleError(
        'invalid_request',
        "'decision' must be once or reject.",
        'invalid_request'
      );
    }
    const requestHash = approvalRequestHash({
      chatId,
      inputId: request.expectedCurrentInputId,
      executionId: request.executionId,
      requestId,
      operationId: request.operationId,
      decision
    });
    const begun = this.#store.beginApprovalReply({
      operationId: request.operationId,
      chatId,
      inputId: request.expectedCurrentInputId,
      executionId: request.executionId,
      requestId,
      decision,
      requestHash
    });
    if (begun.status === 'not_current') {
      throw new ChatModuleError(
        'input_conflict',
        'The approval target is not the current input and execution.',
        'approval_not_current'
      );
    }
    if (begun.status === 'archived') {
      throw approvalError('chat_archived');
    }
    if (begun.status === 'terminal') {
      throw approvalError('execution_terminal');
    }
    if (begun.status === 'not_found') {
      throw approvalError('approval_not_found');
    }
    if (begun.status === 'conflict') {
      throw approvalError('approval_reply_conflict');
    }
    if (begun.status === 'rejected') {
      throw approvalError(begun.reasonCode);
    }
    if (begun.status === 'replay') return begun.receipt;

    const captured = begun.receipt;
    let rejection: { readonly error: unknown } | undefined;
    let started: Promise<void>;
    try {
      started = this.#runtime.replyApproval(captured.executionId, {
        operationId: captured.operationId,
        requestId: captured.requestId,
        decision: captured.decision
      });
    } catch (error) {
      rejection = { error };
      started = Promise.resolve();
    }
    const wait = started.then(
      () => undefined,
      (error) => {
        rejection = { error };
      }
    );
    const closed = await this.#closedFirst(wait);
    if (closed || this.#closed) return captured;
    if (rejection !== undefined) {
      const rawReason = errorReason(rejection.error, 'approval_reply_unknown');
      if (DEFINITIVE_APPROVAL_REFUSALS.has(rawReason)) {
        this.#store.completeApprovalReply(captured.operationId, 'rejected', rawReason);
        throw approvalError(rawReason);
      }
      const reasonCode = UNKNOWN_APPROVAL_REASONS.has(rawReason)
        ? rawReason
        : 'approval_reply_unknown';
      this.#store.completeApprovalReply(captured.operationId, 'unknown', reasonCode);
      return { ...captured, status: 'unknown', reasonCode };
    }
    const completed = this.#store.completeApprovalReply(
      captured.operationId,
      'accepted'
    );
    return completed ?? captured;
  }

  async resumeQueue(chatId: string): Promise<{ chatId: string; queuePaused: false; revision: number }> {
    this.#assertOpen();
    const chat = this.#chat(chatId);
    if (chat.status === 'archived') {
      throw new ChatModuleError('chat_archived', 'Archived chats are read-only.', 'chat_archived');
    }
    const restart = this.#store.latestContextRestart(chatId);
    let row: ChatRow | undefined;
    let cancelled: readonly string[] = [];
    if (chat.queuePaused && chat.nativeSessionRef === undefined && restart !== undefined) {
      row = this.#store.resumeAfterContextRestart(chatId);
      if (row === undefined) {
        throw new ChatModuleError(
          'queue_paused',
          'Submit the next explicit message before resuming a restarted context.',
          'context_restart_awaiting_input'
        );
      }
    } else {
      cancelled = this.#store.cancelAllPriorities(chatId, 'manual_resume');
      row = this.#store.setQueuePaused(chatId, false);
      if (!row) throw new ChatModuleError('chat_not_found', 'The chat was not found.');
    }
    if (chat.currentExecutionId !== undefined || chat.currentInputId !== undefined) {
      this.#store.setResumeCurrentExecution(chatId, true);
    }
    this.#store.clearStopOperation(chatId);
    this.#store.resetBusyAttempts(chatId);
    if (cancelled.length > 0) {
      await this.#appendRecord(chatId, 'queue.priority_cancelled', {
        inputIds: cancelled,
        reasonCode: 'manual_resume'
      });
    }
    await this.#appendRecord(chatId, 'queue.resumed', { revision: row.revision });
    if (this.#closed) return { chatId, queuePaused: false, revision: row.revision };
    this.#kick(chatId);
    return { chatId, queuePaused: false, revision: this.#store.getChat(chatId)!.revision };
  }

  async updateSettings(chatId: string, request: ChatSettingsUpdate): Promise<ChatSummary> {
    this.#assertOpen();
    assertUuid(chatId, 'chatId');
    assertValidPermissionMode(request.permissionMode, true);
    const chat = this.#chat(chatId);
    if (chat.status === 'archived') {
      throw new ChatModuleError('chat_archived', 'Archived chats are read-only.', 'chat_archived');
    }
    const settings = mergeSettings(chat.settings, request);
    const row = this.#store.updateSettings(chatId, request.expectedRevision, settings);
    if (!row) throw new ChatModuleError('revision_conflict', 'Chat revision changed.', 'revision_conflict');
    await this.#appendRecord(chatId, 'chat.settings', { settings, revision: row.revision });
    return toChatSummary(row);
  }

  async compact(chatId: string, request: ChatCompactRequest): Promise<ChatCompactReceipt> {
    this.#assertOpen();
    this.#assertNoDirectorySwitch(chatId);
    assertUuid(chatId, 'chatId');
    assertUuid(request.operationId, 'operationId');
    const requestHash = hash({ action: 'compact', chatId });
    if (this.#store.getControl(request.operationId) === undefined) {
      for (const entry of this.#preparingInputs.values()) {
        if (entry.chatId === chatId) {
          throw new ChatModuleError(
            'chat_busy',
            'Wait for the active input submission to finish before compacting.',
            'chat_busy'
          );
        }
      }
    }
    const begin = this.#store.tryBeginCompact({
      chatId,
      operationId: request.operationId,
      requestHash
    });
    if (begin.status === 'existing') {
      if (
        begin.control.chatId !== chatId ||
        begin.control.kind !== 'compact' ||
        begin.control.requestHash !== requestHash
      ) {
        throw new ChatModuleError(
          'operation_conflict',
          'The compact operation id was already used.',
          'operation_conflict'
        );
      }
      if (
        (begin.control.status === 'completed' || begin.control.status === 'unknown') &&
        begin.control.receiptJson !== undefined
      ) {
        return JSON.parse(begin.control.receiptJson) as ChatCompactReceipt;
      }
      if (begin.control.status === 'rejected' && begin.control.receiptJson !== undefined) {
        const stored = JSON.parse(begin.control.receiptJson) as {
          readonly code?: ChatModuleErrorCode;
          readonly reasonCode?: string;
          readonly message?: string;
        };
        throw new ChatModuleError(
          stored.code ?? 'chat_not_runnable',
          stored.message ?? 'Manual context compaction was rejected.',
          stored.reasonCode ?? 'compaction_rejected'
        );
      }
      throw new ChatModuleError(
        'chat_busy',
        'A context compaction is already in progress for this chat.',
        'chat_busy'
      );
    }
    if (begin.status !== 'acquired') {
      switch (begin.status) {
        case 'missing':
          throw new ChatModuleError('chat_not_found', 'The chat was not found.', 'chat_not_found');
        case 'archived':
          throw new ChatModuleError('chat_archived', 'Archived chats are read-only.', 'chat_archived');
        case 'busy':
          throw new ChatModuleError(
            'chat_busy',
            'Wait for the active turn or compaction to finish before compacting.',
            'chat_busy'
          );
        case 'no_session':
          throw new ChatModuleError(
            'chat_not_runnable',
            'Start a turn before compacting the session context.',
            'native_session_missing'
          );
      }
    }

    const chat = begin.chat;
    const nativeSessionRef = chat.nativeSessionRef!;
    this.#compactingChats.add(chatId);
    let crossedRuntimeBoundary = false;
    try {
      if (typeof this.#runtime.compactSession !== 'function') {
        throw new ChatModuleError(
          'runtime_incompatible',
          'The configured runtime gateway does not support manual context compaction.',
          'compaction_unsupported'
        );
      }
      const role = await this.#catalog.getRole({ roleId: chat.roleId });
      this.#assertOpen();
      const assignment = await this.#catalog.resolveExecution({
        roleRef: { roleId: role.roleId, revision: role.revision },
        ...(Object.keys(chat.settings).length === 0 ? {} : { overrides: chat.settings })
      });
      this.#assertOpen();
      if (!assignment.runnable || assignment.runtimeId === undefined) {
        throw new ChatModuleError(
          'chat_not_runnable',
          'The chat role is not currently runnable.',
          'chat_not_runnable'
        );
      }
      if (assignment.runtimeId !== nativeSessionRef.runtimeId) {
        throw new ChatModuleError(
          'runtime_incompatible',
          'The role runtime does not match this chat session.',
          'session_runtime_mismatch'
        );
      }
      const workspaceDirectory = chat.directory ?? this.#defaultWorkspaceDirectory;
      crossedRuntimeBoundary = true;
      const runtimeReceipt = await this.#runtime.compactSession({
        runtimeId: assignment.runtimeId,
        workspaceDirectory,
        nativeSessionRef,
        settings: assignment.settings,
        operationId: request.operationId
      });
      this.#assertOpen();
      if (runtimeReceipt.status === 'unconfirmed') {
        const unconfirmedReceipt: ChatCompactReceipt = {
          operationId: request.operationId,
          chatId,
          status: 'unconfirmed',
          reasonCode: runtimeReceipt.reasonCode ?? 'compaction_unconfirmed',
          nativeSessionRef: runtimeReceipt.nativeSessionRef
        };
        this.#store.markCompactUnknown({
          operationId: request.operationId,
          receipt: unconfirmedReceipt
        });
        return unconfirmedReceipt;
      }
      const receipt: ChatCompactReceipt = {
        operationId: request.operationId,
        chatId,
        status: 'completed',
        nativeSessionRef: runtimeReceipt.nativeSessionRef,
        ...(runtimeReceipt.contextUsage === undefined
          ? {}
          : { contextUsage: runtimeReceipt.contextUsage })
      };
      const completed = this.#store.completeCompact({
        operationId: request.operationId,
        chatId,
        expectedNativeSessionRef: nativeSessionRef,
        receipt,
        ...(runtimeReceipt.contextUsage === undefined
          ? {}
          : { contextUsage: runtimeReceipt.contextUsage })
      });
      if (completed.status === 'stale') {
        throw new ChatModuleError(
          'chat_busy',
          'Chat state or native session changed before compaction could commit.',
          'context_evidence_stale'
        );
      }
      if (completed.record !== undefined) {
        this.#publishRecord(completed.record);
      }
      return receipt;
    } catch (error) {
      const reason = error instanceof ChatModuleError
        ? error.reasonCode ?? error.code
        : errorReason(error, 'compaction_failed');
      const message =
        error instanceof Error ? error.message : 'Manual context compaction failed.';
      if (reason === 'session_busy') {
        try {
          this.#store.abortCompact(request.operationId);
        } catch {
          // Ignore cleanup errors on shutdown.
        }
        throw error instanceof ChatModuleError
          ? error
          : new ChatModuleError('chat_busy', message, 'session_busy');
      }
      if (
        error instanceof ChatModuleError ||
        reason === 'compaction_unsupported' ||
        reason === 'permission_mode_unsupported' ||
        reason === 'builder_readonly_compaction_disallowed' ||
        reason === 'builder_readonly_unsupported' ||
        reason === 'compaction_rejected' ||
        reason === 'compaction_failed' ||
        reason === 'session_runtime_mismatch' ||
        reason === 'session_scope_mismatch' ||
        reason === 'session_directory_mismatch'
      ) {
        const mappedError =
          error instanceof ChatModuleError
            ? error
            : reason === 'compaction_unsupported'
              ? new ChatModuleError('runtime_incompatible', message, 'compaction_unsupported')
              : new ChatModuleError('chat_not_runnable', message, reason);
        if (mappedError.reasonCode !== 'context_evidence_stale' && !this.#closed) {
          try {
            this.#store.markCompactRejected({
              operationId: request.operationId,
              code: mappedError.code,
              reasonCode: mappedError.reasonCode ?? mappedError.code,
              message: mappedError.message
            });
          } catch {
            // Ignore cleanup errors on shutdown.
          }
        }
        throw mappedError;
      }
      const fallbackUnconfirmed: ChatCompactReceipt = {
        operationId: request.operationId,
        chatId,
        status: 'unconfirmed',
        reasonCode: 'compaction_unconfirmed',
        nativeSessionRef
      };
      try {
        if (crossedRuntimeBoundary) {
          this.#store.markCompactUnknown({
            operationId: request.operationId,
            receipt: fallbackUnconfirmed
          });
        } else {
          this.#store.abortCompact(request.operationId);
        }
      } catch {
        // Ignore cleanup errors on shutdown.
      }
      if (this.#closed) {
        throw new ChatModuleError('chat_closed', 'The chat module is closed.', 'chat_closed');
      }
      if (crossedRuntimeBoundary) {
        return fallbackUnconfirmed;
      }
      throw new ChatModuleError('chat_not_runnable', message, reason);
    } finally {
      this.#compactingChats.delete(chatId);
      if (!this.#closed) {
        const latest = this.#store.getChat(chatId);
        if (latest !== undefined && !latest.queuePaused && this.#store.countPendingInputs(chatId) > 0) {
          this.#kick(chatId);
        }
      }
    }
  }

  async records(chatId: string, afterSequence = 0, limit = 200): Promise<ChatRecordsPage> {
    this.#assertOpen();
    this.#chat(chatId);
    return this.#store.records(chatId, afterSequence, Math.min(Math.max(limit, 1), 500));
  }

  subscribeRecords(
    chatId: string,
    listener: (record: ChatRecord) => void,
    onClose?: () => void
  ): () => void {
    this.#assertOpen();
    let listeners = this.#listeners.get(chatId);
    if (!listeners) {
      listeners = new Set();
      this.#listeners.set(chatId, listeners);
    }
    listeners.add(listener);
    if (onClose) this.#closeListeners.add(onClose);
    return () => {
      listeners!.delete(listener);
      if (listeners!.size === 0) this.#listeners.delete(chatId);
      if (onClose) this.#closeListeners.delete(onClose);
    };
  }

  async turnSnapshot(chatId: string, executionId: string): Promise<ChatTurnSnapshot> {
    this.#assertOpen();
    assertUuid(chatId, 'chatId');
    assertUuid(executionId, 'executionId');
    this.#chat(chatId);
    const owners = this.#store.executionOwnership(executionId);
    if (owners.length > 1) {
      throw new ChatModuleError(
        'operation_conflict',
        'The execution has multiple Chat ownership rows.',
        'execution_ownership_ambiguous'
      );
    }
    if (owners.length === 0 || owners[0]!.chatId !== chatId) {
      throw new ChatModuleError(
        'chat_not_found',
        'The execution was not found for this chat.',
        'execution_not_found'
      );
    }
    const read = this.#runtime.executionTurnSnapshot;
    if (typeof read !== 'function') {
      return {
        executionId,
        source: 'native-turn-snapshot',
        status: 'unsupported',
        reasonCode: 'native_adapter_unsupported'
      };
    }
    try {
      const result = await read.call(this.#runtime, executionId);
      return result.executionId === executionId
        ? result
        : {
            executionId,
            source: 'native-turn-snapshot',
            status: 'unavailable',
            reasonCode: 'native_response_invalid'
          };
    } catch {
      return {
        executionId,
        source: 'native-turn-snapshot',
        status: 'unavailable',
        reasonCode: 'native_unavailable'
      };
    }
  }

  async updateTodos(
    chatId: string,
    request: ChatUpdateTodosRequest
  ): Promise<ChatUpdateTodosReceipt> {
    this.#assertOpen();
    assertUuid(chatId, 'chatId');
    if (request === null || typeof request !== 'object' || !Array.isArray(request.items)) {
      throw new ChatModuleError('invalid_request', "'items' must be an array.", 'invalid_request');
    }
    if (request.items.length > 24) {
      throw new ChatModuleError(
        'invalid_request',
        "'items' supports at most 24 todo entries.",
        'invalid_request'
      );
    }
    const items: {
      content: string;
      status: 'pending' | 'in_progress' | 'completed';
      activeForm?: string;
    }[] = [];
    for (const entry of request.items) {
      if (entry === null || typeof entry !== 'object') {
        throw new ChatModuleError(
          'invalid_request',
          'Each todo item must be an object.',
          'invalid_request'
        );
      }
      const content = typeof entry.content === 'string' ? entry.content.trim() : '';
      if (content === '') {
        throw new ChatModuleError(
          'invalid_request',
          "Each todo item requires non-empty 'content'.",
          'invalid_request'
        );
      }
      if (
        entry.status !== 'pending' &&
        entry.status !== 'in_progress' &&
        entry.status !== 'completed'
      ) {
        throw new ChatModuleError(
          'invalid_request',
          "Todo item 'status' must be 'pending', 'in_progress', or 'completed'.",
          'invalid_request'
        );
      }
      const activeForm =
        typeof entry.activeForm === 'string' && entry.activeForm.trim() !== ''
          ? entry.activeForm.trim().slice(0, 160)
          : undefined;
      items.push({
        content: content.slice(0, 160),
        status: entry.status,
        ...(activeForm === undefined ? {} : { activeForm })
      });
    }
    const now = this.#now();
    const summary = buildTodoSummary(items, now, 'tool');
    const projected = publicTodoSummary(summary);
    const outcome = this.#store.updateTodos(chatId, summary ?? null, {
      items,
      ...(projected === undefined ? {} : { todoSummary: projected })
    });
    if (outcome.status === 'missing') {
      throw new ChatModuleError('chat_not_found', 'Chat was not found.', 'chat_not_found');
    }
    if (outcome.status === 'archived') {
      throw new ChatModuleError(
        'chat_archived',
        'Archived chats cannot update todos.',
        'chat_archived'
      );
    }
    if (!this.#closed) this.#publishRecord(outcome.record);
    return {
      chatId,
      ...(projected === undefined ? {} : { todoSummary: projected }),
      record: outcome.record
    };
  }

  async appendAgentNote(chatId: string, request: ChatAgentNoteRequest): Promise<ChatRecord> {
    this.#assertOpen();
    assertUuid(chatId, 'chatId');
    if (request === null || typeof request !== 'object') {
      throw new ChatModuleError(
        'invalid_request',
        'Agent note request must be an object.',
        'invalid_request'
      );
    }
    const text = typeof request.text === 'string' ? request.text.trim() : '';
    if (text === '') {
      throw new ChatModuleError(
        'invalid_request',
        "'text' must be a non-empty string.",
        'invalid_request'
      );
    }
    if (text.length > 16_000) {
      throw new ChatModuleError(
        'invalid_request',
        "'text' exceeds the 16000 character limit.",
        'invalid_request'
      );
    }
    let status: string | undefined;
    if (request.status !== undefined) {
      if (typeof request.status !== 'string' || request.status.trim() === '') {
        throw new ChatModuleError(
          'invalid_request',
          "'status' must be a non-empty string when provided.",
          'invalid_request'
        );
      }
      status = request.status.trim().slice(0, 120);
    }
    const chat = this.#chat(chatId);
    if (chat.status === 'archived') {
      throw new ChatModuleError(
        'chat_archived',
        'Archived chats cannot receive agent notes.',
        'chat_archived'
      );
    }
    const record = await this.#appendRecord(chatId, 'chat.agent_note', {
      text,
      ...(status === undefined ? {} : { status })
    });
    if (record === undefined) {
      throw new ChatModuleError('chat_closed', 'The chat module is closed.', 'chat_closed');
    }
    return record;
  }

  async appendUiCommand(chatId: string, request: ChatUiCommandRequest): Promise<ChatRecord> {
    this.#assertOpen();
    assertUuid(chatId, 'chatId');
    if (request === null || typeof request !== 'object') {
      throw new ChatModuleError(
        'invalid_request',
        'UI command request must be an object.',
        'invalid_request'
      );
    }
    if (
      request.action !== 'open_file' &&
      request.action !== 'open_diff' &&
      request.action !== 'focus_chat'
    ) {
      throw new ChatModuleError(
        'invalid_request',
        "'action' must be 'open_file', 'open_diff', or 'focus_chat'.",
        'invalid_request'
      );
    }
    let normalizedPath: string | undefined;
    if (request.path !== undefined) {
      if (typeof request.path !== 'string' || request.path.trim() === '') {
        throw new ChatModuleError(
          'invalid_request',
          "'path' must be a non-empty string.",
          'invalid_request'
        );
      }
      normalizedPath = request.path.trim();
    }
    if (request.action === 'open_file' && normalizedPath === undefined) {
      throw new ChatModuleError(
        'invalid_request',
        "'path' is required for 'open_file'.",
        'invalid_request'
      );
    }
    let validatedLineStart: number | undefined;
    let validatedLineEnd: number | undefined;
    if (request.lineStart !== undefined) {
      if (request.action !== 'open_file') {
        throw new ChatModuleError(
          'invalid_request',
          "'lineStart' is only supported for 'open_file'.",
          'invalid_request'
        );
      }
      if (!Number.isInteger(request.lineStart) || request.lineStart < 1) {
        throw new ChatModuleError(
          'invalid_request',
          "'lineStart' must be a positive integer.",
          'invalid_request'
        );
      }
      validatedLineStart = request.lineStart;
    }
    if (request.lineEnd !== undefined) {
      if (request.action !== 'open_file') {
        throw new ChatModuleError(
          'invalid_request',
          "'lineEnd' is only supported for 'open_file'.",
          'invalid_request'
        );
      }
      if (!Number.isInteger(request.lineEnd) || request.lineEnd < 1) {
        throw new ChatModuleError(
          'invalid_request',
          "'lineEnd' must be a positive integer.",
          'invalid_request'
        );
      }
      if (validatedLineStart === undefined || request.lineEnd < validatedLineStart) {
        throw new ChatModuleError(
          'invalid_request',
          "'lineEnd' must be >= 'lineStart'.",
          'invalid_request'
        );
      }
      validatedLineEnd = request.lineEnd;
    }
    if (request.source !== undefined) {
      if (request.action !== 'open_diff') {
        throw new ChatModuleError(
          'invalid_request',
          "'source' is only supported for 'open_diff'.",
          'invalid_request'
        );
      }
      if (request.source !== 'working-tree' && request.source !== 'turn') {
        throw new ChatModuleError(
          'invalid_request',
          "'source' must be 'working-tree' or 'turn'.",
          'invalid_request'
        );
      }
    }
    if (
      request.layout !== undefined &&
      request.layout !== 'unified' &&
      request.layout !== 'split'
    ) {
      throw new ChatModuleError(
        'invalid_request',
        "'layout' must be 'unified' or 'split'.",
        'invalid_request'
      );
    }
    if (request.executionId !== undefined) {
      assertUuid(request.executionId, 'executionId');
    }
    const chat = this.#chat(chatId);
    if (chat.status === 'archived') {
      throw new ChatModuleError(
        'chat_archived',
        'Archived chats cannot receive UI commands.',
        'chat_archived'
      );
    }
    const record = await this.#appendRecord(chatId, 'ui.command', {
      action: request.action,
      ...(normalizedPath === undefined ? {} : { path: normalizedPath }),
      ...(validatedLineStart === undefined ? {} : { lineStart: validatedLineStart }),
      ...(validatedLineEnd === undefined ? {} : { lineEnd: validatedLineEnd }),
      ...(request.source === undefined ? {} : { source: request.source }),
      ...(request.layout === undefined ? {} : { layout: request.layout }),
      ...(request.executionId === undefined ? {} : { executionId: request.executionId })
    });
    if (record === undefined) {
      throw new ChatModuleError('chat_closed', 'The chat module is closed.', 'chat_closed');
    }
    return record;
  }

  async reconcile(chatId: string): Promise<ChatSummary> {
    this.#assertOpen();
    const chat = this.#chat(chatId);
    if (chat.currentInputId !== undefined) {
      const currentInput = this.#store.getInput(chat.currentInputId);
      if (currentInput?.kind === 'directory_command' && currentInput.status === 'unknown') {
        this.#store.markRecoveryAttempted(currentInput.inputId, false);
      }
    }
    let failure: unknown;
    const wait = (async () => {
      if (chat.currentExecutionId !== undefined) {
        try {
          await this.#runtime.reconcile(chat.currentExecutionId);
        } catch {
          // Keep the unresolved execution; advance reads the public snapshot again.
        }
        if (this.#closed) return;
        // The explicit reconcile is no longer pending; its own advance may now
        // read the original execution. Ordinary observation stayed pinned while
        // the await was in flight.
        this.#startupUnknown.delete(chat.currentExecutionId);
        this.#startupTailAllowance.delete(chat.currentExecutionId);
        this.#startupStopFailureReported.delete(chat.currentExecutionId);
      }
      await this.#advance(chatId);
    })().catch((error) => {
      failure = error;
    });
    const closed = await this.#closedFirst(wait);
    if (closed || this.#closed) {
      throw new ChatModuleError('chat_closed', 'The chat module is closed.', 'chat_closed');
    }
    if (failure !== undefined) throw failure;
    return this.read(chatId);
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closed = true;
    this.#titleSummaryAbort.abort();
    for (const controller of this.#chatTitleSummaryControllers.values()) {
      controller.abort();
    }
    this.#chatTitleSummaryControllers.clear();
    for (const child of this.#shellChildren) {
      this.#terminateShellChild(child);
    }
    this.#closeResolve();
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    for (const close of [...this.#closeListeners]) close();
    this.#closeListeners.clear();
    this.#listeners.clear();
    // Drain in-flight background title summaries (all signalled via AbortSignal
    // above) so none can write to SQLite after close() resolves.
    const pendingSummaries = [...this.#pendingTitleSummaries];
    this.#closePromise =
      pendingSummaries.length === 0
        ? Promise.resolve()
        : Promise.allSettled(pendingSummaries).then(() => undefined);
    return this.#closePromise;
  }

  #assertOpen(): void {
    if (this.#closed) throw new ChatModuleError('chat_closed', 'The chat module is closed.', 'chat_closed');
  }

  #chat(chatId: string): ChatRow {
    assertUuid(chatId, 'chatId');
    const chat = this.#store.getChat(chatId);
    if (!chat) throw new ChatModuleError('chat_not_found', 'The chat was not found.', 'chat_not_found');
    return chat;
  }

  #assertActive(chatId: string): ChatRow {
    this.#assertOpen();
    const chat = this.#chat(chatId);
    if (chat.status === 'archived') {
      throw new ChatModuleError('chat_archived', 'Archived chats are read-only.', 'chat_archived');
    }
    return chat;
  }

  #kick(chatId: string): void {
    if (this.#closed) return;
    this.#ensureLoop();
    this.#track(this.#advance(chatId), chatId);
  }

  #ensureLoop(): void {
    if (this.#closed || this.#timer !== undefined) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#track(this.#tick(), undefined);
    }, this.#pollIntervalMs);
    this.#timer.unref?.();
  }

  #track(task: Promise<void>, chatId: string | undefined): void {
    let observed: Promise<void>;
    observed = task
      .then(
        () => undefined,
        (error) => this.#handleTaskError(chatId, error)
      )
      .finally(() => this.#tasks.delete(observed));
    this.#tasks.add(observed);
  }

  #handleTaskError(chatId: string | undefined, error: unknown): void {
    if (this.#closed) return;
    try {
      if (chatId !== undefined) this.#store.setQueuePaused(chatId, true);
    } catch {
      // The DB may already be closing; the original error remains primary.
    }
    if (chatId !== undefined) {
      void this.#appendRecord(chatId, 'chat.error', {
        reasonCode: errorReason(error, 'background_task_failed')
      }).catch(() => undefined);
    }
  }

  async #tick(): Promise<void> {
    if (this.#closed) return;
    const ids = this.#store.activeChatIds();
    await Promise.allSettled(ids.map((chatId) => this.#advance(chatId)));
    if (!this.#closed && this.#store.activeChatIds().length > 0) this.#ensureLoop();
  }

  async #advance(chatId: string): Promise<void> {
    if (this.#closed || this.#advancing.has(chatId)) return;
    this.#advancing.add(chatId);
    try {
      await this.#settlePriority(chatId);
      if (this.#closed) return;
      const chat = this.#store.getChat(chatId);
      if (!chat || chat.status === 'archived') return;
      if (chat.currentExecutionId !== undefined) {
        const observation = await this.#observe(chat);
        if (observation === 'stale' || observation === 'handoff' || this.#closed) return;
        for (const control of this.#store.acceptedStopControls(chatId)) {
          await this.#ensureStopControl(control);
          if (this.#closed) return;
        }
        return;
      }
      if (chat.currentInputId !== undefined) {
        const currentInput = this.#store.getInput(chat.currentInputId);
        if (currentInput?.kind === 'directory_command') {
          if (
            currentInput.status === 'preparing' ||
            (currentInput.status === 'unknown' && !currentInput.recoveryAttempted)
          ) {
            const outcome = await this.#reconcileDirectoryCommand(chat, currentInput);
            if (this.#closed) return;
            if (outcome === 'stale') {
              this.#ensureLoop();
              return;
            }
            if (outcome === 'continue') {
              if (this.#closed) return;
              const latest = this.#store.getChat(chatId);
              if (latest !== undefined) await this.#dispatch(latest);
              if (this.#closed) return;
            }
          }
          for (const control of this.#store.acceptedStopControls(chatId)) {
            await this.#ensureStopControl(control);
            if (this.#closed) return;
          }
          return;
        }
        await this.#recoverStart(chat);
        if (this.#closed) return;
        for (const control of this.#store.acceptedStopControls(chatId)) {
          await this.#ensureStopControl(control);
          if (this.#closed) return;
        }
        return;
      }
      for (const control of this.#store.acceptedStopControls(chatId)) {
        await this.#ensureStopControl(control);
        if (this.#closed) return;
      }
      if (this.#closed) return;
      const refreshed = this.#store.getChat(chatId);
      if (!refreshed || refreshed.status === 'archived' || refreshed.queuePaused) return;
      if (refreshed.dispatchAfter !== undefined && refreshed.dispatchAfter > this.#now()) return;
      await this.#dispatch(refreshed);
    } finally {
      this.#advancing.delete(chatId);
    }
  }

  async #recoverStart(chat: ChatRow): Promise<void> {
    if (this.#closed) return;
    const input = chat.currentInputId ? this.#store.getInput(chat.currentInputId) : undefined;
    if (!input) {
      this.#store.setQueuePaused(chat.chatId, true);
      return;
    }
    if (input.operationId === undefined) {
      const applied = this.#store.markStartFailure(
        chat.chatId,
        input.inputId,
        null,
        'unknown',
        'recovery_operation_unavailable'
      );
      if (!applied) return;
      await this.#appendRecord(chat.chatId, 'runtime.unknown', {
        inputId: input.inputId,
        reasonCode: 'recovery_operation_unavailable'
      });
      return;
    }
    this.#store.markRecoveryAttempted(input.inputId, true);
    let receipt: import('@sidera/runtime').ExecutionStartReceipt;
    try {
      receipt = await this.#runtime.getOperation(input.operationId);
    } catch (error) {
      if (this.#closed) return;
      if (!this.#store.matchesStartAdmission(chat.chatId, input.inputId, input.operationId)) {
        return;
      }
      this.#store.setQueuePaused(chat.chatId, true);
      await this.#appendRecord(chat.chatId, 'runtime.unknown', {
        inputId: input.inputId,
        operationId: input.operationId,
        reasonCode: errorReason(error, 'recovery_operation_unavailable')
      });
      return;
    }
    if (this.#closed) return;
    if (receipt.status === 'accepted' && receipt.executionId !== undefined) {
      const pendingHandoff = this.#store.getChat(chat.chatId)?.pendingHandoff;
      const textAttachments = input.attachments.filter((attachment) =>
        isTextAttachment(attachment)
      );
      const currentComposedPrompt = composeInputPrompt(
        input.text,
        input.projectRefs,
        textAttachments
      );
      const basePromptBytes = Buffer.byteLength(
        composeInputPrompt(input.text, input.projectRefs, []),
        'utf8'
      );
      const textAttachmentBytes = textAttachments.reduce(
        (sum, attachment) => sum + Buffer.byteLength(attachment.snapshotText, 'utf8'),
        0
      );
      const recoveredHandoff =
        pendingHandoff === undefined
          ? undefined
          : this.#buildHandoffSelection({
              chatId: chat.chatId,
              currentInputId: input.inputId,
              ...(pendingHandoff.coveredThroughInputId === undefined
                ? {}
                : { coveredThroughInputId: pendingHandoff.coveredThroughInputId }),
              currentComposedPrompt,
              basePromptBytes,
              imageCount: input.attachments.filter((attachment) =>
                isImageAttachment(attachment)
              ).length,
              textAttachmentBytes
            });
      const applied = this.#store.markStartAccepted(
        chat.chatId,
        input.inputId,
        input.operationId,
        receipt.executionId,
        receipt.nativeSessionRef,
        pendingHandoff === undefined
          ? {}
          : {
              consumeHandoffId: pendingHandoff.handoffId,
              replaceNativeSessionRef: true
            }
      );
      if (!applied) return;
      if (receipt.nativeSessionRef !== undefined) {
        this.#bindNativeSessionSafely(chat.chatId, receipt.nativeSessionRef);
      }
      await this.#appendRecord(chat.chatId, 'input.recovered', {
        inputId: input.inputId,
        operationId: input.operationId,
        executionId: receipt.executionId
      });
      const consumedHandoff = applied.consumedHandoff;
      if (consumedHandoff !== undefined && receipt.nativeSessionRef !== undefined) {
        await this.#appendRecord(chat.chatId, 'chat.runtime_handoff', {
          handoffId: consumedHandoff.handoffId,
          inputId: input.inputId,
          reason: consumedHandoff.reason,
          ...(consumedHandoff.fromRuntimeId === undefined
            ? {}
            : { fromRuntimeId: consumedHandoff.fromRuntimeId }),
          ...(consumedHandoff.coveredThroughInputId === undefined
            ? {}
            : { coveredThroughInputId: consumedHandoff.coveredThroughInputId }),
          ...(consumedHandoff.originalReasonCode === undefined
            ? {}
            : { originalReasonCode: consumedHandoff.originalReasonCode }),
          toRuntimeId: receipt.nativeSessionRef.runtimeId,
          selectedTurnCount: recoveredHandoff?.selectedTurns.length ?? 0,
          omittedTurnCount: recoveredHandoff?.omittedTurnCount ?? 0
        });
      }
      if (this.#closed) return;
      for (const control of this.#store.acceptedStopControls(chat.chatId)) {
        await this.#ensureStopControl(control);
      }
      this.#ensureLoop();
      return;
    }
    const fact = this.#applyStartFailure(chat, input, receipt, {
      rejected: 'recovery_operation_unavailable',
      unknown: 'recovery_operation_unavailable'
    }, input.operationId);
    if (fact === undefined) return;
    if (fact.kind === 'busy') {
      await this.#appendRecord(chat.chatId, 'input.busy', {
        inputId: input.inputId,
        operationId: input.operationId,
        attempt: fact.attempt,
        reasonCode: fact.reasonCode
      });
      await this.#settlePriority(chat.chatId);
      return;
    }
    await this.#appendRecord(chat.chatId, 'runtime.unknown', {
      inputId: input.inputId,
      operationId: input.operationId,
      reasonCode: fact.reasonCode
    });
    await this.#settlePriority(chat.chatId);
  }

  async #consumeEvents(
    chat: ChatRow,
    executionId: string,
    cursor: number,
    through?: number
  ): Promise<number> {
    let current = cursor;
    for (let pageNumber = 0; pageNumber < 50; pageNumber += 1) {
      const page = await this.#runtime.events(executionId, current, 200);
      if (this.#closed) return current;
      for (const event of page.events) {
        const appended = await this.#appendRecord(chat.chatId, event.kind, event.data, {
          executionId,
          runtimeSequence: event.sequence,
          dedupe: true
        });
        if (appended !== undefined) {
          this.#maybeUpdateTodoSummary(
            chat.chatId,
            executionId,
            event.kind,
            event.data,
            event.occurredAt,
            appended.sequence
          );
        }
        if (this.#closed) return current;
        current = Math.max(current, event.sequence);
      }
      if (current !== chat.runtimeCursor) {
        this.#store.setRuntimeCursor(chat.chatId, executionId, current);
      }
      if (through !== undefined && current >= through) return current;
      if (!page.hasMore || page.events.length === 0) return current;
    }
    return current;
  }

  async #observe(chat: ChatRow): Promise<'stale' | 'done' | 'handoff'> {
    const executionId = chat.currentExecutionId!;
    const inputId = chat.currentInputId;
    if (inputId === undefined) return 'done';
    // No ordinary queue action may re-read the old active snapshot after a
    // startup reconciliation failure. Only the exact explicit-stop tail and
    // explicit reconcile may pass this pin.
    if (
      this.#startupUnknown.has(executionId) &&
      !this.#startupTailAllowance.has(executionId)
    ) {
      return 'done';
    }
    let handedOff = false;
    if (
      chat.currentExecutionState === 'unknown' &&
      !this.#startupTailAllowance.has(executionId)
    ) {
      // An exact confirmed-stop tail keeps its existing recovery eligibility
      // across a transient read; ordinary unknown/pinned turns stay bounded.
      this.#store.markRecoveryAttempted(inputId, true);
    }
    let startupUnknown = false;
    try {
      let startupSnapshot: import('@sidera/runtime').ExecutionSnapshot | undefined;
      const startup = this.#startupReconcile.get(executionId);
      if (
        startup !== undefined &&
        startup.chatId === chat.chatId &&
        startup.inputId === inputId
      ) {
        // Consume before any request so a later scheduler tick cannot retry it.
        this.#startupReconcile.delete(executionId);
        if (
          typeof this.#runtime.reconcileExisting === 'function' &&
          (chat.currentExecutionState === 'running' ||
            chat.currentExecutionState === 'waiting')
        ) {
          let reconciled: import('@sidera/runtime').ExecutionSnapshot;
          try {
            reconciled = await this.#runtime.reconcileExisting(executionId);
          } catch (error) {
            if (this.#closed) return 'done';
            if (!this.#store.matchesCurrentInputExecution(chat.chatId, inputId, executionId)) {
              return 'stale';
            }
            return this.#markObservationUnknown(
              chat,
              inputId,
              executionId,
              errorReason(error, 'runtime_reconcile_existing_failed'),
              true
            );
          }
          if (this.#closed) return 'done';
          if (!this.#store.matchesCurrentInputExecution(chat.chatId, inputId, executionId)) {
            return 'stale';
          }
          if (reconciled.executionId !== executionId) {
            return this.#markObservationUnknown(
              chat,
              inputId,
              executionId,
              'reconcile_existing_identity_mismatch',
              true
            );
          }
          startupSnapshot = reconciled;
          startupUnknown = reconciled.state === 'unknown';
        }
      }
      let cursor = await this.#consumeEvents(chat, executionId, chat.runtimeCursor);
      if (this.#closed) return 'done';
      const snapshot = startupSnapshot ?? (await this.#runtime.observe(executionId));
      if (this.#closed) return 'done';
      if (!this.#store.matchesCurrentInputExecution(chat.chatId, inputId, executionId)) {
        return 'stale';
      }
      if (
        (snapshot.state === 'succeeded' ||
          snapshot.state === 'failed' ||
          snapshot.state === 'interrupted') &&
        snapshot.lastEventSequence > cursor
      ) {
        cursor = await this.#consumeEvents(
          chat,
          executionId,
          cursor,
          snapshot.lastEventSequence
        );
        if (this.#closed) return 'done';
        if (!this.#store.matchesCurrentInputExecution(chat.chatId, inputId, executionId)) {
          return 'stale';
        }
      }
      if (
        !this.#store.setCurrentExecutionStateIfCurrent(
          chat.chatId,
          executionId,
          snapshot.state
        )
      ) {
        return 'stale';
      }
      if (
        (snapshot.state === 'succeeded' ||
          snapshot.state === 'failed' ||
          snapshot.state === 'interrupted') &&
        cursor < snapshot.lastEventSequence
      ) {
        return 'done';
      }
      if (snapshot.state === 'succeeded' || snapshot.state === 'failed' || snapshot.state === 'interrupted') {
        const settled = this.#store.finalizeTerminal({
          chatId: chat.chatId,
          inputId,
          executionId,
          state: snapshot.state,
          ...(snapshot.reasonCode === undefined ? {} : { reasonCode: snapshot.reasonCode }),
          ...(snapshot.nativeSessionRef === undefined
            ? {}
            : { nativeSessionRef: snapshot.nativeSessionRef })
        });
        if (settled.status === 'stale') return 'stale';
        if (snapshot.nativeSessionRef !== undefined) {
          this.#bindNativeSessionSafely(chat.chatId, snapshot.nativeSessionRef);
        }
        this.#startupUnknown.delete(executionId);
        this.#startupTailAllowance.delete(executionId);
        this.#startupStopFailureReported.delete(executionId);
        await this.#appendRecord(chat.chatId, 'input.finished', {
          inputId,
          state: snapshot.state,
          reasonCode: snapshot.reasonCode
        });
        if (this.#closed) return 'done';
        if (
          settled.consumedHandoff !== undefined &&
          snapshot.nativeSessionRef !== undefined
        ) {
          const finishedInput = this.#store.getInput(inputId);
          const textAttachments =
            finishedInput?.attachments.filter((attachment) =>
              isTextAttachment(attachment)
            ) ?? [];
          const currentComposedPrompt =
            finishedInput === undefined
              ? ''
              : composeInputPrompt(
                  finishedInput.text,
                  finishedInput.projectRefs,
                  textAttachments
                );
          const basePromptBytes = Buffer.byteLength(
            finishedInput === undefined
              ? ''
              : composeInputPrompt(finishedInput.text, finishedInput.projectRefs, []),
            'utf8'
          );
          const counts = this.#buildHandoffSelection({
            chatId: chat.chatId,
            currentInputId: inputId,
            ...(settled.consumedHandoff.coveredThroughInputId === undefined
              ? {}
              : {
                  coveredThroughInputId:
                    settled.consumedHandoff.coveredThroughInputId
                }),
            currentComposedPrompt,
            basePromptBytes,
            imageCount:
              finishedInput?.attachments.filter((attachment) =>
                isImageAttachment(attachment)
              ).length ?? 0,
            textAttachmentBytes: textAttachments.reduce(
              (sum, attachment) =>
                sum + Buffer.byteLength(attachment.snapshotText, 'utf8'),
              0
            )
          });
          await this.#appendRecord(chat.chatId, 'chat.runtime_handoff', {
            handoffId: settled.consumedHandoff.handoffId,
            inputId,
            reason: settled.consumedHandoff.reason,
            ...(settled.consumedHandoff.fromRuntimeId === undefined
              ? {}
              : { fromRuntimeId: settled.consumedHandoff.fromRuntimeId }),
            ...(settled.consumedHandoff.coveredThroughInputId === undefined
              ? {}
              : {
                  coveredThroughInputId:
                    settled.consumedHandoff.coveredThroughInputId
                }),
            ...(settled.consumedHandoff.originalReasonCode === undefined
              ? {}
              : { originalReasonCode: settled.consumedHandoff.originalReasonCode }),
            toRuntimeId: snapshot.nativeSessionRef.runtimeId,
            selectedTurnCount: counts.selectedTurns.length,
            omittedTurnCount: counts.omittedTurnCount
          });
        }
        if (settled.priority !== undefined) {
          await this.#appendRecord(
            chat.chatId,
            settled.priority.action === 'released'
              ? 'queue.priority_ready'
              : 'queue.priority_cancelled',
            {
              inputId: settled.priority.inputId,
              operationId: settled.priority.operationId,
              reasonCode: settled.priority.reasonCode
            }
          );
        }
        if (this.#closed) return 'done';
        if (snapshot.state === 'succeeded') {
          this.#maybeScheduleAutoTitleSummary(chat.chatId, inputId);
        }
        const current = this.#store.getChat(chat.chatId);
        if (
          current &&
          !current.queuePaused &&
          current.currentInputId === undefined &&
          current.currentExecutionId === undefined &&
          (snapshot.state === 'succeeded' || settled.priority?.action === 'released')
        ) {
          // This observation owned the settled target. Once it hands the queue
          // to a successor, the remainder of this pass must not advance stops
          // that belong to the successor; a later tick owns those controls.
          handedOff = true;
          await this.#dispatch(current);
        }
      } else if (snapshot.state === 'unknown') {
        if (!this.#store.matchesCurrentInputExecution(chat.chatId, inputId, executionId)) {
          return 'stale';
        }
        this.#store.setQueuePaused(chat.chatId, true);
        this.#store.setInputStatus(
          chat.chatId,
          inputId,
          'unknown',
          snapshot.reasonCode ?? 'execution_unknown'
        );
        this.#store.markRecoveryAttempted(inputId, true);
        if (startupSnapshot !== undefined) {
          this.#startupUnknown.add(executionId);
          this.#startupTailAllowance.delete(executionId);
          this.#startupStopFailureReported.delete(executionId);
        }
        await this.#appendRecord(chat.chatId, 'queue.paused', {
          reasonCode: snapshot.reasonCode ?? 'execution_unknown'
        });
      } else if (snapshot.state === 'waiting') {
        if (!this.#store.matchesCurrentInputExecution(chat.chatId, inputId, executionId)) {
          return 'stale';
        }
        const input = this.#store.getInput(inputId);
        if (input && input.status !== 'waiting') {
          this.#store.setInputStatus(chat.chatId, inputId, 'waiting');
        }
      } else if (snapshot.state === 'running') {
        if (!this.#store.matchesCurrentInputExecution(chat.chatId, inputId, executionId)) {
          return 'stale';
        }
        const input = this.#store.getInput(inputId);
        if (input && input.status !== 'running') {
          this.#store.setInputStatus(chat.chatId, inputId, 'running');
        }
      }
      return handedOff ? 'handoff' : 'done';
    } catch (error) {
      return this.#markObservationUnknown(
        chat,
        inputId,
        executionId,
        errorReason(error, 'runtime_observation_failed'),
        startupUnknown
      );
    }
  }

  async #markObservationUnknown(
    chat: ChatRow,
    inputId: string,
    executionId: string,
    reasonCode: string,
    startup = false
  ): Promise<'done' | 'stale'> {
    if (this.#closed) return 'done';
    if (!this.#store.matchesCurrentInputExecution(chat.chatId, inputId, executionId)) {
      return 'stale';
    }
    if (startup) {
      if (
        !this.#store.setCurrentExecutionStateIfCurrent(
          chat.chatId,
          executionId,
          'unknown'
        )
      ) {
        return 'stale';
      }
      this.#startupUnknown.add(executionId);
      this.#startupTailAllowance.delete(executionId);
      this.#startupStopFailureReported.delete(executionId);
      this.#store.markRecoveryAttempted(inputId, true);
    }
    const stopTailFailure =
      !startup && this.#startupTailAllowance.has(executionId);
    if (stopTailFailure) {
      const input = this.#store.getInput(inputId);
      if (input?.status !== 'unknown' || input.reasonCode !== reasonCode) {
        this.#store.setInputStatus(chat.chatId, inputId, 'unknown', reasonCode);
      }
      const currentChat = this.#store.getChat(chat.chatId);
      if (!currentChat?.queuePaused) {
        this.#store.setQueuePaused(chat.chatId, true);
      }
    } else {
      this.#store.setInputStatus(chat.chatId, inputId, 'unknown', reasonCode);
      this.#store.setQueuePaused(chat.chatId, true);
    }
    if (!stopTailFailure || !this.#startupStopFailureReported.has(executionId)) {
      await this.#appendRecord(chat.chatId, 'runtime.unknown', {
        executionId,
        reasonCode
      });
      if (stopTailFailure) this.#startupStopFailureReported.add(executionId);
    }
    return 'done';
  }

  async #executeDirectoryCommand(
    chat: ChatRow,
    input: ChatInputRow,
    operationId: string
  ): Promise<'continue' | 'done'> {
    const parsed = parseDirectoryCommand(input.text);
    if (!parsed.ok) {
      return this.#failDirectoryCommandDone(
        chat.chatId,
        input.inputId,
        operationId,
        'rejected',
        parsed.reasonCode
      );
    }
    const currentChat = this.#store.getChat(chat.chatId);
    if (currentChat === undefined || currentChat.status !== 'active') {
      return this.#failDirectoryCommandDone(
        chat.chatId,
        input.inputId,
        operationId,
        'rejected',
        'chat_archived'
      );
    }
    const hasSession = currentChat.nativeSessionRef !== undefined;
    const storedFrom = chat.directory ?? this.#defaultWorkspaceDirectory;
    const absoluteTarget =
      parsed.path === '~' ||
      parsed.path.startsWith('~/') ||
      path.isAbsolute(parsed.path);
    const canonicalFrom = canonicalProjectRoot(storedFrom);
    const fromDirectory = canonicalFrom ?? storedFrom;
    if ((hasSession || !absoluteTarget) && canonicalFrom === undefined) {
      return this.#failDirectoryCommandDone(
        chat.chatId,
        input.inputId,
        operationId,
        'rejected',
        'directory_command_unavailable'
      );
    }
    const targetPath = resolveDirectoryCommandPath(parsed.path, fromDirectory, homedir());
    const authorized = authorizedProjectDirectory(targetPath, this.#projectRootsNow());
    if (authorized === undefined) {
      return this.#failDirectoryCommandDone(
        chat.chatId,
        input.inputId,
        operationId,
        'rejected',
        canonicalProjectRoot(targetPath) === undefined
          ? 'directory_command_unavailable'
          : 'directory_not_authorized'
      );
    }
    const targetDirectory = authorized.directory;
    if (!hasSession && this.#store.hasExecutionHistory(currentChat.chatId)) {
      return this.#failDirectoryCommandDone(
        chat.chatId,
        input.inputId,
        operationId,
        'rejected',
        'directory_session_missing'
      );
    }
    if (currentChat.nativeSessionRef === undefined) {
      const completed = this.#store.completeNoSessionDirectoryCommand({
        chatId: currentChat.chatId,
        inputId: input.inputId,
        operationId,
        requestedPath: parsed.path,
        fromDirectory,
        targetDirectory
      });
      if (!completed || this.#closed) return 'done';
      await this.#appendRecord(currentChat.chatId, 'directory.changed', {
        inputId: input.inputId,
        operationId,
        fromDirectory,
        toDirectory: targetDirectory,
        session: 'none'
      });
      if (this.#closed) return 'done';
      await this.#appendRecord(currentChat.chatId, 'input.succeeded', {
        inputId: input.inputId,
        operationId,
        fromDirectory,
        toDirectory: targetDirectory
      });
      if (this.#closed) return 'done';
      await this.#settlePriority(currentChat.chatId);
      if (this.#closed) return 'done';
      return this.#directoryCanContinue(currentChat.chatId);
    }

    const nativeSessionRef = currentChat.nativeSessionRef;
    const begun = this.#store.beginDirectoryCommand({
      inputId: input.inputId,
      chatId: currentChat.chatId,
      operationId,
      requestedPath: parsed.path,
      fromDirectory,
      targetDirectory,
      nativeSessionRef
    });
    if (begun === undefined || begun.status !== 'moving' || this.#closed) return 'done';

    let moved: import('@sidera/runtime').RuntimeSessionMoveSubmission;
    try {
      moved = await this.#runtime.moveSessionForAttempt(
        nativeSessionRef,
        targetDirectory,
        operationId
      );
    } catch {
      if (this.#closed) return 'done';
      return this.#failDirectoryCommandDone(
        currentChat.chatId,
        input.inputId,
        operationId,
        'unknown',
        'session_move_unverified'
      );
    }
    if (this.#closed) return 'done';
    if (moved.status !== 'confirmed') {
      return this.#failDirectoryCommandDone(
        currentChat.chatId,
        input.inputId,
        operationId,
        moved.status === 'refused' ? 'rejected' : 'unknown',
        moved.reasonCode
      );
    }
    // The Runtime attributed receipt already confirmed the same owned Session
    // at the target. Do not issue a second general-purpose Session read.
    if (
      moved.runtimeId !== nativeSessionRef.runtimeId ||
      moved.sessionId !== nativeSessionRef.sessionId ||
      moved.directory !== targetDirectory
    ) {
      return this.#failDirectoryCommandDone(
        currentChat.chatId,
        input.inputId,
        operationId,
        'unknown',
        'session_move_unverified'
      );
    }
    const completed = this.#store.completeDirectoryCommand(
      currentChat.chatId,
      input.inputId,
      operationId,
      targetDirectory
    );
    if (!completed || this.#closed) return 'done';
    await this.#appendRecord(currentChat.chatId, 'directory.changed', {
      inputId: input.inputId,
      operationId,
      fromDirectory,
      toDirectory: targetDirectory,
      runtimeId: nativeSessionRef.runtimeId,
      nativeSessionId: nativeSessionRef.sessionId
    });
    if (this.#closed) return 'done';
    await this.#appendRecord(currentChat.chatId, 'input.succeeded', {
      inputId: input.inputId,
      operationId,
      fromDirectory,
      toDirectory: targetDirectory
    });
    if (this.#closed) return 'done';
    await this.#settlePriority(currentChat.chatId);
    if (this.#closed) return 'done';
    return this.#directoryCanContinue(currentChat.chatId);
  }

  #directoryCanContinue(chatId: string): 'continue' | 'done' {
    if (this.#closed) return 'done';
    const latest = this.#store.getChat(chatId);
    return latest !== undefined &&
      latest.status === 'active' &&
      !latest.queuePaused &&
      latest.currentInputId === undefined &&
      latest.currentExecutionId === undefined
      ? 'continue'
      : 'done';
  }

  async #failDirectoryCommand(
    chatId: string,
    inputId: string,
    operationId: string,
    status: 'rejected' | 'unknown',
    reasonCode: string
  ): Promise<'done' | 'stale'> {
    if (this.#closed) return 'done';
    const applied = this.#store.failDirectoryCommand(
      chatId,
      inputId,
      operationId,
      status,
      reasonCode
    );
    if (!applied) return 'stale';
    if (!this.#closed) {
      await this.#appendRecord(chatId, status === 'unknown' ? 'input.unknown' : 'input.rejected', {
        inputId,
        operationId,
        reasonCode
      });
      await this.#settlePriority(chatId);
    }
    return 'done';
  }

  async #failDirectoryCommandDone(
    chatId: string,
    inputId: string,
    operationId: string,
    status: 'rejected' | 'unknown',
    reasonCode: string
  ): Promise<'done'> {
    const result = await this.#failDirectoryCommand(
      chatId,
      inputId,
      operationId,
      status,
      reasonCode
    );
    return result === 'stale' ? 'done' : result;
  }

  async #reconcileDirectoryCommand(
    chat: ChatRow,
    input: ChatInputRow
  ): Promise<'continue' | 'done' | 'stale'> {
    const row = this.#store.getDirectoryCommand(input.inputId);
    if (row === undefined) {
      if (input.status === 'preparing' && input.operationId !== undefined) {
        return this.#executeDirectoryCommand(chat, input, input.operationId);
      }
      if (!this.#closed) {
        this.#store.markPreDispatchFailure(
          chat.chatId,
          input.inputId,
          'directory_state_unavailable'
        );
        await this.#appendRecord(chat.chatId, 'input.rejected', {
          inputId: input.inputId,
          reasonCode: 'directory_state_unavailable'
        });
      }
      return 'done';
    }
    const operationId = row.operationId ?? input.operationId;
    if (operationId === undefined) return 'done';
    // A settled or definitively rejected row clears the current input in the
    // same transaction, so it cannot reach this recovery path.
    if (row.status !== 'moving' && row.status !== 'unknown') return 'done';
    if (row.runtimeId === undefined || row.nativeSessionId === undefined) return 'done';
    const reference = { runtimeId: row.runtimeId, sessionId: row.nativeSessionId };
    let verification: import('@sidera/runtime').RuntimeSessionMoveVerification;
    try {
      verification = await this.#runtime.verifySessionMove({
        reference,
        attemptId: operationId,
        fromDirectory: row.fromDirectory,
        targetDirectory: row.targetDirectory
      });
    } catch {
      verification = { status: 'unresolved', reasonCode: 'session_move_unverified' };
    }
    if (this.#closed) return 'done';
    if (verification.status === 'confirmed') {
      if (
        verification.runtimeId !== reference.runtimeId ||
        verification.sessionId !== reference.sessionId ||
        verification.directory !== row.targetDirectory
      ) {
        return 'done';
      }
      const completed = this.#store.completeDirectoryCommand(
        row.chatId,
        row.inputId,
        operationId,
        row.targetDirectory,
        { pause: true }
      );
      if (!completed) {
        // A newer owner won the claim. This continuation must not dispatch,
        // pause or write anything; a future tick may serve an explicit resume.
        this.#ensureLoop();
        return 'stale';
      }
      if (!this.#closed) {
        await this.#appendRecord(row.chatId, 'directory.reconciled', {
          inputId: row.inputId,
          fromDirectory: row.fromDirectory,
          toDirectory: row.targetDirectory,
          runtimeId: row.runtimeId,
          nativeSessionId: row.nativeSessionId
        });
      }
      if (this.#closed) return 'done';
      await this.#settlePriority(row.chatId);
      if (this.#closed) return 'done';
      return this.#directoryCanContinue(row.chatId);
    }
    if (verification.status === 'rejected') {
      const failed = await this.#failDirectoryCommand(
        row.chatId,
        row.inputId,
        operationId,
        'rejected',
        verification.reasonCode
      );
      return failed === 'stale' ? 'stale' : 'done';
    }
    if (input.status === 'preparing') {
      const applied = this.#store.failDirectoryCommand(
        row.chatId,
        row.inputId,
        operationId,
        'unknown',
        verification.reasonCode
      );
      if (!applied) return 'stale';
      if (!this.#closed) {
        await this.#appendRecord(row.chatId, 'input.unknown', {
          inputId: row.inputId,
          operationId,
          reasonCode: verification.reasonCode
        });
      }
      if (this.#closed) return 'done';
    }
    if (!this.#store.markRecoveryAttemptedIfCurrent(row.chatId, row.inputId, operationId)) {
      return 'stale';
    }
    this.#ensureLoop();
    return 'done';
  }

  #buildHandoffSelection(input: {
    readonly chatId: string;
    readonly currentInputId: string;
    readonly coveredThroughInputId?: string;
    readonly currentComposedPrompt: string;
    readonly basePromptBytes?: number;
    readonly imageCount: number;
    readonly textAttachmentBytes: number;
  }): {
    readonly selectedTurns: readonly ExtractedChatTurn[];
    readonly omittedTurnCount: number;
    readonly allTurns: readonly ExtractedChatTurn[];
    readonly promptText: string;
  } {
    const turns = extractCompletedChatTurns(
      this.#store.handoffInputs(input.chatId),
      this.#store.handoffRecords(input.chatId),
      {
        currentInputId: input.currentInputId,
        ...(input.coveredThroughInputId === undefined
          ? {}
          : { coveredThroughInputId: input.coveredThroughInputId })
      }
    );
    const contextWindow = this.#store.latestKnownContextWindow(input.chatId);
    const budgetBytes = computeHandoffByteBudget({
      currentInputBytes:
        input.basePromptBytes ?? Buffer.byteLength(input.currentComposedPrompt, 'utf8'),
      imageCount: input.imageCount,
      textAttachmentBytes: input.textAttachmentBytes,
      ...(contextWindow === undefined ? {} : { modelWindowBytes: contextWindow * 4 })
    });
    const selection = selectHandoffTurns(turns, budgetBytes);
    return {
      selectedTurns: selection.selectedTurns,
      omittedTurnCount: selection.omittedTurnCount,
      allTurns: selection.allTurns,
      promptText: formatConversationHandoffPrompt(
        {
          selectedTurns: selection.selectedTurns,
          omittedTurnCount: selection.omittedTurnCount,
          hasHistoryMcpTool: selection.omittedTurnCount > 0
        },
        input.currentComposedPrompt
      )
    };
  }

  async #completeAcceptedStart(input: {
    readonly chatId: string;
    readonly inputId: string;
    readonly operationId: string;
    readonly receipt: import('@sidera/runtime').ExecutionStartReceipt;
    readonly handoff?: PreparedDispatchHandoff;
  }): Promise<boolean> {
    if (input.receipt.status !== 'accepted' || input.receipt.executionId === undefined) {
      return false;
    }
    const applied = this.#store.markStartAccepted(
      input.chatId,
      input.inputId,
      input.operationId,
      input.receipt.executionId,
      input.receipt.nativeSessionRef,
      input.handoff === undefined
        ? {}
        : {
            consumeHandoffId: input.handoff.ledger.handoffId,
            replaceNativeSessionRef: true
          }
    );
    if (!applied) return false;
    if (input.receipt.nativeSessionRef !== undefined) {
      this.#bindNativeSessionSafely(input.chatId, input.receipt.nativeSessionRef);
    }
    await this.#appendRecord(input.chatId, 'input.accepted', {
      inputId: input.inputId,
      operationId: input.operationId,
      executionId: input.receipt.executionId
    });
    const consumedHandoff = applied.consumedHandoff;
    if (consumedHandoff !== undefined && input.receipt.nativeSessionRef !== undefined) {
      await this.#appendRecord(input.chatId, 'chat.runtime_handoff', {
        handoffId: consumedHandoff.handoffId,
        inputId: input.inputId,
        reason: consumedHandoff.reason,
        ...(consumedHandoff.fromRuntimeId === undefined
          ? {}
          : { fromRuntimeId: consumedHandoff.fromRuntimeId }),
        ...(consumedHandoff.coveredThroughInputId === undefined
          ? {}
          : { coveredThroughInputId: consumedHandoff.coveredThroughInputId }),
        ...(consumedHandoff.originalReasonCode === undefined
          ? {}
          : { originalReasonCode: consumedHandoff.originalReasonCode }),
        toRuntimeId: input.receipt.nativeSessionRef.runtimeId,
        selectedTurnCount: input.handoff?.selectedTurns.length ?? 0,
        omittedTurnCount: input.handoff?.omittedTurnCount ?? 0
      });
    }
    if (this.#closed) return true;
    for (const control of this.#store.acceptedStopControls(input.chatId)) {
      await this.#ensureStopControl(control);
    }
    this.#ensureLoop();
    return true;
  }

  #trackStart(operationId: string, fn: () => Promise<void>): Promise<void> {
    const task = fn().finally(() => {
      if (this.#inFlightStarts.get(operationId) === task) {
        this.#inFlightStarts.delete(operationId);
      }
    });
    this.#inFlightStarts.set(operationId, task);
    return task;
  }

  #hasAcceptedStopForInput(chatId: string, inputId: string): boolean {
    return this.#store
      .acceptedStopControls(chatId)
      .some(
        (control) => control.targetInputId === undefined || control.targetInputId === inputId
      );
  }

  async #abortInFlightStart(stopOperationId: string, startOperationId: string): Promise<void> {
    if (this.#closed || this.#preStartInterrupting.has(startOperationId)) return;
    this.#preStartInterrupting.add(startOperationId);
    try {
      const lookup = this.#runtime.getOperation(startOperationId);
      lookup.catch(() => undefined);
      let op: import('@sidera/runtime').ExecutionStartReceipt | undefined;
      try {
        op = await Promise.race([lookup, this.#closeSignal.then(() => undefined)]);
      } catch {
        return;
      }
      if (
        this.#closed ||
        op === undefined ||
        op.status !== 'unknown' ||
        op.reasonCode !== 'operation_in_progress' ||
        op.executionId === undefined
      ) {
        return;
      }
      const interruptCall = this.#runtime.interrupt(op.executionId, stopOperationId);
      interruptCall.catch(() => undefined);
      let stopReceipt: import('@sidera/runtime').StopReceipt | undefined;
      try {
        stopReceipt = await Promise.race([interruptCall, this.#closeSignal.then(() => undefined)]);
      } catch {
        return;
      }
      if (this.#closed || stopReceipt?.status !== 'stopped') return;
      const inFlight = this.#inFlightStarts.get(startOperationId);
      if (inFlight !== undefined) {
        await this.#closedFirst(inFlight);
      }
    } finally {
      this.#preStartInterrupting.delete(startOperationId);
    }
  }

  async #resolveRejectedErrorMessage(
    receipt: import('@sidera/runtime').ExecutionStartReceipt,
    reasonCode: string
  ): Promise<string | undefined> {
    if (reasonCode === 'interrupted_before_dispatch') {
      return '已在运行环境启动前停止。';
    }
    const direct = sanitizeErrorMessage(
      (receipt as { readonly errorMessage?: unknown }).errorMessage
    );
    if (direct !== undefined) return direct;
    if (receipt.executionId === undefined || this.#closed) return undefined;
    try {
      const page = await this.#runtime.events(receipt.executionId, 0, 20);
      for (let i = page.events.length - 1; i >= 0; i -= 1) {
        const event = page.events[i]!;
        if (event.kind !== 'terminal') continue;
        const candidate = sanitizeErrorMessage(event.data.errorMessage ?? event.data.message);
        if (candidate !== undefined) return candidate;
      }
    } catch {
      // Best-effort diagnostic lookup; never block recording input.rejected.
    }
    return undefined;
  }

  async #applyStartFailureAndRecord(
    chat: ChatRow,
    input: ChatInputRow,
    receipt: import('@sidera/runtime').ExecutionStartReceipt,
    fallback: { readonly rejected: string; readonly unknown: string },
    operationId: string
  ): Promise<StartFailureFact | undefined> {
    const fact = this.#applyStartFailure(chat, input, receipt, fallback, operationId);
    if (fact === undefined) return undefined;
    if (fact.kind === 'busy') {
      await this.#appendRecord(chat.chatId, 'input.busy', {
        inputId: input.inputId,
        operationId,
        attempt: fact.attempt,
        reasonCode: fact.reasonCode
      });
    } else if (fact.kind === 'rejected') {
      const errorMessage = await this.#resolveRejectedErrorMessage(receipt, fact.reasonCode);
      if (this.#closed) return fact;
      await this.#appendRecord(chat.chatId, 'input.rejected', {
        inputId: input.inputId,
        operationId,
        reasonCode: fact.reasonCode,
        ...(errorMessage === undefined ? {} : { errorMessage })
      });
    } else {
      await this.#appendRecord(chat.chatId, 'input.unknown', {
        inputId: input.inputId,
        operationId,
        reasonCode: fact.reasonCode
      });
    }
    if (!this.#closed) await this.#settlePriority(chat.chatId);
    return fact;
  }

  /**
   * Same-Runtime resume was definitively rejected as a lost/unavailable
   * session. Arm the ledger, derive a deterministic child operation id and
   * retry exactly once without the old native pointer, carrying history.
   */
  async #trySessionLostHandoff(input: {
    readonly chat: ChatRow;
    readonly input: ChatInputRow;
    readonly assignment: import('@sidera/catalog').ResolvedExecutionAssignment;
    readonly workspaceDirectory: string;
    readonly operationId: string;
    readonly receipt: import('@sidera/runtime').ExecutionStartReceipt;
    readonly currentComposedPrompt: string;
    readonly basePromptBytes: number;
    readonly textAttachmentBytes: number;
    readonly imageCount: number;
    readonly images: readonly import('@sidera/runtime').RuntimeInputImage[];
  }): Promise<boolean> {
    const nativeSessionRef = input.chat.nativeSessionRef;
    const reasonCode = input.receipt.reasonCode;
    if (
      nativeSessionRef === undefined ||
      reasonCode === undefined ||
      !SESSION_LOST_REASONS.has(reasonCode)
    ) {
      return false;
    }
    const coveredThroughInputId = this.#store.latestCompletedMessageInputId(
      input.chat.chatId,
      input.input.queueOrder
    );
    if (coveredThroughInputId === undefined) return false;
    const latestChat = this.#store.getChat(input.chat.chatId);
    if (
      latestChat === undefined ||
      latestChat.queuePaused ||
      this.#store.acceptedStopControls(input.chat.chatId).length > 0
    ) {
      return false;
    }
    const ledger: ChatPendingHandoff = {
      handoffId: this.#idFactory(),
      reason: 'session_lost',
      coveredThroughInputId,
      fromRuntimeId: nativeSessionRef.runtimeId,
      originalReasonCode: reasonCode,
      createdAt: this.#now()
    };
    const armed = this.#store.armRuntimeHandoff({
      chatId: input.chat.chatId,
      handoff: ledger,
      clearModelOverrides: false
    });
    if (armed === undefined || this.#closed) return false;
    const selection = this.#buildHandoffSelection({
      chatId: input.chat.chatId,
      currentInputId: input.input.inputId,
      coveredThroughInputId,
      currentComposedPrompt: input.currentComposedPrompt,
      basePromptBytes: input.basePromptBytes,
      imageCount: input.imageCount,
      textAttachmentBytes: input.textAttachmentBytes
    });
    const handoffOperationId = deriveHandoffOperationId(input.operationId);
    if (
      !this.#store.rebindInputOperation(
        input.chat.chatId,
        input.input.inputId,
        input.operationId,
        handoffOperationId
      )
    ) {
      return false;
    }
    const handoff: PreparedDispatchHandoff = { ledger, ...selection };

    try {
      const callerInjection = await this.#resolveCallerTurnInjection({
        chat: input.chat,
        roleId: input.assignment.role.roleId,
        runtimeId: input.assignment.runtimeId!,
        workspaceDirectory: input.workspaceDirectory,
        permissionMode: input.assignment.settings.permissionMode,
        operationId: handoffOperationId,
        inputId: input.input.inputId
      });
      if (this.#closed) return true;
      if (this.#hasAcceptedStopForInput(input.chat.chatId, input.input.inputId)) {
        const applied = this.#store.markStartFailure(
          input.chat.chatId,
          input.input.inputId,
          handoffOperationId,
          'rejected',
          'interrupted_before_dispatch',
          undefined,
          { convergeStopReason: 'target_not_started' }
        );
        if (applied) {
          await this.#appendRecord(input.chat.chatId, 'input.rejected', {
            inputId: input.input.inputId,
            operationId: handoffOperationId,
            reasonCode: 'interrupted_before_dispatch',
            errorMessage: '已在运行环境启动前停止。'
          });
          if (!this.#closed) await this.#settlePriority(input.chat.chatId);
        }
        return true;
      }
      await this.#trackStart(handoffOperationId, async () => {
        let handoffReceipt: import('@sidera/runtime').ExecutionStartReceipt;
        try {
          handoffReceipt = await this.#runtime.start({
            operationId: handoffOperationId,
            runtimeId: input.assignment.runtimeId!,
            workspaceDirectory: input.workspaceDirectory,
            input: {
              text: handoff.promptText,
              ...(input.images.length === 0 ? {} : { images: input.images })
            },
            settings: withAppendedInstructions(
              input.assignment.settings,
              callerInjection?.appendInstructions
            ),
            ...(handoff.omittedTurnCount > 0
              ? { handoffHistory: capHandoffHistoryForRuntime(handoff.allTurns) }
              : {}),
            ...(callerInjection?.sessionEnvironment === undefined
              ? {}
              : { sessionEnvironment: callerInjection.sessionEnvironment }),
            ...(callerInjection?.prependPath === undefined
              ? {}
              : { prependPath: callerInjection.prependPath })
          });
        } catch (error) {
          if (this.#closed) return;
          const reasonCode = errorReason(error, 'start_unknown');
          const errorMessage = sanitizeErrorMessage(error);
          const applied = this.#store.markStartFailure(
            input.chat.chatId,
            input.input.inputId,
            handoffOperationId,
            'unknown',
            reasonCode
          );
          if (applied) {
            await this.#appendRecord(input.chat.chatId, 'input.unknown', {
              inputId: input.input.inputId,
              operationId: handoffOperationId,
              reasonCode,
              ...(errorMessage === undefined ? {} : { errorMessage })
            });
          }
          return;
        }
        if (this.#closed) return;
        if (handoffReceipt.status === 'accepted' && handoffReceipt.executionId !== undefined) {
          await this.#completeAcceptedStart({
            chatId: input.chat.chatId,
            inputId: input.input.inputId,
            operationId: handoffOperationId,
            receipt: handoffReceipt,
            handoff
          });
          return;
        }
        await this.#applyStartFailureAndRecord(
          armed,
          input.input,
          handoffReceipt,
          { rejected: 'start_rejected', unknown: 'start_unknown' },
          handoffOperationId
        );
      });
      return true;
    } catch (error) {
      if (this.#closed) return true;
      const reasonCode = errorReason(error, 'start_unknown');
      const errorMessage = sanitizeErrorMessage(error);
      const applied = this.#store.markStartFailure(
        input.chat.chatId,
        input.input.inputId,
        handoffOperationId,
        'unknown',
        reasonCode
      );
      if (applied) {
        await this.#appendRecord(input.chat.chatId, 'input.unknown', {
          inputId: input.input.inputId,
          operationId: handoffOperationId,
          reasonCode,
          ...(errorMessage === undefined ? {} : { errorMessage })
        });
      }
      return true;
    }
  }

  async #dispatch(chat: ChatRow): Promise<void> {
    if (this.#closed || chat.status === 'archived' || chat.queuePaused) return;
    if (this.#compactingChats.has(chat.chatId)) return;
    if (this.#directorySwitchingChats.has(chat.chatId)) return;
    if (chat.currentInputId !== undefined || chat.currentExecutionId !== undefined) return;
    const operationId = this.#idFactory();
    const input = this.#store.claimHead(
      chat.chatId,
      operationId,
      chat.stopOperationId
    );
    if (!input) return;
    if (input.kind === 'directory_command') {
      const outcome = await this.#executeDirectoryCommand(chat, input, operationId);
      if (outcome === 'continue' && !this.#closed) {
        const next = this.#store.getChat(chat.chatId);
        if (next !== undefined) {
          await this.#dispatch(next);
        }
      }
      return;
    }

    const claimedChat = this.#store.getChat(chat.chatId) ?? chat;
    let settings = claimedChat.settings;
    let assignment: import('@sidera/catalog').ResolvedExecutionAssignment;
    const resolveAssignment = async (): Promise<
      import('@sidera/catalog').ResolvedExecutionAssignment | undefined
    > => {
      const role = await this.#catalog.getRole({ roleId: claimedChat.roleId });
      if (this.#closed) return undefined;
      return this.#catalog.resolveExecution({
        roleRef: { roleId: role.roleId, revision: role.revision },
        ...(Object.keys(settings).length === 0 ? {} : { overrides: settings })
      });
    };
    try {
      const resolved = await resolveAssignment();
      if (resolved === undefined) return;
      assignment = resolved;
    } catch (error) {
      if (this.#closed) return;
      const reasonCode = errorReason(error, 'chat_not_runnable');
      const errorMessage = sanitizeErrorMessage(error);
      this.#store.markPreDispatchFailure(chat.chatId, input.inputId, reasonCode);
      await this.#appendRecord(chat.chatId, 'input.rejected', {
        inputId: input.inputId,
        operationId,
        reasonCode,
        ...(errorMessage === undefined ? {} : { errorMessage })
      });
      return;
    }

    // Classification and rejection writes stay outside the Catalog catch: a
    // record-write failure must not be reclassified as a Catalog/runnable error.
    // The first-turn boundary is crossed only when the target owns a native
    // Session. A pure busy or an accepted attempt without a Session stays open.
    const preliminaryCrossRuntime =
      claimedChat.nativeSessionRef !== undefined &&
      claimedChat.nativeSessionRef.runtimeId !== assignment.runtimeId;
    let clearedModelOverrides = false;
    if (
      (preliminaryCrossRuntime || claimedChat.pendingHandoff !== undefined) &&
      (settings.model !== undefined || settings.thinking !== undefined) &&
      (preliminaryCrossRuntime || !assignment.runnable)
    ) {
      const { model: _model, thinking: _thinking, ...rest } = settings;
      settings = rest;
      clearedModelOverrides = true;
      try {
        const resolved = await resolveAssignment();
        if (resolved === undefined) return;
        assignment = resolved;
      } catch (error) {
        if (this.#closed) return;
        this.#store.markPreDispatchFailure(
          chat.chatId,
          input.inputId,
          errorReason(error, 'chat_not_runnable')
        );
        await this.#appendRecord(chat.chatId, 'input.rejected', {
          inputId: input.inputId,
          operationId,
          reasonCode: errorReason(error, 'chat_not_runnable')
        });
        return;
      }
    }
    if (
      !assignment.runnable ||
      assignment.runtimeId === undefined ||
      assignment.settings.model === undefined
    ) {
      const reason = assignment.missing.length > 0 ? assignment.missing.join(', ') : 'chat_not_runnable';
      this.#store.markPreDispatchFailure(chat.chatId, input.inputId, reason);
      await this.#appendRecord(chat.chatId, 'input.rejected', {
        inputId: input.inputId,
        operationId,
        reasonCode: 'chat_not_runnable',
        missing: assignment.missing,
        ...(assignment.missing.length > 0 ? { errorMessage: reason } : {})
      });
      return;
    }

    let currentChat = this.#store.getChat(chat.chatId) ?? chat;
    const workspaceDirectory = currentChat.directory ?? this.#defaultWorkspaceDirectory;
    if (currentChat.nativeSessionRef === undefined) {
      const restart = this.#store.latestContextRestart(chat.chatId);
      if (restart !== undefined) {
        const boundary = restart.receipt;
        if (
          boundary === undefined ||
          boundary.roleId !== currentChat.roleId ||
          boundary.directory !== workspaceDirectory
        ) {
          this.#store.markPreDispatchFailure(
            chat.chatId,
            input.inputId,
            'context_evidence_stale'
          );
          await this.#appendRecord(chat.chatId, 'input.rejected', {
            inputId: input.inputId,
            operationId,
            reasonCode: 'context_evidence_stale'
          });
          return;
        }
      }
    }

    const crossingRuntime =
      currentChat.nativeSessionRef !== undefined &&
      currentChat.nativeSessionRef.runtimeId !== assignment.runtimeId;
    if (crossingRuntime) {
      if (
        !clearedModelOverrides &&
        (settings.model !== undefined || settings.thinking !== undefined)
      ) {
        const { model: _model, thinking: _thinking, ...rest } = settings;
        settings = rest;
        clearedModelOverrides = true;
        try {
          const resolved = await resolveAssignment();
          if (resolved === undefined) return;
          assignment = resolved;
        } catch (error) {
          if (this.#closed) return;
          const reasonCode = errorReason(error, 'chat_not_runnable');
          const errorMessage = sanitizeErrorMessage(error);
          this.#store.markPreDispatchFailure(chat.chatId, input.inputId, reasonCode);
          await this.#appendRecord(chat.chatId, 'input.rejected', {
            inputId: input.inputId,
            operationId,
            reasonCode,
            ...(errorMessage === undefined ? {} : { errorMessage })
          });
          return;
        }
        if (
          !assignment.runnable ||
          assignment.runtimeId === undefined ||
          assignment.settings.model === undefined
        ) {
          const reason =
            assignment.missing.length > 0 ? assignment.missing.join(', ') : 'chat_not_runnable';
          this.#store.markPreDispatchFailure(chat.chatId, input.inputId, reason);
          await this.#appendRecord(chat.chatId, 'input.rejected', {
            inputId: input.inputId,
            operationId,
            reasonCode: 'chat_not_runnable',
            missing: assignment.missing,
            ...(assignment.missing.length > 0 ? { errorMessage: reason } : {})
          });
          return;
        }
      }
      const coveredThroughInputId = this.#store.latestCompletedMessageInputId(
        chat.chatId,
        input.queueOrder
      );
      const ledger: ChatPendingHandoff = {
        handoffId: this.#idFactory(),
        reason: 'runtime_switched',
        ...(coveredThroughInputId === undefined ? {} : { coveredThroughInputId }),
        fromRuntimeId: currentChat.nativeSessionRef!.runtimeId,
        createdAt: this.#now()
      };
      const armed = this.#store.armRuntimeHandoff({
        chatId: chat.chatId,
        handoff: ledger,
        clearModelOverrides: true
      });
      if (armed === undefined) return;
      currentChat = armed;
    } else if (currentChat.pendingHandoff !== undefined) {
      if (currentChat.nativeSessionRef !== undefined || clearedModelOverrides) {
        const armed = this.#store.armRuntimeHandoff({
          chatId: chat.chatId,
          handoff: currentChat.pendingHandoff,
          clearModelOverrides: clearedModelOverrides
        });
        if (armed === undefined) return;
        currentChat = armed;
      }
    }

    if (
      !this.#store.markResponsibleRole({
        chatId: chat.chatId,
        inputId: input.inputId,
        operationId,
        roleId: assignment.role.roleId,
        roleRevision: assignment.role.revision,
        runtimeId: assignment.runtimeId!
      })
    ) {
      return;
    }

    try {
      const textAttachments = input.attachments.filter((attachment) =>
        isTextAttachment(attachment)
      );
      const imageAttachments = input.attachments.filter((attachment) =>
        isImageAttachment(attachment)
      );
      let images: import('@sidera/runtime').RuntimeInputImage[] = [];
      if (imageAttachments.length > 0) {
        const root = this.#attachmentRoot();
        let remaining = MAX_INPUT_IMAGE_BYTES;
        try {
          for (const attachment of imageAttachments) {
            if (this.#closed) return;
            const bytes = await readAttachmentImage(root, attachment, remaining);
            remaining -= bytes.length;
            images.push({ mimeType: 'image/png', data: bytes });
          }
          this.#assertOpen();
          if (this.#store.getChat(chat.chatId)?.status === 'archived') {
            throw new ChatModuleError(
              'chat_archived',
              'Archived chats cannot dispatch image inputs.',
              'chat_archived'
            );
          }
        } catch (error) {
          if (this.#closed) return;
          const reasonCode = errorReason(error, 'attachment_unavailable');
          const errorMessage = sanitizeErrorMessage(error);
          this.#store.markPreDispatchFailure(chat.chatId, input.inputId, reasonCode);
          await this.#appendRecord(chat.chatId, 'input.rejected', {
            inputId: input.inputId,
            operationId,
            reasonCode,
            ...(errorMessage === undefined ? {} : { errorMessage })
          });
          return;
        }
      }
      const currentComposedPrompt = composeInputPrompt(
        input.text,
        input.projectRefs,
        textAttachments
      );
      const basePromptBytes = Buffer.byteLength(
        composeInputPrompt(input.text, input.projectRefs, []),
        'utf8'
      );
      const textAttachmentBytes = textAttachments.reduce(
        (sum, attachment) => sum + Buffer.byteLength(attachment.snapshotText, 'utf8'),
        0
      );
      const handoff: PreparedDispatchHandoff | undefined =
        currentChat.pendingHandoff === undefined
          ? undefined
          : {
              ledger: currentChat.pendingHandoff,
              ...this.#buildHandoffSelection({
                chatId: chat.chatId,
                currentInputId: input.inputId,
                ...(currentChat.pendingHandoff.coveredThroughInputId === undefined
                  ? {}
                  : {
                      coveredThroughInputId:
                        currentChat.pendingHandoff.coveredThroughInputId
                    }),
                currentComposedPrompt,
                basePromptBytes,
                imageCount: imageAttachments.length,
                textAttachmentBytes
              })
            };
      const callerInjection = await this.#resolveCallerTurnInjection({
        chat: currentChat,
        roleId: assignment.role.roleId,
        runtimeId: assignment.runtimeId!,
        workspaceDirectory,
        permissionMode: assignment.settings.permissionMode,
        operationId,
        inputId: input.inputId
      });
      if (this.#closed) return;
      if (this.#hasAcceptedStopForInput(chat.chatId, input.inputId)) {
        this.#store.markPreDispatchFailure(
          chat.chatId,
          input.inputId,
          'interrupted_before_dispatch'
        );
        await this.#appendRecord(chat.chatId, 'input.rejected', {
          inputId: input.inputId,
          operationId,
          reasonCode: 'interrupted_before_dispatch',
          errorMessage: '已在运行环境启动前停止。'
        });
        if (!this.#closed) await this.#settlePriority(chat.chatId);
        return;
      }
      await this.#trackStart(operationId, async () => {
        let receipt: import('@sidera/runtime').ExecutionStartReceipt;
        try {
          receipt = await this.#runtime.start({
            operationId,
            runtimeId: assignment.runtimeId!,
            workspaceDirectory,
            input: {
              text: handoff?.promptText ?? currentComposedPrompt,
              ...(images.length === 0 ? {} : { images })
            },
            settings: withAppendedInstructions(
              assignment.settings,
              callerInjection?.appendInstructions
            ),
            ...(currentChat.nativeSessionRef === undefined
              ? {}
              : { nativeSessionRef: currentChat.nativeSessionRef }),
            ...(handoff !== undefined && handoff.omittedTurnCount > 0
              ? { handoffHistory: capHandoffHistoryForRuntime(handoff.allTurns) }
              : {}),
            ...(callerInjection?.sessionEnvironment === undefined
              ? {}
              : { sessionEnvironment: callerInjection.sessionEnvironment }),
            ...(callerInjection?.prependPath === undefined
              ? {}
              : { prependPath: callerInjection.prependPath })
          });
        } catch (error) {
          if (this.#closed) return;
          const reasonCode = errorReason(error, 'start_unknown');
          const errorMessage = sanitizeErrorMessage(error);
          const applied = this.#store.markStartFailure(
            chat.chatId,
            input.inputId,
            operationId,
            'unknown',
            reasonCode
          );
          if (!applied) return;
          await this.#appendRecord(chat.chatId, 'input.unknown', {
            inputId: input.inputId,
            operationId,
            reasonCode,
            ...(errorMessage === undefined ? {} : { errorMessage })
          });
          return;
        }
        if (this.#closed) return;
        if (receipt.status === 'accepted' && receipt.executionId !== undefined) {
          await this.#completeAcceptedStart({
            chatId: chat.chatId,
            inputId: input.inputId,
            operationId,
            receipt,
            ...(handoff === undefined ? {} : { handoff })
          });
        } else {
          if (
            handoff === undefined &&
            receipt.status === 'rejected' &&
            currentChat.nativeSessionRef !== undefined &&
            receipt.reasonCode !== undefined &&
            SESSION_LOST_REASONS.has(receipt.reasonCode)
          ) {
            const recovered = await this.#trySessionLostHandoff({
              chat: currentChat,
              input,
              assignment,
              workspaceDirectory,
              operationId,
              receipt,
              currentComposedPrompt,
              basePromptBytes,
              textAttachmentBytes,
              imageCount: imageAttachments.length,
              images
            });
            if (recovered) return;
          }
          await this.#applyStartFailureAndRecord(
            chat,
            input,
            receipt,
            { rejected: 'start_rejected', unknown: 'start_unknown' },
            operationId
          );
        }
      });
    } catch (error) {
      if (this.#closed) return;
      const reasonCode = errorReason(error, 'start_unknown');
      const errorMessage = sanitizeErrorMessage(error);
      const applied = this.#store.markStartFailure(
        chat.chatId,
        input.inputId,
        operationId,
        'unknown',
        reasonCode
      );
      if (!applied) return;
      await this.#appendRecord(chat.chatId, 'input.unknown', {
        inputId: input.inputId,
        operationId,
        reasonCode,
        ...(errorMessage === undefined ? {} : { errorMessage })
      });
    }
  }


  #applyStartFailure(
    chat: ChatRow,
    input: ChatInputRow,
    receipt: import('@sidera/runtime').ExecutionStartReceipt,
    fallback: { readonly rejected: string; readonly unknown: string },
    operationId: string
  ): StartFailureFact | undefined {
    if (receipt.status === 'busy') {
      const attempt = chat.busyAttempts + 1;
      const delay = Math.min(30_000, this.#pollIntervalMs * 2 ** Math.min(attempt, 7));
      const applied = this.#store.markStartBusy(
        chat.chatId,
        input.inputId,
        operationId,
        new Date(Date.parse(this.#now()) + delay).toISOString(),
        {
          convergeStopReason: 'target_not_started',
          priorityReleaseReason: 'target_start_busy'
        }
      );
      if (!applied) return undefined;
      return {
        kind: 'busy',
        attempt,
        ...(receipt.reasonCode === undefined ? {} : { reasonCode: receipt.reasonCode })
      };
    }
    if (receipt.status === 'rejected') {
      const reasonCode = receipt.reasonCode ?? fallback.rejected;
      const applied = this.#store.markStartFailure(
        chat.chatId,
        input.inputId,
        operationId,
        'rejected',
        reasonCode,
        receipt.executionId,
        { convergeStopReason: 'target_not_started' }
      );
      if (!applied) return undefined;
      return { kind: 'rejected', reasonCode };
    }
    const reasonCode = receipt.reasonCode ?? fallback.unknown;
    const applied = this.#store.markStartFailure(
      chat.chatId,
      input.inputId,
      operationId,
      'unknown',
      reasonCode,
      receipt.executionId
    );
    if (!applied) return undefined;
    return { kind: 'unknown', reasonCode };
  }

  async #interrupt(chat: ChatRow, operationId: string): Promise<ChatStopReceipt> {
    try {
      const stop = await this.#runtime.interrupt(chat.currentExecutionId!, operationId);
      return {
        operationId,
        chatId: chat.chatId,
        status: stop.status,
        ...(stop.reasonCode === undefined ? {} : { reasonCode: stop.reasonCode })
      };
    } catch (error) {
      return {
        operationId,
        chatId: chat.chatId,
        status: 'unknown',
        reasonCode: errorReason(error, 'stop_unknown')
      };
    }
  }

  async #closedFirst(wait: Promise<void>): Promise<boolean> {
    return Promise.race([wait.then(() => false), this.#closeSignal.then(() => true)]);
  }

  #stopReceipt(control: { receiptJson?: string }): ChatStopReceipt {
    if (control.receiptJson !== undefined) {
      return JSON.parse(control.receiptJson) as ChatStopReceipt;
    }
    throw new ChatModuleError('operation_conflict', 'The stop operation has no receipt.', 'operation_conflict');
  }

  #roleSwitchReplay(
    control: { receiptJson?: string },
    expected: RoleSwitchReceiptBinding
  ): ChatRoleSwitchReceipt {
    const receipt = parseRoleSwitchReceipt(control.receiptJson, expected);
    if (receipt === undefined) {
      throw new ChatModuleError(
        'operation_conflict',
        'The role switch operation has no matching receipt.',
        'operation_conflict'
      );
    }
    return { ...receipt, status: 'duplicate' };
  }

  #committedRoleSwitch(
    chatId: string,
    operationId: string,
    requestHash: string,
    toRoleId: string,
    expectedRevision: number
  ): ChatRoleSwitchReceipt | undefined {
    const existing = this.#store.getControl(operationId);
    if (existing === undefined) return undefined;
    if (
      existing.kind !== 'role_switch' ||
      existing.chatId !== chatId ||
      existing.requestHash !== requestHash
    ) {
      throw new ChatModuleError(
        'operation_conflict',
        'The operation id was already used.',
        'operation_conflict'
      );
    }
    return this.#roleSwitchReplay(existing, {
      operationId,
      chatId,
      toRoleId,
      revision: expectedRevision + 1
    });
  }

  #hasPreparingInput(chatId: string): boolean {
    for (const value of this.#preparingInputs.values()) {
      if (value.chatId === chatId) return true;
    }
    return false;
  }

  #persistedInputReceipt(
    chatId: string,
    inputId: string,
    requestHash: string
  ): ChatInputReceipt | undefined {
    const existing = this.#store.getInput(inputId);
    if (existing === undefined) return undefined;
    if (existing.chatId !== chatId || existing.requestHash !== requestHash) {
      throw new ChatModuleError('input_conflict', 'The input id was already used.', 'input_conflict');
    }
    return {
      inputId: existing.inputId,
      chatId,
      status: 'duplicate',
      input: toInputView(existing)
    };
  }

  #bindNativeSessionSafely(
    chatId: string,
    nativeSessionRef: import('@sidera/runtime').NativeSessionRef
  ): void {
    try {
      this.#callerEnvironmentProvider?.bindNativeSession?.({
        chatId,
        nativeSessionRef
      });
    } catch {
      // Caller lease binding must never fail turn state persistence.
    }
  }

  #resolveCallerTurnInjection(input: {
    readonly chat: ChatRow;
    readonly roleId: string;
    readonly runtimeId: string;
    readonly workspaceDirectory: string;
    readonly permissionMode?: import('@sidera/runtime').ExecutionPermissionMode;
    readonly operationId: string;
    readonly inputId: string;
  }) {
    return this.#callerEnvironmentProvider?.resolveTurnEnvironment({
      chatId: input.chat.chatId,
      roleId: input.roleId,
      ...(input.chat.parentChatId === undefined ? {} : { parentChatId: input.chat.parentChatId }),
      workspaceDirectory: input.workspaceDirectory,
      runtimeId: input.runtimeId,
      ...(input.chat.nativeSessionRef === undefined
        ? {}
        : { nativeSessionRef: input.chat.nativeSessionRef }),
      ...(input.permissionMode === undefined ? {} : { permissionMode: input.permissionMode }),
      operationId: input.operationId,
      inputId: input.inputId
    });
  }

  #notifySummaryChanged(chat: ChatSummary, reason: string): void {
    if (this.#closed) return;
    try {
      this.#onChatSummaryChanged?.(chat, reason);
    } catch {
      // Host UI notification errors must never fail chat persistence.
    }
  }

  #abortChatTitleSummary(chatId: string): void {
    const controller = this.#chatTitleSummaryControllers.get(chatId);
    if (controller !== undefined) {
      this.#chatTitleSummaryControllers.delete(chatId);
      controller.abort();
    }
  }

  #extractTurnsForTitleSummary(
    chatId: string,
    includeUnfinishedFallback: boolean
  ): readonly ChatTitleSummaryTurn[] {
    const inputs = this.#store.handoffInputs(chatId);
    const records = this.#store.handoffRecords(chatId);
    const completed = extractCompletedChatTurns(inputs, records);
    if (completed.length > 0) {
      return completed.map((turn) => ({
        turnNumber: turn.turnNumber,
        userText: turn.userText,
        assistantText: turn.assistantText
      }));
    }
    if (!includeUnfinishedFallback) return [];
    const fallbackTurns: ChatTitleSummaryTurn[] = [];
    const messageInputs = inputs
      .filter((item) => item.kind === 'message' && item.status !== 'withdrawn' && item.status !== 'rejected')
      .sort((a, b) => (a.queueOrder === b.queueOrder ? a.createdAt.localeCompare(b.createdAt) : a.queueOrder - b.queueOrder));
    for (const item of messageInputs) {
      if (item.text.trim() === '') continue;
      fallbackTurns.push({
        turnNumber: fallbackTurns.length + 1,
        userText: item.text,
        assistantText: ''
      });
    }
    return fallbackTurns;
  }

  #maybeScheduleAutoTitleSummary(chatId: string, finishedInputId: string): void {
    if (this.#closed || this.#titleSummarizer === undefined) return;
    const finishedInput = this.#store.getInput(finishedInputId);
    if (finishedInput === undefined || finishedInput.kind !== 'message') return;
    const chat = this.#store.getChat(chatId);
    if (chat === undefined || chat.status !== 'active' || chat.titleSource === 'explicit') return;

    const succeededCount = this.#store.countSucceededMessageInputs(chatId);
    if (succeededCount !== 1 && succeededCount !== 2) return;

    const priorAutoCount = Math.max(
      this.#autoSummaryTriggerCount.get(chatId) ?? 0,
      this.#store.countAutoSummaryRenames(chatId)
    );
    if (priorAutoCount >= 2) return;

    const turns = this.#extractTurnsForTitleSummary(chatId, false);
    if (turns.length === 0) return;

    this.#autoSummaryTriggerCount.set(chatId, priorAutoCount + 1);
    this.#abortChatTitleSummary(chatId);

    const controller = new AbortController();
    this.#chatTitleSummaryControllers.set(chatId, controller);
    const onCloseAbort = () => controller.abort();
    if (this.#titleSummaryAbort.signal.aborted) {
      controller.abort();
    } else {
      this.#titleSummaryAbort.signal.addEventListener('abort', onCloseAbort, { once: true });
    }

    const summarizer = this.#titleSummarizer;
    const projectName = projectNameFromDirectory(chat.directory);
    const sanitizeOptions = {
      ...(projectName === undefined ? {} : { projectName }),
      ...(chat.topic === undefined ? {} : { topic: chat.topic }),
      ...(chat.subtopic === undefined ? {} : { subtopic: chat.subtopic })
    };

    let task!: Promise<void>;
    task = (async () => {
      try {
        if (this.#closed || controller.signal.aborted) return;
        const raw = await summarizer.summarize({
          chatId: chat.chatId,
          roleId: chat.roleId,
          currentTitle: chat.title,
          titleSource: chat.titleSource,
          ...(chat.directory === undefined ? {} : { directory: chat.directory }),
          ...(projectName === undefined ? {} : { projectName }),
          ...(chat.topic === undefined ? {} : { topic: chat.topic }),
          ...(chat.subtopic === undefined ? {} : { subtopic: chat.subtopic }),
          turns,
          manual: false,
          signal: controller.signal
        });
        if (this.#closed || controller.signal.aborted) return;
        if (typeof raw !== 'string' || raw.trim() === '') return;
        const sanitized = sanitizeSummarizedTitle(raw, sanitizeOptions);
        if (sanitized === '') return;
        if (this.#closed || controller.signal.aborted) return;

        const applied = this.#store.applyAutoSummaryTitle({
          chatId,
          title: sanitized,
          manual: false,
          now: this.#now()
        });
        if (applied?.record !== undefined && !this.#closed) {
          this.#publishRecord(applied.record);
          this.#notifySummaryChanged(toChatSummary(applied.chat), 'auto_title_summary');
        }
      } catch {
        // Background title summarization is strictly best-effort and never affects chat execution.
      } finally {
        this.#titleSummaryAbort.signal.removeEventListener('abort', onCloseAbort);
        if (this.#chatTitleSummaryControllers.get(chatId) === controller) {
          this.#chatTitleSummaryControllers.delete(chatId);
        }
        this.#pendingTitleSummaries.delete(task);
      }
    })();

    this.#pendingTitleSummaries.add(task);
  }

  #publishRecord(record: ChatRecord): void {
    for (const listener of this.#listeners.get(record.chatId) ?? []) {
      try {
        listener(record);
      } catch {
        // A disconnected SSE listener must not break queue persistence.
      }
    }
  }

  async #appendRecord(
    chatId: string,
    kind: string,
    data: Readonly<Record<string, unknown>>,
    options: { executionId?: string; runtimeSequence?: number; dedupe?: boolean } = {}
  ): Promise<ChatRecord | undefined> {
    if (this.#closed) return undefined;
    const record = this.#store.appendRecord({
      chatId,
      kind,
      data,
      ...(options.executionId === undefined ? {} : { executionId: options.executionId }),
      ...(options.runtimeSequence === undefined
        ? {}
        : { runtimeSequence: options.runtimeSequence }),
      ...(options.dedupe === undefined ? {} : { dedupe: options.dedupe })
    });
    if (record) this.#publishRecord(record);
    return record;
  }
}
