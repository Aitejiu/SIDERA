import type { RuntimeCompactionReceipt } from '@sidera/runtime';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import type {
  ChatDatabase,
  ChatApprovalReplyReceipt,
  ChatCompactReceipt,
  ChatContextRestartReceipt,
  ChatInputStatus,
  ChatLocalCommandName,
  ChatLocalCommandReceipt,
  ChatLocalCommandRecordData,
  ChatLocalCommandResult,
  ChatModuleErrorCode,
  ChatPriorityState,
  ChatRecord,
  ChatRecordsPage,
  ChatRoleSwitchReceipt,
  ChatSearchHit,
  ChatSetDirectoryReceipt,
  ChatShellCommandRecordData,
  ChatShellCommandReceipt,
  ChatSettingsOverrides,
  ChatStatus,
  ChatSummary,
  ChatStopReceipt,
  ChatTitleSource,
  ChatTopicGroupScope,
  ChatInputView,
  ChatAttachmentView,
  ChatProjectRefView
} from './contracts.js';
import {
  publicTodoSummary,
  type ChatTodoSummaryState
} from './todoSummary.js';

export interface ChatPendingHandoff {
  readonly handoffId: string;
  readonly reason:
    | 'runtime_switched'
    | 'role_switched'
    | 'session_lost'
    | 'directory_switched';
  readonly coveredThroughInputId?: string;
  readonly fromRuntimeId?: string;
  readonly originalReasonCode?: string;
  readonly createdAt: string;
}

export interface ChatRow {
  readonly chatId: string;
  readonly roleId: string;
  readonly title: string;
  readonly topic?: string;
  readonly subtopic?: string;
  readonly titleSource: ChatTitleSource;
  readonly directory?: string;
  readonly parentChatId?: string;
  readonly pinnedAt?: string;
  readonly status: ChatStatus;
  readonly queuePaused: boolean;
  readonly settings: ChatSettingsOverrides;
  readonly revision: number;
  readonly currentInputId?: string;
  readonly currentExecutionId?: string;
  readonly currentExecutionState?: string;
  readonly nativeSessionRef?: { readonly runtimeId: string; readonly sessionId: string };
  readonly pendingHandoff?: ChatPendingHandoff;
  readonly todoSummary?: ChatTodoSummaryState;
  readonly runtimeCursor: number;
  readonly busyAttempts: number;
  readonly resumeCurrentExecution: boolean;
  readonly dispatchAfter?: string;
  readonly stopOperationId?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ChatAttachmentRow {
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

export interface ChatInputAttachmentRow extends ChatAttachmentRow {
  readonly snapshotText: string;
}

export interface ChatProjectRefRow {
  readonly relativePath: string;
  readonly lineStart?: number;
  readonly lineEnd?: number;
  readonly rootDirectory: string;
  readonly snapshotText: string;
  readonly snapshotBytes: number;
  readonly snapshotSha256: string;
  readonly observedAt: string;
}

export interface ChatInputRow {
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
  readonly requestHash: string;
  readonly reasonCode?: string;
  readonly priorityOperationId?: string;
  readonly responsibleRoleId?: string;
  readonly responsibleRoleRevision?: number;
  readonly responsibleRuntimeId?: string;
  readonly recoveryAttempted: boolean;
  readonly projectRefs: readonly ChatProjectRefRow[];
  readonly attachments: readonly ChatInputAttachmentRow[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ChatPriorityControlReceipt extends ChatStopReceipt {
  readonly action: 'interrupt_and_send';
  readonly inputId: string;
  readonly expectedCurrentInputId: string;
  readonly priority: ChatPriorityState;
  readonly priorityReason?: string;
  readonly priorityReleaseReason?: string;
}

export interface ChatControlRow {
  readonly operationId: string;
  readonly chatId: string;
  readonly kind: string;
  readonly requestHash: string;
  readonly status: string;
  readonly receiptJson?: string;
  readonly targetInputId?: string;
  readonly targetExecutionId?: string;
  readonly interruptSent: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type ChatShellCommandStoreResult =
  | { readonly status: 'missing' }
  | { readonly status: 'archived' }
  | { readonly status: 'existing'; readonly control: ChatControlRow }
  | {
      readonly status: 'accepted';
      readonly record: ChatRecord;
      readonly receipt: ChatShellCommandReceipt;
    };

export interface ChatLocalCommandSnapshot {
  readonly chat: ChatRow;
  readonly current: ChatInputRow | undefined;
  readonly pendingCount: number;
}

export type ChatLocalCommandStoreResult =
  | { readonly status: 'existing'; readonly control: ChatControlRow }
  | { readonly status: 'missing' }
  | { readonly status: 'archived' }
  | { readonly status: 'inserted'; readonly record: ChatRecord };

export type ChatSetPinnedResult =
  | { readonly status: 'ok'; readonly chat: ChatRow; readonly changed: boolean }
  | { readonly status: 'missing' }
  | { readonly status: 'archived' };

export type ChatUpdateMetadataResult =
  | {
      readonly status: 'ok';
      readonly chat: ChatRow;
      readonly changed: boolean;
      readonly records: readonly ChatRecord[];
    }
  | { readonly status: 'missing' }
  | { readonly status: 'archived' }
  | { readonly status: 'revision' };

export type ChatUnarchiveResult =
  | { readonly status: 'ok'; readonly chat: ChatRow; readonly changed: boolean }
  | { readonly status: 'missing' }
  | { readonly status: 'revision' };

export type ChatDeleteArchivedResult =
  | { readonly status: 'ok' }
  | { readonly status: 'missing' }
  | { readonly status: 'not_archived' }
  | { readonly status: 'revision' };

export type RoleSwitchStoreResult =
  | { readonly status: 'accepted'; readonly receipt: ChatRoleSwitchReceipt; readonly record: ChatRecord }
  | { readonly status: 'duplicate'; readonly receipt: ChatRoleSwitchReceipt }
  | { readonly status: 'conflict' }
  | { readonly status: 'missing' }
  | { readonly status: 'archived' }
  | { readonly status: 'revision' }
  | { readonly status: 'paused' }
  | { readonly status: 'same_role' }
  | {
      readonly status: 'busy';
      readonly reasonCode: 'chat_busy' | 'queue_not_empty' | 'unknown_pending' | 'control_pending';
    };

export type ContextRestartStoreResult =
  | {
      readonly status: 'accepted';
      readonly receipt: ChatContextRestartReceipt;
      readonly record: ChatRecord;
    }
  | { readonly status: 'duplicate'; readonly receipt: ChatContextRestartReceipt }
  | { readonly status: 'conflict' }
  | { readonly status: 'missing' }
  | { readonly status: 'archived' }
  | { readonly status: 'revision' }
  | { readonly status: 'not_paused' }
  | {
      readonly status: 'busy';
      readonly reasonCode: 'context_busy' | 'queue_not_empty' | 'control_pending';
    }
  | {
      readonly status: 'stale';
      readonly reasonCode: 'context_evidence_stale' | 'native_session_missing';
    };

const TERMINAL_EXECUTION_STATES: ReadonlySet<string> = new Set([
  'succeeded',
  'failed',
  'interrupted'
]);

export interface ChatDirectoryCommandRow {
  readonly inputId: string;
  readonly chatId: string;
  readonly requestedPath: string;
  readonly fromDirectory: string;
  readonly targetDirectory: string;
  readonly operationId?: string;
  readonly runtimeId?: string;
  readonly nativeSessionId?: string;
  readonly status: 'moving' | 'succeeded' | 'rejected' | 'unknown';
  readonly reasonCode?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}
function string(value: unknown): string {
  return String(value);
}
function optionalString(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value);
}
function number(value: unknown): number {
  return Number(value);
}
function optionalNumber(value: unknown): number | undefined {
  return value === null || value === undefined ? undefined : Number(value);
}
function bool(value: unknown): boolean {
  return Number(value) === 1;
}
function parseJson(value: unknown): unknown {
  if (typeof value !== 'string' || value === '') return undefined;
  return JSON.parse(value);
}

function pendingHandoffFrom(value: unknown): ChatPendingHandoff | undefined {
  const parsed = parseJson(value);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const raw = parsed as Record<string, unknown>;
  if (
    typeof raw.handoffId !== 'string' ||
    raw.handoffId === '' ||
    (raw.reason !== 'runtime_switched' &&
      raw.reason !== 'role_switched' &&
      raw.reason !== 'session_lost' &&
      raw.reason !== 'directory_switched') ||
    typeof raw.createdAt !== 'string' ||
    raw.createdAt === '' ||
    (raw.coveredThroughInputId !== undefined &&
      typeof raw.coveredThroughInputId !== 'string') ||
    (raw.fromRuntimeId !== undefined && typeof raw.fromRuntimeId !== 'string') ||
    (raw.originalReasonCode !== undefined && typeof raw.originalReasonCode !== 'string')
  ) {
    return undefined;
  }
  return {
    handoffId: raw.handoffId,
    reason: raw.reason,
    ...(raw.coveredThroughInputId === undefined
      ? {}
      : { coveredThroughInputId: raw.coveredThroughInputId }),
    ...(raw.fromRuntimeId === undefined ? {} : { fromRuntimeId: raw.fromRuntimeId }),
    ...(raw.originalReasonCode === undefined
      ? {}
      : { originalReasonCode: raw.originalReasonCode }),
    createdAt: raw.createdAt
  };
}

function parseTitleSource(value: unknown): ChatTitleSource {
  if (
    value === 'default' ||
    value === 'auto_initial' ||
    value === 'auto_summary' ||
    value === 'explicit'
  ) {
    return value;
  }
  return 'default';
}

function normalizeDirForMatch(value: string): string {
  const resolved = path.resolve(value);
  let target = resolved;
  try {
    target = realpathSync(resolved);
  } catch {
    // Non-existent or virtual test paths fall back to path.resolve.
  }
  return target.length > 1 ? target.replace(/[\\/]+$/, '') : target;
}

function matchesDirectoryPrefix(chatDir: string, rootDir: string): boolean {
  if (chatDir === rootDir) return true;
  const prefix = rootDir.endsWith(path.sep) ? rootDir : `${rootDir}${path.sep}`;
  return chatDir.startsWith(prefix);
}

function matchesAnyDirectoryPrefix(chatDir: string, rootDirs: readonly string[]): boolean {
  for (const root of rootDirs) {
    if (matchesDirectoryPrefix(chatDir, root)) return true;
  }
  return false;
}

function chatRow(value: unknown): ChatRow {
  const row = record(value);
  return {
    chatId: string(row.chat_id),
    roleId: string(row.role_id),
    title: string(row.title),
    topic: optionalString(row.topic),
    subtopic: optionalString(row.subtopic),
    titleSource: parseTitleSource(row.title_source),
    directory: optionalString(row.directory),
    parentChatId: optionalString(row.parent_chat_id),
    pinnedAt: optionalString(row.pinned_at),
    status: string(row.status) as ChatStatus,
    queuePaused: bool(row.queue_paused),
    settings: (parseJson(row.settings_json) as ChatSettingsOverrides | undefined) ?? {},
    revision: number(row.revision),
    currentInputId: optionalString(row.current_input_id),
    currentExecutionId: optionalString(row.current_execution_id),
    currentExecutionState: optionalString(row.current_execution_state),
    nativeSessionRef: parseJson(row.native_session_ref_json) as
      | { runtimeId: string; sessionId: string }
      | undefined,
    pendingHandoff: pendingHandoffFrom(row.pending_handoff_json),
    todoSummary: (parseJson(row.todo_summary_json) as ChatTodoSummaryState | undefined),
    runtimeCursor: number(row.runtime_cursor),
    busyAttempts: number(row.busy_attempts ?? 0),
    resumeCurrentExecution: bool(row.resume_current_execution ?? 0),
    dispatchAfter: optionalString(row.dispatch_after),
    stopOperationId: optionalString(row.stop_operation_id),
    createdAt: string(row.created_at),
    updatedAt: string(row.updated_at)
  };
}

function inputRow(value: unknown): ChatInputRow {
  const row = record(value);
  return {
    inputId: string(row.input_id),
    chatId: string(row.chat_id),
    kind: string(row.kind) as 'message' | 'directory_command',
    text: string(row.text),
    status: string(row.status) as ChatInputStatus,
    queueOrder: number(row.queue_order),
    revision: number(row.revision),
    operationId: optionalString(row.operation_id),
    executionId: optionalString(row.execution_id),
    attemptOfInputId: optionalString(row.attempt_of_input_id),
    requestHash: string(row.request_hash),
    reasonCode: optionalString(row.reason_code),
    priorityOperationId: optionalString(row.priority_operation_id),
    responsibleRoleId: optionalString(row.responsible_role_id),
    responsibleRoleRevision: optionalNumber(row.responsible_role_revision),
    responsibleRuntimeId: optionalString(row.responsible_runtime_id),
    recoveryAttempted: bool(row.recovery_attempted ?? 0),
    projectRefs: [],
    attachments: [],
    createdAt: string(row.created_at),
    updatedAt: string(row.updated_at)
  };
}

function recordRow(value: unknown): ChatRecord {
  const row = record(value);
  return {
    chatId: string(row.chat_id),
    sequence: number(row.sequence),
    kind: string(row.kind),
    data: (parseJson(row.data_json) as Readonly<Record<string, unknown>> | undefined) ?? {},
    executionId: optionalString(row.execution_id),
    runtimeSequence:
      row.runtime_sequence === null || row.runtime_sequence === undefined
        ? undefined
        : number(row.runtime_sequence),
    createdAt: string(row.created_at)
  };
}

function directoryCommandRow(value: unknown): ChatDirectoryCommandRow {
  const row = record(value);
  return {
    inputId: string(row.input_id),
    chatId: string(row.chat_id),
    requestedPath: string(row.requested_path),
    fromDirectory: string(row.from_directory),
    targetDirectory: string(row.target_directory),
    operationId: optionalString(row.operation_id),
    runtimeId: optionalString(row.runtime_id),
    nativeSessionId: optionalString(row.native_session_id),
    status: string(row.status) as ChatDirectoryCommandRow['status'],
    reasonCode: optionalString(row.reason_code),
    createdAt: string(row.created_at),
    updatedAt: string(row.updated_at)
  };
}

function controlRow(value: unknown): ChatControlRow {
  const row = record(value);
  return {
    operationId: string(row.operation_id),
    chatId: string(row.chat_id),
    kind: string(row.kind),
    requestHash: string(row.request_hash),
    status: string(row.status),
    receiptJson: optionalString(row.receipt_json),
    targetInputId: optionalString(row.target_input_id),
    targetExecutionId: optionalString(row.target_execution_id),
    interruptSent: bool(row.interrupt_sent ?? 0),
    createdAt: string(row.created_at),
    updatedAt: string(row.updated_at)
  };
}

export function parseSetDirectoryReceipt(
  value: string | undefined
): ChatSetDirectoryReceipt | undefined {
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
    typeof receipt.operationId !== 'string' ||
    typeof receipt.chatId !== 'string' ||
    (receipt.status !== 'accepted' && receipt.status !== 'duplicate') ||
    typeof receipt.changed !== 'boolean' ||
    typeof receipt.handoffArmed !== 'boolean' ||
    typeof receipt.chat !== 'object' ||
    receipt.chat === null
  ) {
    return undefined;
  }
  return parsed as unknown as ChatSetDirectoryReceipt;
}

export function parseApprovalControlReceipt(
  value: string | undefined
): ChatApprovalReplyReceipt | undefined {
  if (value === undefined) return undefined;
  try {
    const raw = JSON.parse(value) as Partial<ChatApprovalReplyReceipt> | null;
    if (
      raw === null ||
      typeof raw.operationId !== 'string' ||
      typeof raw.chatId !== 'string' ||
      typeof raw.inputId !== 'string' ||
      typeof raw.executionId !== 'string' ||
      typeof raw.requestId !== 'string' ||
      raw.requestId === '' ||
      (raw.decision !== 'once' && raw.decision !== 'reject') ||
      (raw.status !== 'accepted' && raw.status !== 'unknown')
    ) {
      return undefined;
    }
    return {
      operationId: raw.operationId,
      chatId: raw.chatId,
      inputId: raw.inputId,
      executionId: raw.executionId,
      requestId: raw.requestId,
      decision: raw.decision,
      status: raw.status,
      ...(typeof raw.reasonCode === 'string' ? { reasonCode: raw.reasonCode } : {})
    };
  } catch {
    return undefined;
  }
}

export interface RoleSwitchReceiptBinding {
  readonly operationId: string;
  readonly chatId: string;
  readonly toRoleId: string;
  /** The chat revision expected after this operation commits. */
  readonly revision: number;
}

export function parseRoleSwitchReceipt(
  value: string | undefined,
  expected?: RoleSwitchReceiptBinding
): ChatRoleSwitchReceipt | undefined {
  if (value === undefined) return undefined;
  try {
    const raw = JSON.parse(value) as Partial<ChatRoleSwitchReceipt> | null;
    if (
      raw === null ||
      typeof raw.operationId !== 'string' ||
      typeof raw.chatId !== 'string' ||
      raw.status !== 'accepted' ||
      typeof raw.fromRoleId !== 'string' ||
      raw.fromRoleId === '' ||
      typeof raw.toRoleId !== 'string' ||
      raw.toRoleId === '' ||
      typeof raw.targetRoleRevision !== 'number' ||
      !Number.isInteger(raw.targetRoleRevision) ||
      raw.targetRoleRevision < 1 ||
      typeof raw.runtimeId !== 'string' ||
      raw.runtimeId === '' ||
      typeof raw.revision !== 'number' ||
      !Number.isInteger(raw.revision) ||
      raw.revision < 1
    ) {
      return undefined;
    }
    const receipt: ChatRoleSwitchReceipt = {
      operationId: raw.operationId,
      chatId: raw.chatId,
      status: 'accepted',
      fromRoleId: raw.fromRoleId,
      toRoleId: raw.toRoleId,
      targetRoleRevision: raw.targetRoleRevision,
      runtimeId: raw.runtimeId,
      revision: raw.revision
    };
    if (
      expected !== undefined &&
      (receipt.operationId !== expected.operationId ||
        receipt.chatId !== expected.chatId ||
        receipt.toRoleId !== expected.toRoleId ||
        receipt.revision !== expected.revision)
    ) {
      return undefined;
    }
    return receipt;
  } catch {
    return undefined;
  }
}

export interface ContextRestartReceiptBinding {
  readonly operationId: string;
  readonly chatId: string;
  readonly revision: number;
  readonly fromNativeSessionRef: { readonly runtimeId: string; readonly sessionId: string };
  readonly unavailableInputId: string;
  readonly unavailableExecutionId?: string;
  readonly roleId?: string;
  readonly runtimeId?: string;
  readonly directory?: string;
}

export function parseContextRestartReceipt(
  value: string | undefined,
  expected?: ContextRestartReceiptBinding
): ChatContextRestartReceipt | undefined {
  if (value === undefined) return undefined;
  try {
    const raw = JSON.parse(value) as Partial<ChatContextRestartReceipt> | null;
    if (
      raw === null ||
      typeof raw.operationId !== 'string' ||
      raw.operationId === '' ||
      typeof raw.chatId !== 'string' ||
      raw.chatId === '' ||
      (raw.status !== 'accepted' && raw.status !== 'duplicate') ||
      typeof raw.revision !== 'number' ||
      !Number.isInteger(raw.revision) ||
      raw.revision < 1 ||
      raw.fromNativeSessionRef === null ||
      typeof raw.fromNativeSessionRef !== 'object' ||
      typeof raw.fromNativeSessionRef.runtimeId !== 'string' ||
      raw.fromNativeSessionRef.runtimeId === '' ||
      typeof raw.fromNativeSessionRef.sessionId !== 'string' ||
      raw.fromNativeSessionRef.sessionId === '' ||
      typeof raw.unavailableInputId !== 'string' ||
      raw.unavailableInputId === '' ||
      typeof raw.unavailableExecutionId !== 'string' ||
      raw.unavailableExecutionId === '' ||
      typeof raw.boundarySequence !== 'number' ||
      !Number.isInteger(raw.boundarySequence) ||
      raw.boundarySequence < 1 ||
      typeof raw.roleId !== 'string' ||
      raw.roleId === '' ||
      typeof raw.runtimeId !== 'string' ||
      raw.runtimeId === '' ||
      typeof raw.directory !== 'string' ||
      raw.directory === '' ||
      raw.reasonCode !== 'session_resume_not_found' ||
      raw.queuePaused !== true ||
      raw.next !== 'explicit_input_and_resume'
    ) {
      return undefined;
    }
    const receipt: ChatContextRestartReceipt = {
      operationId: raw.operationId,
      chatId: raw.chatId,
      status: raw.status,
      revision: raw.revision,
      fromNativeSessionRef: {
        runtimeId: raw.fromNativeSessionRef.runtimeId,
        sessionId: raw.fromNativeSessionRef.sessionId
      },
      unavailableInputId: raw.unavailableInputId,
      unavailableExecutionId: raw.unavailableExecutionId,
      boundarySequence: raw.boundarySequence,
      roleId: raw.roleId,
      runtimeId: raw.runtimeId,
      directory: raw.directory,
      reasonCode: 'session_resume_not_found',
      queuePaused: true,
      next: 'explicit_input_and_resume'
    };
    if (
      expected !== undefined &&
      (receipt.operationId !== expected.operationId ||
        receipt.chatId !== expected.chatId ||
        receipt.revision !== expected.revision ||
        receipt.fromNativeSessionRef.runtimeId !== expected.fromNativeSessionRef.runtimeId ||
        receipt.fromNativeSessionRef.sessionId !== expected.fromNativeSessionRef.sessionId ||
        receipt.unavailableInputId !== expected.unavailableInputId ||
        (expected.unavailableExecutionId !== undefined &&
          receipt.unavailableExecutionId !== expected.unavailableExecutionId) ||
        (expected.roleId !== undefined && receipt.roleId !== expected.roleId) ||
        (expected.runtimeId !== undefined && receipt.runtimeId !== expected.runtimeId) ||
        (expected.directory !== undefined && receipt.directory !== expected.directory))
    ) {
      return undefined;
    }
    return receipt;
  } catch {
    return undefined;
  }
}

export function parsePriorityControlReceipt(
  value: string | undefined
): ChatPriorityControlReceipt | undefined {
  if (value === undefined) return undefined;
  let raw: Record<string, unknown>;
  try {
    raw = record(JSON.parse(value));
  } catch {
    return undefined;
  }
  if (
    raw.action !== 'interrupt_and_send' ||
    typeof raw.inputId !== 'string' ||
    typeof raw.expectedCurrentInputId !== 'string' ||
    (raw.priority !== 'selected' &&
      raw.priority !== 'waiting_directory' &&
      raw.priority !== 'consumed' &&
      raw.priority !== 'cancelled')
  ) {
    return undefined;
  }
  return raw as unknown as ChatPriorityControlReceipt;
}

export function toChatSummary(row: ChatRow): ChatSummary {
  return {
    chatId: row.chatId,
    roleId: row.roleId,
    title: row.title,
    ...(row.topic === undefined ? {} : { topic: row.topic }),
    ...(row.subtopic === undefined ? {} : { subtopic: row.subtopic }),
    titleSource: row.titleSource,
    ...(row.directory === undefined ? {} : { directory: row.directory }),
    ...(row.parentChatId === undefined ? {} : { parentChatId: row.parentChatId }),
    ...(row.pinnedAt === undefined ? {} : { pinnedAt: row.pinnedAt }),
    status: row.status,
    queuePaused: row.queuePaused,
    settings: row.settings,
    revision: row.revision,
    ...(row.currentInputId === undefined ? {} : { currentInputId: row.currentInputId }),
    ...(row.currentExecutionId === undefined
      ? {}
      : { currentExecutionId: row.currentExecutionId }),
    ...(row.currentExecutionState === undefined
      ? {}
      : { currentExecutionState: row.currentExecutionState as ChatSummary['currentExecutionState'] }),
    ...(row.nativeSessionRef === undefined ? {} : { nativeSessionRef: row.nativeSessionRef }),
    ...(row.todoSummary === undefined
      ? {}
      : (() => {
          const summary = publicTodoSummary(row.todoSummary);
          return summary === undefined ? {} : { todoSummary: summary };
        })()),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

export function toInputView(row: ChatInputRow): ChatInputView {
  return {
    inputId: row.inputId,
    chatId: row.chatId,
    kind: row.kind,
    text: row.text,
    status: row.status,
    queueOrder: row.queueOrder,
    revision: row.revision,
    ...(row.attachments.length === 0
      ? {}
      : {
          attachments: row.attachments.map((attachment): ChatAttachmentView => ({
            attachmentId: attachment.attachmentId,
            chatId: attachment.chatId,
            clientUploadId: attachment.clientUploadId,
            filename: attachment.filename,
            contentType: attachment.contentType,
            sizeBytes: attachment.sizeBytes,
            sha256: attachment.sha256,
            createdAt: attachment.createdAt,
            updatedAt: attachment.updatedAt
          }))
        }),
    ...(row.projectRefs.length === 0
      ? {}
      : {
          projectRefs: row.projectRefs.map((ref): ChatProjectRefView => ({
            relativePath: ref.relativePath,
            ...(ref.lineStart === undefined ? {} : { lineStart: ref.lineStart }),
            ...(ref.lineEnd === undefined ? {} : { lineEnd: ref.lineEnd }),
            bytes: ref.snapshotBytes,
            sha256: ref.snapshotSha256
          }))
        }),
    ...(row.operationId === undefined ? {} : { operationId: row.operationId }),
    ...(row.executionId === undefined ? {} : { executionId: row.executionId }),
    ...(row.attemptOfInputId === undefined
      ? {}
      : { attemptOfInputId: row.attemptOfInputId }),
    ...(row.reasonCode === undefined ? {} : { reasonCode: row.reasonCode }),
    ...(row.priorityOperationId === undefined ? {} : { priority: true as const }),
    ...(row.responsibleRoleId === undefined ||
    row.responsibleRoleRevision === undefined ||
    row.responsibleRuntimeId === undefined
      ? {}
      : {
          responsibleRole: {
            roleId: row.responsibleRoleId,
            roleRevision: row.responsibleRoleRevision,
            runtimeId: row.responsibleRuntimeId
          }
        }),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

export class ChatStore {
  readonly #db: ChatDatabase;
  readonly #now: () => string;
  readonly #hasTopicColumns: boolean;

  constructor(db: ChatDatabase, now: () => string) {
    this.#db = db;
    this.#now = now;
    this.#hasTopicColumns = this.#detectTopicColumns();
  }

  #detectTopicColumns(): boolean {
    try {
      const cols = this.#db.prepare('PRAGMA table_info(chat_chats)').all() as Array<{
        readonly name?: unknown;
      }>;
      const names = new Set(cols.map((col) => String(col.name ?? '')));
      return names.has('topic') && names.has('subtopic') && names.has('title_source');
    } catch {
      return false;
    }
  }

  createChat(input: {
    chatId: string;
    roleId: string;
    title: string;
    topic?: string;
    subtopic?: string;
    titleSource?: ChatTitleSource;
    directory?: string;
    parentChatId?: string;
    settings: ChatSettingsOverrides;
    now: string;
  }): ChatRow | undefined {
    return this.#db.transaction((): ChatRow | undefined => {
      if (input.parentChatId !== undefined) {
        const parent = this.#db
          .prepare('SELECT 1 AS present FROM chat_chats WHERE chat_id = ?')
          .get(input.parentChatId);
        if (parent === undefined) return undefined;
      }
      const extraCols: string[] = [];
      const extraVals: unknown[] = [];
      if (input.parentChatId !== undefined) {
        extraCols.push('parent_chat_id');
        extraVals.push(input.parentChatId);
      }
      if (this.#hasTopicColumns) {
        if (input.topic !== undefined) {
          extraCols.push('topic');
          extraVals.push(input.topic);
        }
        if (input.subtopic !== undefined) {
          extraCols.push('subtopic');
          extraVals.push(input.subtopic);
        }
        extraCols.push('title_source');
        extraVals.push(input.titleSource ?? 'default');
      }
      const extraColSql = extraCols.length === 0 ? '' : `, ${extraCols.join(', ')}`;
      const extraPlaceholderSql = extraCols.length === 0 ? '' : `, ${extraCols.map(() => '?').join(', ')}`;
      this.#db
        .prepare(
          `INSERT INTO chat_chats
           (chat_id, role_id, title, directory${extraColSql}, status, queue_paused, settings_json,
            revision, created_at, updated_at)
           VALUES (?, ?, ?, ?${extraPlaceholderSql}, 'active', 0, ?, 1, ?, ?)`
        )
        .run(
          input.chatId,
          input.roleId,
          input.title,
          input.directory ?? null,
          ...extraVals,
          JSON.stringify(input.settings),
          input.now,
          input.now
        );
      return this.getChat(input.chatId);
    })();
  }

  getChat(chatId: string): ChatRow | undefined {
    const row = this.#db.prepare('SELECT * FROM chat_chats WHERE chat_id = ?').get(chatId);
    return row === undefined ? undefined : chatRow(row);
  }

  listChats(includeArchived: boolean): ChatRow[] {
    const rows = includeArchived
      ? this.#db.prepare('SELECT * FROM chat_chats ORDER BY created_at ASC, chat_id ASC').all()
      : this.#db
          .prepare("SELECT * FROM chat_chats WHERE status = 'active' ORDER BY created_at ASC, chat_id ASC")
          .all();
    return rows.map(chatRow);
  }

  renameChat(chatId: string, expectedRevision: number, title: string): ChatRow | undefined {
    const now = this.#now();
    const titleSourceClause = this.#hasTopicColumns ? ", title_source = 'explicit'" : '';
    const result = this.#db
      .prepare(
        `UPDATE chat_chats SET title = ?${titleSourceClause}, revision = revision + 1, updated_at = ?
         WHERE chat_id = ? AND revision = ?`
      )
      .run(title, now, chatId, expectedRevision);
    return result.changes === 1 ? this.getChat(chatId) : undefined;
  }

  /** Conflict-free rename for a live chat; archived rows are never touched. */
  renameChatUnconditional(chatId: string, title: string): ChatRow | undefined {
    const now = this.#now();
    const titleSourceClause = this.#hasTopicColumns ? ", title_source = 'explicit'" : '';
    const result = this.#db
      .prepare(
        `UPDATE chat_chats SET title = ?${titleSourceClause}, revision = revision + 1, updated_at = ?
         WHERE chat_id = ? AND status = 'active'`
      )
      .run(title, now, chatId);
    return result.changes === 1 ? this.getChat(chatId) : undefined;
  }

  updateChatMetadata(input: {
    readonly chatId: string;
    readonly expectedRevision?: number;
    readonly title?: string;
    readonly topic?: string | null;
    readonly subtopic?: string | null;
  }): ChatUpdateMetadataResult {
    return this.#db.transaction((): ChatUpdateMetadataResult => {
      const chat = this.getChat(input.chatId);
      if (chat === undefined) return { status: 'missing' };
      if (chat.status === 'archived') return { status: 'archived' };
      if (input.expectedRevision !== undefined && chat.revision !== input.expectedRevision) {
        return { status: 'revision' };
      }
      const nextTitle = input.title === undefined ? chat.title : input.title;
      const nextTitleSource: ChatTitleSource =
        input.title !== undefined ? 'explicit' : chat.titleSource;
      const nextTopic =
        input.topic === undefined ? chat.topic : input.topic === null ? undefined : input.topic;
      const nextSubtopic =
        input.subtopic === undefined
          ? chat.subtopic
          : input.subtopic === null
            ? undefined
            : input.subtopic;

      const titleChanged = nextTitle !== chat.title;
      const titleSourceChanged = this.#hasTopicColumns && nextTitleSource !== chat.titleSource;
      const topicChanged = this.#hasTopicColumns && nextTopic !== chat.topic;
      const subtopicChanged = this.#hasTopicColumns && nextSubtopic !== chat.subtopic;

      if (!titleChanged && !titleSourceChanged && !topicChanged && !subtopicChanged) {
        return { status: 'ok', chat, changed: false, records: [] };
      }

      const now = this.#now();
      if (this.#hasTopicColumns) {
        const res = this.#db
          .prepare(
            `UPDATE chat_chats
             SET title = ?, topic = ?, subtopic = ?, title_source = ?,
                 revision = revision + 1, updated_at = ?
             WHERE chat_id = ? AND status = 'active'${
               input.expectedRevision === undefined ? '' : ' AND revision = ?'
             }`
          )
          .run(
            nextTitle,
            nextTopic ?? null,
            nextSubtopic ?? null,
            nextTitleSource,
            now,
            input.chatId,
            ...(input.expectedRevision === undefined ? [] : [input.expectedRevision])
          );
        if (res.changes !== 1) return { status: 'revision' };
      } else {
        const res = this.#db
          .prepare(
            `UPDATE chat_chats
             SET title = ?, revision = revision + 1, updated_at = ?
             WHERE chat_id = ? AND status = 'active'${
               input.expectedRevision === undefined ? '' : ' AND revision = ?'
             }`
          )
          .run(
            nextTitle,
            now,
            input.chatId,
            ...(input.expectedRevision === undefined ? [] : [input.expectedRevision])
          );
        if (res.changes !== 1) return { status: 'revision' };
      }

      const updated = this.getChat(input.chatId);
      if (updated === undefined) return { status: 'missing' };

      const records: ChatRecord[] = [];
      if (titleChanged) {
        const rec = this.#appendRecordRow({
          chatId: input.chatId,
          kind: 'chat.renamed',
          data: {
            title: updated.title,
            revision: updated.revision,
            titleSource: updated.titleSource
          }
        });
        if (rec !== undefined) records.push(rec);
      }
      if (topicChanged || subtopicChanged) {
        const rec = this.#appendRecordRow({
          chatId: input.chatId,
          kind: 'chat.metadata_updated',
          data: {
            ...(topicChanged ? { topic: updated.topic ?? null } : {}),
            ...(subtopicChanged ? { subtopic: updated.subtopic ?? null } : {}),
            revision: updated.revision
          }
        });
        if (rec !== undefined) records.push(rec);
      }
      return { status: 'ok', chat: updated, changed: true, records };
    })();
  }

  renameChatTopicGroup(input: {
    readonly scope: ChatTopicGroupScope;
    readonly chatIds?: readonly string[];
    readonly directory?: string | null;
    readonly directories?: readonly string[];
    readonly fromValue?: string | null;
    readonly toValue: string | null;
    readonly includeArchived?: boolean;
  }): { readonly chats: readonly ChatRow[]; readonly records: readonly ChatRecord[] } {
    if (!this.#hasTopicColumns) {
      return { chats: [], records: [] };
    }
    return this.#db.transaction(() => {
      const candidates = this.listChats(input.includeArchived === true);
      const idFilter = input.chatIds === undefined ? undefined : new Set(input.chatIds);
      const dirsFilter =
        input.directories !== undefined && input.directories.length > 0
          ? [...new Set(input.directories.map(normalizeDirForMatch))]
          : undefined;
      const singleDirFilter =
        input.directory === undefined
          ? undefined
          : input.directory === null
            ? null
            : normalizeDirForMatch(input.directory);

      const matched = candidates.filter((chat) => {
        if (idFilter !== undefined && !idFilter.has(chat.chatId)) return false;
        if (dirsFilter !== undefined) {
          if (chat.directory === undefined) return false;
          const chatDir = normalizeDirForMatch(chat.directory);
          if (!matchesAnyDirectoryPrefix(chatDir, dirsFilter)) return false;
        } else if (singleDirFilter !== undefined) {
          if (singleDirFilter === null) {
            if (chat.directory !== undefined) return false;
          } else {
            if (chat.directory === undefined) return false;
            const chatDir = normalizeDirForMatch(chat.directory);
            if (!matchesDirectoryPrefix(chatDir, singleDirFilter)) {
              return false;
            }
          }
        }
        if (input.fromValue !== undefined) {
          const current = input.scope === 'topic' ? chat.topic : chat.subtopic;
          if (input.fromValue === null) {
            if (current !== undefined) return false;
          } else if (current !== input.fromValue) {
            return false;
          }
        }
        return true;
      });

      const column = input.scope === 'topic' ? 'topic' : 'subtopic';
      const targetNormalized = input.toValue === null ? undefined : input.toValue;
      const now = this.#now();
      const updatedChats: ChatRow[] = [];
      const records: ChatRecord[] = [];
      const stmt = this.#db.prepare(
        `UPDATE chat_chats
         SET ${column} = ?, revision = revision + 1, updated_at = ?
         WHERE chat_id = ?`
      );

      for (const chat of matched) {
        const current = input.scope === 'topic' ? chat.topic : chat.subtopic;
        if (current === targetNormalized) continue;
        stmt.run(input.toValue, now, chat.chatId);
        const updated = this.getChat(chat.chatId);
        if (updated === undefined) continue;
        updatedChats.push(updated);
        const rec = this.#appendRecordRow({
          chatId: chat.chatId,
          kind: 'chat.metadata_updated',
          data: {
            [input.scope]: input.toValue,
            groupRename: true,
            revision: updated.revision
          }
        });
        if (rec !== undefined) records.push(rec);
      }

      return { chats: updatedChats, records };
    })();
  }

  setPinned(
    chatId: string,
    pinned: boolean
  ): ChatSetPinnedResult {
    return this.#db.transaction((): ChatSetPinnedResult => {
      const chat = this.getChat(chatId);
      if (chat === undefined) return { status: 'missing' };
      if (chat.status === 'archived') return { status: 'archived' };
      if (pinned && chat.pinnedAt !== undefined) return { status: 'ok', chat, changed: false };
      if (!pinned && chat.pinnedAt === undefined) return { status: 'ok', chat, changed: false };
      const now = this.#now();
      this.#db
        .prepare(
          `UPDATE chat_chats
           SET pinned_at = ?, revision = revision + 1, updated_at = ?
           WHERE chat_id = ? AND status = 'active'`
        )
        .run(pinned ? now : null, now, chatId);
      const updated = this.getChat(chatId);
      return updated === undefined
        ? { status: 'missing' }
        : { status: 'ok', chat: updated, changed: true };
    })();
  }

  unarchive(
    chatId: string,
    expectedRevision?: number
  ): ChatUnarchiveResult {
    return this.#db.transaction((): ChatUnarchiveResult => {
      const chat = this.getChat(chatId);
      if (chat === undefined) return { status: 'missing' };
      if (expectedRevision !== undefined && chat.revision !== expectedRevision) {
        return { status: 'revision' };
      }
      if (chat.status === 'active') return { status: 'ok', chat, changed: false };
      // Restore the queue only when nothing is waiting and no unbound explicit
      // context boundary remains; otherwise keep the safety pause.
      const pending = this.#db
        .prepare(
          `SELECT 1 AS present FROM chat_inputs
           WHERE chat_id = ? AND status IN ('pending','preparing') LIMIT 1`
        )
        .get(chatId);
      const boundary =
        chat.nativeSessionRef === undefined
          ? this.#db
              .prepare(
                `SELECT 1 AS present FROM chat_controls
                 WHERE chat_id = ? AND kind = 'context_restart' AND status = 'accepted'
                 LIMIT 1`
              )
              .get(chatId)
          : undefined;
      const queuePaused = pending !== undefined || boundary !== undefined;
      const now = this.#now();
      this.#db
        .prepare(
          `UPDATE chat_chats
           SET status = 'active', queue_paused = ?, revision = revision + 1, updated_at = ?
           WHERE chat_id = ? AND status = 'archived'`
        )
        .run(queuePaused ? 1 : 0, now, chatId);
      const updated = this.getChat(chatId);
      return updated === undefined
        ? { status: 'missing' }
        : { status: 'ok', chat: updated, changed: true };
    })();
  }

  deleteArchived(
    chatId: string,
    expectedRevision?: number
  ): ChatDeleteArchivedResult {
    return this.#db.transaction((): ChatDeleteArchivedResult => {
      const chat = this.getChat(chatId);
      if (chat === undefined) return { status: 'missing' };
      if (chat.status !== 'archived') return { status: 'not_archived' };
      if (expectedRevision !== undefined && chat.revision !== expectedRevision) {
        return { status: 'revision' };
      }
      // Detach children first so they survive as top-level chats.
      this.#db
        .prepare('UPDATE chat_chats SET parent_chat_id = NULL WHERE parent_chat_id = ?')
        .run(chatId);
      this.#db
        .prepare(
          `DELETE FROM chat_input_project_refs
           WHERE input_id IN (SELECT input_id FROM chat_inputs WHERE chat_id = ?)`
        )
        .run(chatId);
      this.#db
        .prepare(
          `DELETE FROM chat_input_attachments
           WHERE input_id IN (SELECT input_id FROM chat_inputs WHERE chat_id = ?)`
        )
        .run(chatId);
      this.#db.prepare('DELETE FROM chat_attachments WHERE chat_id = ?').run(chatId);
      this.#db.prepare('DELETE FROM chat_directory_commands WHERE chat_id = ?').run(chatId);
      this.#db.prepare('DELETE FROM chat_controls WHERE chat_id = ?').run(chatId);
      this.#db.prepare('DELETE FROM chat_records WHERE chat_id = ?').run(chatId);
      this.#db.prepare('DELETE FROM chat_inputs WHERE chat_id = ?').run(chatId);
      this.#db
        .prepare("DELETE FROM chat_chats WHERE chat_id = ? AND status = 'archived'")
        .run(chatId);
      return { status: 'ok' };
    })();
  }

  archiveChat(chatId: string, expectedRevision: number): ChatRow | undefined {
    const now = this.#now();
    const result = this.#db
      .prepare(
        `UPDATE chat_chats
         SET status = 'archived', queue_paused = 1, revision = revision + 1, updated_at = ?
         WHERE chat_id = ? AND revision = ? AND current_input_id IS NULL AND current_execution_id IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM chat_controls c
             WHERE c.chat_id = chat_chats.chat_id AND c.kind = 'compact' AND c.status = 'preparing'
           )`
      )
      .run(now, chatId, expectedRevision);
    return result.changes === 1 ? this.getChat(chatId) : undefined;
  }

  hasActiveCompactControl(chatId: string): boolean {
    const row = this.#db
      .prepare(
        `SELECT 1 AS present FROM chat_controls
         WHERE chat_id = ? AND kind = 'compact' AND status = 'preparing' LIMIT 1`
      )
      .get(chatId);
    return row !== undefined;
  }

  recoverInterruptedCompacts(): void {
    this.#db.transaction(() => {
      const pending = this.#db
        .prepare(
          `SELECT operation_id, chat_id, receipt_json
           FROM chat_controls
           WHERE kind = 'compact' AND status = 'preparing'`
        )
        .all();
      const now = this.#now();
      const update = this.#db.prepare(
        `UPDATE chat_controls
         SET status = 'unknown', receipt_json = ?, updated_at = ?
         WHERE operation_id = ? AND kind = 'compact' AND status = 'preparing'`
      );
      for (const raw of pending) {
        const row = record(raw);
        const operationId = string(row.operation_id);
        const chatId = string(row.chat_id);
        const existingReceipt = parseJson(optionalString(row.receipt_json)) as
          | { readonly nativeSessionRef?: { readonly runtimeId: string; readonly sessionId: string } }
          | null;
        const chat = this.getChat(chatId);
        const nativeSessionRef = existingReceipt?.nativeSessionRef ?? chat?.nativeSessionRef;
        const receipt: Record<string, unknown> = {
          operationId,
          chatId,
          status: 'unconfirmed',
          reasonCode: 'compaction_unconfirmed',
          ...(nativeSessionRef === undefined ? {} : { nativeSessionRef })
        };
        update.run(JSON.stringify(receipt), now, operationId);
      }
    })();
  }

  updateSettings(
    chatId: string,
    expectedRevision: number,
    settings: ChatSettingsOverrides
  ): ChatRow | undefined {
    const now = this.#now();
    const result = this.#db
      .prepare(
        `UPDATE chat_chats SET settings_json = ?, revision = revision + 1, updated_at = ?
         WHERE chat_id = ? AND revision = ? AND status = 'active'`
      )
      .run(JSON.stringify(settings), now, chatId, expectedRevision);
    return result.changes === 1 ? this.getChat(chatId) : undefined;
  }

  hasNonTerminalInputs(chatId: string): boolean {
    const row = this.#db
      .prepare(
        `SELECT 1 AS present FROM chat_inputs
         WHERE chat_id = ?
           AND status IN ('pending','preparing','accepted','waiting','running','unknown')
         LIMIT 1`
      )
      .get(chatId);
    return row !== undefined;
  }

  hasPendingPriorityInput(chatId: string): boolean {
    const row = this.#db
      .prepare(
        `SELECT 1 AS present FROM chat_inputs
         WHERE chat_id = ? AND priority_operation_id IS NOT NULL LIMIT 1`
      )
      .get(chatId);
    return row !== undefined;
  }

  hasUnresolvedDirectoryCommand(chatId: string): boolean {
    const row = this.#db
      .prepare(
        `SELECT 1 AS present FROM chat_directory_commands
         WHERE chat_id = ? AND status NOT IN ('succeeded','rejected') LIMIT 1`
      )
      .get(chatId);
    return row !== undefined;
  }

  hasUnboundContextRestart(chatId: string): boolean {
    const chat = this.getChat(chatId);
    if (chat?.nativeSessionRef !== undefined) return false;
    return this.findControl(chatId, 'context_restart', 'accepted') !== undefined;
  }

  /**
   * Single authoritative idle predicate for a direct directory switch. Both
   * the service's pre-move gate and the commit transaction call this so the
   * external native move cannot start after a blocking state has appeared.
   */
  hasSetDirectoryBlockingState(chat: ChatRow): boolean {
    return (
      chat.currentInputId !== undefined ||
      chat.currentExecutionId !== undefined ||
      chat.currentExecutionState !== undefined ||
      chat.stopOperationId !== undefined ||
      this.countPendingInputs(chat.chatId) > 0 ||
      this.hasNonTerminalInputs(chat.chatId) ||
      this.hasActiveCompactControl(chat.chatId) ||
      this.findControl(chat.chatId, 'stop', 'accepted') !== undefined ||
      this.findControl(chat.chatId, 'approval', 'unknown') !== undefined ||
      this.hasPendingPriorityInput(chat.chatId) ||
      this.hasUnresolvedDirectoryCommand(chat.chatId) ||
      this.hasUnboundContextRestart(chat.chatId)
    );
  }

  autoTitleChat(input: {
    readonly chatId: string;
    readonly expectedTitle: string;
    readonly title: string;
    readonly now: string;
  }): ChatRecord | undefined {
    return this.#db.transaction((): ChatRecord | undefined => {
      const chat = this.getChat(input.chatId);
      if (
        chat === undefined ||
        chat.title !== input.expectedTitle ||
        chat.status !== 'active' ||
        chat.titleSource === 'explicit'
      ) {
        return undefined;
      }
      const setSource = this.#hasTopicColumns ? ", title_source = 'auto_initial'" : '';
      const guardSource = this.#hasTopicColumns ? " AND title_source != 'explicit'" : '';
      const result = this.#db
        .prepare(
          `UPDATE chat_chats
           SET title = ?${setSource}, revision = revision + 1, updated_at = ?
           WHERE chat_id = ? AND title = ? AND status = 'active'${guardSource}`
        )
        .run(input.title, input.now, input.chatId, input.expectedTitle);
      if (result.changes !== 1) return undefined;
      const updated = this.getChat(input.chatId);
      if (updated === undefined) return undefined;
      return this.#appendRecordRow({
        chatId: input.chatId,
        kind: 'chat.renamed',
        data: {
          title: input.title,
          revision: updated.revision,
          autoDerived: true
        }
      });
    })();
  }

  /**
   * Atomically applies a summarized title. Automatic runs enforce a SQLite CAS
   * (`title_source != 'explicit'`) so a concurrent user/Manager rename can
   * never be overwritten; manual runs also enforce `expectedTitle` CAS when
   * provided so an in-flight manual summary cannot clobber a concurrent manual
   * rename.
   */
  applyAutoSummaryTitle(input: {
    readonly chatId: string;
    readonly title: string;
    readonly manual?: boolean;
    readonly expectedTitle?: string;
    readonly now: string;
  }):
    | { readonly chat: ChatRow; readonly changed: boolean; readonly record?: ChatRecord }
    | undefined {
    return this.#db.transaction(() => {
      const chat = this.getChat(input.chatId);
      if (chat === undefined || chat.status !== 'active') return undefined;
      if (input.manual !== true && chat.titleSource === 'explicit') return undefined;
      if (input.expectedTitle !== undefined && chat.title !== input.expectedTitle) {
        return { chat, changed: false };
      }

      const titleChanged = chat.title !== input.title;
      const sourceChanged = this.#hasTopicColumns && chat.titleSource !== 'auto_summary';

      if (!titleChanged && !sourceChanged) {
        return { chat, changed: false };
      }

      const setSource = this.#hasTopicColumns ? ", title_source = 'auto_summary'" : '';
      const guardSource =
        input.manual === true || !this.#hasTopicColumns ? '' : " AND title_source != 'explicit'";
      const guardTitle = input.expectedTitle !== undefined ? ' AND title = ?' : '';
      const revBump = titleChanged ? ', revision = revision + 1' : '';
      const params: unknown[] = [input.title, input.now, input.chatId];
      if (input.expectedTitle !== undefined) {
        params.push(input.expectedTitle);
      }
      const result = this.#db
        .prepare(
          `UPDATE chat_chats
           SET title = ?${setSource}${revBump}, updated_at = ?
           WHERE chat_id = ? AND status = 'active'${guardSource}${guardTitle}`
        )
        .run(...params);
      if (result.changes !== 1) {
        const latest = this.getChat(input.chatId);
        if (latest === undefined || latest.status !== 'active') return undefined;
        return { chat: latest, changed: false };
      }

      const updated = this.getChat(input.chatId);
      if (updated === undefined) return undefined;
      if (!titleChanged) {
        return { chat: updated, changed: false };
      }
      const record = this.#appendRecordRow({
        chatId: input.chatId,
        kind: 'chat.renamed',
        data: {
          title: updated.title,
          revision: updated.revision,
          autoDerived: true,
          summaryGenerated: true,
          ...(input.manual === true ? { manualSummary: true } : {})
        }
      });
      return {
        chat: updated,
        changed: true,
        ...(record === undefined ? {} : { record })
      };
    })();
  }

  countSucceededMessageInputs(chatId: string): number {
    const row = this.#db
      .prepare(
        `SELECT COUNT(*) AS count FROM chat_inputs
         WHERE chat_id = ? AND kind = 'message' AND status = 'succeeded'`
      )
      .get(chatId) as { readonly count?: unknown } | undefined;
    return Number(row?.count ?? 0);
  }

  countAutoSummaryRenames(chatId: string): number {
    const rows = this.#db
      .prepare(
        `SELECT data_json FROM chat_records
         WHERE chat_id = ? AND kind = 'chat.renamed'`
      )
      .all(chatId) as Array<{ readonly data_json?: unknown }>;
    let count = 0;
    for (const row of rows) {
      try {
        const parsed = parseJson(row.data_json) as Record<string, unknown> | undefined;
        if (parsed?.summaryGenerated === true && parsed?.manualSummary !== true) {
          count += 1;
        }
      } catch {
        // ignore malformed json
      }
    }
    return count;
  }

  setTodoSummary(chatId: string, summary: ChatTodoSummaryState | null): boolean {
    const result = this.#db
      .prepare(
        `UPDATE chat_chats SET todo_summary_json = ?, updated_at = ?
         WHERE chat_id = ? AND status = 'active'`
      )
      .run(summary === null ? null : JSON.stringify(summary), this.#now(), chatId);
    return result.changes === 1;
  }

  updateTodos(
    chatId: string,
    summary: ChatTodoSummaryState | null,
    recordData: Readonly<Record<string, unknown>>
  ):
    | { readonly status: 'ok'; readonly record: ChatRecord }
    | { readonly status: 'missing' }
    | { readonly status: 'archived' } {
    return this.#db.transaction(() => {
      const chat = this.getChat(chatId);
      if (chat === undefined) return { status: 'missing' as const };
      if (chat.status === 'archived') return { status: 'archived' as const };
      const now = this.#now();
      this.#db
        .prepare(
          `UPDATE chat_chats SET todo_summary_json = ?, revision = revision + 1, updated_at = ?
           WHERE chat_id = ? AND status = 'active'`
        )
        .run(summary === null ? null : JSON.stringify(summary), now, chatId);
      const record = this.#appendRecordRow({
        chatId,
        kind: 'chat.todo_updated',
        data: recordData
      });
      return record === undefined
        ? { status: 'missing' as const }
        : { status: 'ok' as const, record };
    })();
  }

  completeSetDirectory(input: {
    readonly chatId: string;
    readonly operationId: string;
    readonly requestHash: string;
    readonly targetDirectory: string;
    readonly expectedFromDirectory: string | null;
    readonly expectedNativeSessionRef: {
      readonly runtimeId: string;
      readonly sessionId: string;
    } | null;
    readonly nextNativeSessionRef: {
      readonly runtimeId: string;
      readonly sessionId: string;
    } | null;
    readonly nextPendingHandoff?: ChatPendingHandoff;
    readonly changed: boolean;
  }): {
    readonly status:
      | 'accepted'
      | 'duplicate'
      | 'conflict'
      | 'missing'
      | 'archived'
      | 'busy'
      | 'stale';
    readonly receipt?: ChatSetDirectoryReceipt;
    readonly record?: ChatRecord;
  } {
    return this.#db.transaction(() => {
      const existing = this.getControl(input.operationId);
      if (existing !== undefined) {
        if (
          existing.chatId !== input.chatId ||
          existing.kind !== 'set_directory' ||
          existing.requestHash !== input.requestHash
        ) {
          return { status: 'conflict' as const };
        }
        const receipt = parseSetDirectoryReceipt(existing.receiptJson);
        if (receipt === undefined) return { status: 'conflict' as const };
        const duplicateReceipt: ChatSetDirectoryReceipt = {
          ...receipt,
          status: 'duplicate'
        };
        return { status: 'duplicate' as const, receipt: duplicateReceipt };
      }
      const chat = this.getChat(input.chatId);
      if (chat === undefined) return { status: 'missing' as const };
      if (chat.status === 'archived') return { status: 'archived' as const };
      if (this.hasSetDirectoryBlockingState(chat)) {
        return { status: 'busy' as const };
      }
      if ((chat.directory ?? null) !== input.expectedFromDirectory) {
        return { status: 'stale' as const };
      }
      const expectedNative = input.expectedNativeSessionRef;
      if (
        (chat.nativeSessionRef?.runtimeId ?? null) !== (expectedNative?.runtimeId ?? null) ||
        (chat.nativeSessionRef?.sessionId ?? null) !== (expectedNative?.sessionId ?? null)
      ) {
        return { status: 'stale' as const };
      }
      if (!input.changed) {
        const receipt: ChatSetDirectoryReceipt = {
          operationId: input.operationId,
          chatId: input.chatId,
          status: 'accepted',
          changed: false,
          handoffArmed: chat.pendingHandoff?.reason === 'directory_switched',
          chat: toChatSummary(chat)
        };
        this.insertControl({
          operationId: input.operationId,
          chatId: input.chatId,
          kind: 'set_directory',
          requestHash: input.requestHash,
          status: 'completed',
          receipt: receipt as unknown as Readonly<Record<string, unknown>>
        });
        return { status: 'accepted' as const, receipt };
      }
      const now = this.#now();
      const pendingJson =
        input.nextPendingHandoff === undefined
          ? null
          : JSON.stringify(input.nextPendingHandoff);
      const nativeJson =
        input.nextNativeSessionRef === null
          ? null
          : JSON.stringify(input.nextNativeSessionRef);
      const nativeGuard =
        expectedNative === null
          ? 'native_session_ref_json IS NULL'
          : 'native_session_ref_json IS NOT NULL';
      const result = this.#db
        .prepare(
          `UPDATE chat_chats
           SET directory = ?, native_session_ref_json = ?,
               pending_handoff_json = CASE WHEN ? = 1 THEN ? ELSE pending_handoff_json END,
               revision = revision + 1, updated_at = ?
           WHERE chat_id = ? AND (directory IS ?) AND ${nativeGuard}`
        )
        .run(
          input.targetDirectory,
          nativeJson,
          input.nextPendingHandoff === undefined ? 0 : 1,
          pendingJson,
          now,
          input.chatId,
          input.expectedFromDirectory
        );
      if (result.changes !== 1) return { status: 'stale' as const };
      const updated = this.getChat(input.chatId);
      if (updated === undefined) return { status: 'stale' as const };
      const handoffArmed = input.nextPendingHandoff !== undefined;
      const record = this.#appendRecordRow({
        chatId: input.chatId,
        kind: 'directory.changed',
        data: {
          operationId: input.operationId,
          fromDirectory: chat.directory ?? null,
          toDirectory: input.targetDirectory,
          source: 'ui_direct',
          handoffArmed
        }
      });
      const receipt: ChatSetDirectoryReceipt = {
        operationId: input.operationId,
        chatId: input.chatId,
        status: 'accepted',
        changed: true,
        handoffArmed,
        chat: toChatSummary(updated),
        ...(record === undefined ? {} : { record })
      };
      this.insertControl({
        operationId: input.operationId,
        chatId: input.chatId,
        kind: 'set_directory',
        requestHash: input.requestHash,
        status: 'completed',
        receipt: receipt as unknown as Readonly<Record<string, unknown>>
      });
      return { status: 'accepted' as const, receipt, ...(record === undefined ? {} : { record }) };
    })();
  }

  /**
   * Atomically arms the chat's one pending cross-Runtime handoff: the old
   * native-session pointer is no longer authoritative, so it is cleared and
   * the next start must carry SIDERA history instead.
   */
  armRuntimeHandoff(input: {
    readonly chatId: string;
    readonly handoff: ChatPendingHandoff;
    readonly clearModelOverrides?: boolean;
  }): ChatRow | undefined {
    return this.#db.transaction((): ChatRow | undefined => {
      const chat = this.getChat(input.chatId);
      if (chat === undefined) return undefined;
      const settings: {
        model?: ChatSettingsOverrides['model'];
        thinking?: ChatSettingsOverrides['thinking'];
        permissionMode?: ChatSettingsOverrides['permissionMode'];
      } = { ...chat.settings };
      if (input.clearModelOverrides === true) {
        delete settings.model;
        delete settings.thinking;
      }
      const now = this.#now();
      const updated = this.#db
        .prepare(
          `UPDATE chat_chats
           SET native_session_ref_json = NULL, pending_handoff_json = ?,
               settings_json = ?, revision = revision + 1, updated_at = ?
           WHERE chat_id = ?`
        )
        .run(JSON.stringify(input.handoff), JSON.stringify(settings), now, input.chatId);
      return updated.changes === 1 ? this.getChat(input.chatId) : undefined;
    })();
  }

  setQueuePaused(chatId: string, paused: boolean, stopOperationId?: string): ChatRow | undefined {
    const now = this.#now();
    const result = this.#db
      .prepare(
        `UPDATE chat_chats
         SET queue_paused = ?, stop_operation_id = COALESCE(?, stop_operation_id),
             revision = revision + 1, updated_at = ?
         WHERE chat_id = ?`
      )
      .run(paused ? 1 : 0, stopOperationId ?? null, now, chatId);
    return result.changes === 1 ? this.getChat(chatId) : undefined;
  }

  clearStopOperation(chatId: string): void {
    this.#db
      .prepare('UPDATE chat_chats SET stop_operation_id = NULL, updated_at = ? WHERE chat_id = ?')
      .run(this.#now(), chatId);
  }

  setDispatchAfter(chatId: string, at: string | undefined): void {
    this.#db
      .prepare('UPDATE chat_chats SET dispatch_after = ?, updated_at = ? WHERE chat_id = ?')
      .run(at ?? null, this.#now(), chatId);
  }

  #withRefs(row: ChatInputRow | undefined): ChatInputRow | undefined {
    if (row === undefined) return undefined;
    return {
      ...row,
      projectRefs: this.projectRefs(row.inputId),
      attachments: this.inputAttachments(row.inputId)
    };
  }

  attachmentRow(value: unknown): ChatAttachmentRow {
    const row = record(value);
    return {
      attachmentId: string(row.attachment_id),
      chatId: string(row.chat_id),
      clientUploadId: string(row.client_upload_id),
      filename: string(row.filename),
      contentType: string(row.content_type),
      sizeBytes: number(row.size_bytes),
      sha256: string(row.sha256),
      createdAt: string(row.created_at),
      updatedAt: string(row.updated_at)
    };
  }

  getAttachment(attachmentId: string): ChatAttachmentRow | undefined {
    const row = this.#db
      .prepare('SELECT * FROM chat_attachments WHERE attachment_id = ?')
      .get(attachmentId);
    return row === undefined ? undefined : this.attachmentRow(row);
  }

  getAttachmentByUpload(
    chatId: string,
    clientUploadId: string
  ): ChatAttachmentRow | undefined {
    const row = this.#db
      .prepare(
        'SELECT * FROM chat_attachments WHERE chat_id = ? AND client_upload_id = ?'
      )
      .get(chatId, clientUploadId);
    return row === undefined ? undefined : this.attachmentRow(row);
  }

  insertAttachment(row: ChatAttachmentRow): ChatAttachmentRow {
    this.#db
      .prepare(
        `INSERT INTO chat_attachments
         (attachment_id, chat_id, client_upload_id, filename, content_type,
          size_bytes, sha256, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.attachmentId,
        row.chatId,
        row.clientUploadId,
        row.filename,
        row.contentType,
        row.sizeBytes,
        row.sha256,
        row.createdAt,
        row.updatedAt
      );
    return this.getAttachment(row.attachmentId)!;
  }

  inputAttachments(inputId: string): ChatInputAttachmentRow[] {
    return this.#db
      .prepare(
        `SELECT a.*, j.snapshot_text
         FROM chat_input_attachments j
         JOIN chat_attachments a ON a.attachment_id = j.attachment_id
         WHERE j.input_id = ?
         ORDER BY j.ordinal ASC`
      )
      .all(inputId)
      .map((value) => {
        const row = record(value);
        return {
          ...this.attachmentRow(row),
          snapshotText: string(row.snapshot_text)
        } satisfies ChatInputAttachmentRow;
      });
  }

  projectRefs(inputId: string): ChatProjectRefRow[] {
    return this.#db
      .prepare(
        `SELECT * FROM chat_input_project_refs
         WHERE input_id = ? ORDER BY ordinal ASC`
      )
      .all(inputId)
      .map((value) => {
        const row = record(value);
        return {
          relativePath: string(row.relative_path),
          ...(row.line_start === null ? {} : { lineStart: number(row.line_start) }),
          ...(row.line_end === null ? {} : { lineEnd: number(row.line_end) }),
          rootDirectory: string(row.root_directory),
          snapshotText: string(row.snapshot_text),
          snapshotBytes: number(row.snapshot_bytes),
          snapshotSha256: string(row.snapshot_sha256),
          observedAt: string(row.observed_at)
        } satisfies ChatProjectRefRow;
      });
  }

  getInput(inputId: string): ChatInputRow | undefined {
    const row = this.#db.prepare('SELECT * FROM chat_inputs WHERE input_id = ?').get(inputId);
    return row === undefined ? undefined : this.#withRefs(inputRow(row));
  }

  getInputInChat(chatId: string, inputId: string): ChatInputRow | undefined {
    const row = this.#db
      .prepare('SELECT * FROM chat_inputs WHERE input_id = ? AND chat_id = ?')
      .get(inputId, chatId);
    return row === undefined ? undefined : this.#withRefs(inputRow(row));
  }

  listInputs(chatId: string, afterOrder: number, limit: number): ChatInputRow[] {
    return this.#db
      .prepare(
        `SELECT * FROM chat_inputs
         WHERE chat_id = ? AND queue_order > ?
         ORDER BY queue_order ASC LIMIT ?`
      )
      .all(chatId, afterOrder, limit)
      .map((row) => this.#withRefs(inputRow(row))!);
  }

  countPendingInputs(chatId: string): number {
    const row = this.#db
      .prepare(
        `SELECT COUNT(*) AS count FROM chat_inputs
         WHERE chat_id = ? AND status = 'pending'`
      )
      .get(chatId);
    return number(record(row).count);
  }

  isFirstMessageInput(chatId: string, inputId: string): boolean {
    const row = this.#db
      .prepare(
        `SELECT 1 AS present FROM chat_inputs i
         WHERE i.chat_id = ? AND i.input_id = ? AND i.kind = 'message'
           AND i.queue_order = (
             SELECT MIN(queue_order) FROM chat_inputs
             WHERE chat_id = ? AND kind = 'message'
           )
         LIMIT 1`
      )
      .get(chatId, inputId, chatId);
    return row !== undefined;
  }

  countRoleSwitches(chatId: string): number {
    const row = this.#db
      .prepare(
        `SELECT COUNT(*) AS count FROM chat_controls
         WHERE chat_id = ? AND kind = 'role_switch'`
      )
      .get(chatId);
    return number(record(row).count);
  }

  insertInput(
    input: {
      inputId: string;
      chatId: string;
      kind: 'message' | 'directory_command';
      text: string;
      attemptOfInputId?: string;
      requestHash: string;
      now: string;
    },
    projectRefs: readonly ChatProjectRefRow[] = [],
    attachments: readonly ChatInputAttachmentRow[] = [],
    guard?: { readonly roleId: string; readonly roleSwitchCount: number }
  ): ChatInputRow | 'role_changed' | 'compaction_in_progress' {
    return this.#db.transaction((): ChatInputRow | 'role_changed' | 'compaction_in_progress' => {
      if (this.hasActiveCompactControl(input.chatId)) {
        return 'compaction_in_progress';
      }
      if (guard !== undefined) {
        const chat = this.getChat(input.chatId);
        if (
          chat === undefined ||
          chat.roleId !== guard.roleId ||
          this.countRoleSwitches(input.chatId) !== guard.roleSwitchCount
        ) {
          return 'role_changed';
        }
      }
      const next = this.#db
        .prepare('SELECT COALESCE(MAX(queue_order), 0) + 1 AS next FROM chat_inputs WHERE chat_id = ?')
        .get(input.chatId);
      const queueOrder = number(record(next).next);
      this.#db
        .prepare(
          `INSERT INTO chat_inputs
           (input_id, chat_id, kind, text, status, queue_order, revision,
            attempt_of_input_id, request_hash, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'pending', ?, 1, ?, ?, ?, ?)`
        )
        .run(
          input.inputId,
          input.chatId,
          input.kind,
          input.text,
          queueOrder,
          input.attemptOfInputId ?? null,
          input.requestHash,
          input.now,
          input.now
        );
      projectRefs.forEach((ref, ordinal) => {
        this.#db
          .prepare(
            `INSERT INTO chat_input_project_refs
             (input_id, ordinal, relative_path, line_start, line_end, root_directory,
              snapshot_text, snapshot_bytes, snapshot_sha256, observed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            input.inputId,
            ordinal,
            ref.relativePath,
            ref.lineStart ?? null,
            ref.lineEnd ?? null,
            ref.rootDirectory,
            ref.snapshotText,
            ref.snapshotBytes,
            ref.snapshotSha256,
            ref.observedAt
          );
      });
      attachments.forEach((attachment, ordinal) => {
        this.#db
          .prepare(
            `INSERT INTO chat_input_attachments
             (input_id, ordinal, attachment_id, snapshot_text)
             VALUES (?, ?, ?, ?)`
          )
          .run(input.inputId, ordinal, attachment.attachmentId, attachment.snapshotText);
      });
      return this.getInput(input.inputId)!;
    })();
  }

  markResponsibleRole(input: {
    readonly chatId: string;
    readonly inputId: string;
    readonly operationId: string;
    readonly roleId: string;
    readonly roleRevision: number;
    readonly runtimeId: string;
  }): boolean {
    const result = this.#db
      .prepare(
        `UPDATE chat_inputs
         SET responsible_role_id = ?, responsible_role_revision = ?, responsible_runtime_id = ?
         WHERE input_id = ? AND chat_id = ? AND operation_id = ? AND status = 'preparing'
           AND responsible_role_id IS NULL
           AND EXISTS (
             SELECT 1 FROM chat_chats WHERE chat_id = ? AND current_input_id = ?
           )`
      )
      .run(
        input.roleId,
        input.roleRevision,
        input.runtimeId,
        input.inputId,
        input.chatId,
        input.operationId,
        input.chatId,
        input.inputId
      );
    return result.changes === 1;
  }

  editInput(
    chatId: string,
    inputId: string,
    expectedRevision: number,
    text: string,
    projectRefs?: readonly ChatProjectRefRow[],
    attachments?: readonly ChatInputAttachmentRow[]
  ): ChatInputRow | undefined {
    return this.#db.transaction(() => {
      const now = this.#now();
      const result = this.#db
        .prepare(
          `UPDATE chat_inputs SET text = ?, revision = revision + 1, updated_at = ?
           WHERE input_id = ? AND chat_id = ? AND revision = ? AND status = 'pending'`
        )
        .run(text, now, inputId, chatId, expectedRevision);
      if (result.changes !== 1) return undefined;
      if (attachments !== undefined) {
        this.#db.prepare('DELETE FROM chat_input_attachments WHERE input_id = ?').run(inputId);
        attachments.forEach((attachment, ordinal) => {
          this.#db
            .prepare(
              `INSERT INTO chat_input_attachments
               (input_id, ordinal, attachment_id, snapshot_text)
               VALUES (?, ?, ?, ?)`
            )
            .run(inputId, ordinal, attachment.attachmentId, attachment.snapshotText);
        });
      }
      if (projectRefs !== undefined) {
        this.#db.prepare('DELETE FROM chat_input_project_refs WHERE input_id = ?').run(inputId);
        projectRefs.forEach((ref, ordinal) => {
          this.#db
            .prepare(
              `INSERT INTO chat_input_project_refs
               (input_id, ordinal, relative_path, line_start, line_end, root_directory,
                snapshot_text, snapshot_bytes, snapshot_sha256, observed_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              inputId,
              ordinal,
              ref.relativePath,
              ref.lineStart ?? null,
              ref.lineEnd ?? null,
              ref.rootDirectory,
              ref.snapshotText,
              ref.snapshotBytes,
              ref.snapshotSha256,
              ref.observedAt
            );
        });
      }
      return this.getInput(inputId);
    })();
  }

  withdrawInput(
    chatId: string,
    inputId: string,
    expectedRevision: number
  ): ChatInputRow | undefined {
    return this.#db.transaction(() => {
      const now = this.#now();
      const input = this.getInputInChat(chatId, inputId);
      const result = this.#db
        .prepare(
          `UPDATE chat_inputs SET status = 'withdrawn', revision = revision + 1, updated_at = ?
           WHERE input_id = ? AND chat_id = ? AND revision = ? AND status = 'pending'`
        )
        .run(now, inputId, chatId, expectedRevision);
      if (result.changes !== 1) return undefined;
      if (input?.priorityOperationId !== undefined) {
        this.#cancelPriorityMarker(
          chatId,
          inputId,
          input.priorityOperationId,
          'input_withdrawn',
          now
        );
      }
      // Before the first post-boundary binding, the explicit resume authorized
      // this pending head. Losing that head must not leave the queue open for a
      // later input to auto-start. After a native binding this condition is
      // false and ordinary withdrawal behavior is unchanged.
      this.#db
        .prepare(
          `UPDATE chat_chats
           SET queue_paused = 1, dispatch_after = NULL, revision = revision + 1, updated_at = ?
           WHERE chat_id = ? AND queue_paused = 0 AND native_session_ref_json IS NULL
             AND current_input_id IS NULL AND current_execution_id IS NULL
             AND EXISTS (
               SELECT 1 FROM chat_controls c
               WHERE c.chat_id = chat_chats.chat_id AND c.kind = 'context_restart'
                 AND c.status = 'accepted'
             )
             AND NOT EXISTS (
               SELECT 1 FROM chat_inputs i
               WHERE i.chat_id = chat_chats.chat_id
                 AND i.status IN
                   ('pending','preparing','accepted','waiting','running','unknown')
                 AND i.queue_order < ?
             )`
        )
        .run(now, chatId, input?.queueOrder ?? -1);
      return this.getInput(inputId);
    })();
  }

  editDirectoryCommand(
    chatId: string,
    inputId: string,
    expectedRevision: number,
    text: string
  ): ChatInputRow | undefined {
    const now = this.#now();
    return this.#db.transaction(() => {
      const row = this.#db
        .prepare(
          `SELECT 1 AS present FROM chat_inputs
           WHERE input_id = ? AND chat_id = ? AND kind = 'directory_command'
             AND status = 'pending' AND revision = ?`
        )
        .get(inputId, chatId, expectedRevision);
      if (row === undefined) return undefined;
      this.#db
        .prepare(
          `UPDATE chat_inputs
           SET text = ?, revision = revision + 1, updated_at = ?
           WHERE input_id = ? AND chat_id = ? AND status = 'pending'`
        )
        .run(text, now, inputId, chatId);
      this.#db
        .prepare(
          `UPDATE chat_chats
           SET queue_paused = 1, stop_operation_id = NULL,
               revision = revision + 1, updated_at = ?
           WHERE chat_id = ?`
        )
        .run(now, chatId);
      return this.getInput(inputId);
    })();
  }

  withdrawDirectoryCommand(
    chatId: string,
    inputId: string,
    expectedRevision: number
  ): ChatInputRow | undefined {
    const now = this.#now();
    return this.#db.transaction(() => {
      const row = this.#db
        .prepare(
          `SELECT 1 AS present FROM chat_inputs
           WHERE input_id = ? AND chat_id = ? AND kind = 'directory_command'
             AND status = 'pending' AND revision = ?`
        )
        .get(inputId, chatId, expectedRevision);
      if (row === undefined) return undefined;
      this.#db
        .prepare(
          `UPDATE chat_inputs
           SET status = 'withdrawn', revision = revision + 1, updated_at = ?
           WHERE input_id = ? AND chat_id = ? AND status = 'pending'`
        )
        .run(now, inputId, chatId);
      this.#db
        .prepare(
          `UPDATE chat_chats
           SET queue_paused = 1, stop_operation_id = NULL,
               revision = revision + 1, updated_at = ?
           WHERE chat_id = ?`
        )
        .run(now, chatId);
      return this.getInput(inputId);
    })();
  }

  #priorityBlocked(chatId: string, queueOrder: number): boolean {
    return (
      this.#db
        .prepare(
          `SELECT 1 AS present FROM chat_inputs
           WHERE chat_id = ? AND kind = 'directory_command' AND queue_order < ?
             AND status NOT IN ('succeeded','withdrawn','rejected','failed','interrupted')
           LIMIT 1`
        )
        .get(chatId, queueOrder) !== undefined
    );
  }

  hasBlockingDirectoryBefore(chatId: string, queueOrder: number): boolean {
    return this.#priorityBlocked(chatId, queueOrder);
  }

  activePriorityOperationId(chatId: string): string | undefined {
    const row = this.#db
      .prepare(
        `SELECT priority_operation_id FROM chat_inputs
         WHERE chat_id = ? AND priority_operation_id IS NOT NULL LIMIT 1`
      )
      .get(chatId);
    return row === undefined ? undefined : optionalString(record(row).priority_operation_id);
  }

  priorityInput(operationId: string): ChatInputRow | undefined {
    const row = this.#db
      .prepare('SELECT * FROM chat_inputs WHERE priority_operation_id = ? LIMIT 1')
      .get(operationId);
    return row === undefined ? undefined : this.#withRefs(inputRow(row));
  }

  #writeControlReceipt(operationId: string, receipt: Readonly<Record<string, unknown>>): void {
    this.#db
      .prepare('UPDATE chat_controls SET receipt_json = ?, updated_at = ? WHERE operation_id = ?')
      .run(JSON.stringify(receipt), this.#now(), operationId);
  }

  #mergeStopReceipt(
    base: Readonly<Record<string, unknown>>,
    existingJson: string | undefined
  ): Readonly<Record<string, unknown>> {
    const existing = parsePriorityControlReceipt(existingJson);
    if (existing === undefined) {
      const ordinary = { ...base } as Record<string, unknown>;
      delete ordinary.priorityReleaseReason;
      return ordinary;
    }
    return {
      ...base,
      action: 'interrupt_and_send',
      inputId: existing.inputId,
      expectedCurrentInputId: existing.expectedCurrentInputId,
      priority: existing.priority,
      ...(base.priorityReason === undefined && existing.priorityReason !== undefined
        ? { priorityReason: existing.priorityReason }
        : {}),
      ...(base.priorityReleaseReason === undefined && existing.priorityReleaseReason !== undefined
        ? { priorityReleaseReason: existing.priorityReleaseReason }
        : {})
    };
  }

  #cancelPriorityMarker(
    chatId: string,
    inputId: string,
    operationId: string,
    reasonCode: string,
    now: string
  ): boolean {
    const updated = this.#db
      .prepare(
        `UPDATE chat_inputs
         SET priority_operation_id = NULL, revision = revision + 1, updated_at = ?
         WHERE chat_id = ? AND input_id = ? AND priority_operation_id = ?`
      )
      .run(now, chatId, inputId, operationId);
    if (updated.changes !== 1) return false;
    const control = this.getControl(operationId);
    const receipt = parsePriorityControlReceipt(control?.receiptJson);
    if (control !== undefined && receipt !== undefined) {
      this.#writeControlReceipt(operationId, {
        ...receipt,
        priority: 'cancelled',
        priorityReason: reasonCode
      });
    }
    return true;
  }

  cancelPriorityForOperation(operationId: string, reasonCode: string): string | undefined {
    return this.#db.transaction(() => {
      const input = this.priorityInput(operationId);
      if (input === undefined) return undefined;
      return this.#cancelPriorityMarker(
        input.chatId,
        input.inputId,
        operationId,
        reasonCode,
        this.#now()
      )
        ? input.inputId
        : undefined;
    })();
  }

  cancelPriorityForInput(chatId: string, inputId: string, reasonCode: string): boolean {
    return this.#db.transaction(() => {
      const input = this.getInputInChat(chatId, inputId);
      if (input?.priorityOperationId === undefined) return false;
      return this.#cancelPriorityMarker(
        chatId,
        inputId,
        input.priorityOperationId,
        reasonCode,
        this.#now()
      );
    })();
  }

  cancelAllPriorities(chatId: string, reasonCode: string): string[] {
    return this.#db.transaction(() => {
      const rows = this.#db
        .prepare(
          `SELECT input_id, priority_operation_id FROM chat_inputs
           WHERE chat_id = ? AND priority_operation_id IS NOT NULL`
        )
        .all(chatId)
        .map((row) => ({
          inputId: string(record(row).input_id),
          operationId: string(record(row).priority_operation_id)
        }));
      const now = this.#now();
      const cancelled: string[] = [];
      for (const row of rows) {
        if (
          this.#cancelPriorityMarker(
            chatId,
            row.inputId,
            row.operationId,
            reasonCode,
            now
          )
        ) {
          cancelled.push(row.inputId);
        }
      }
      return cancelled;
    })();
  }

  beginInterruptAndSend(input: {
    readonly operationId: string;
    readonly chatId: string;
    readonly inputId: string;
    readonly expectedCurrentInputId: string;
    readonly requestHash: string;
  }):
    | 'inserted'
    | 'operation_exists'
    | 'target_changed'
    | 'chat_not_running'
    | 'input_not_found'
    | 'input_not_message'
    | 'input_not_pending'
    | 'priority_in_progress'
    | 'stop_in_progress'
    | 'queue_paused' {
    return this.#db.transaction(() => {
      const existing = this.getControl(input.operationId);
      if (existing !== undefined) return 'operation_exists';
      const chat = this.getChat(input.chatId);
      if (chat === undefined || chat.status !== 'active' || chat.currentInputId === undefined) {
        return 'chat_not_running';
      }
      if (chat.currentInputId !== input.expectedCurrentInputId) return 'target_changed';
      const currentInput = this.getInputInChat(input.chatId, chat.currentInputId);
      if (currentInput === undefined) return 'chat_not_running';
      const selected = this.getInputInChat(input.chatId, input.inputId);
      if (selected === undefined) return 'input_not_found';
      if (selected.kind !== 'message') return 'input_not_message';
      if (selected.status !== 'pending') return 'input_not_pending';
      if (selected.priorityOperationId !== undefined) return 'priority_in_progress';
      if (this.activePriorityOperationId(input.chatId) !== undefined) return 'priority_in_progress';
      if (this.findControl(input.chatId, 'stop', 'accepted') !== undefined) {
        return 'stop_in_progress';
      }
      if (chat.queuePaused) return 'queue_paused';
      const priority: ChatPriorityState = this.#priorityBlocked(
        input.chatId,
        selected.queueOrder
      )
        ? 'waiting_directory'
        : 'selected';
      const receipt: ChatPriorityControlReceipt = {
        operationId: input.operationId,
        chatId: input.chatId,
        status: 'accepted',
        reasonCode: 'interrupt_and_send_requested',
        action: 'interrupt_and_send',
        inputId: input.inputId,
        expectedCurrentInputId: input.expectedCurrentInputId,
        priority
      };
      const inserted = this.insertControlIfAbsent({
        operationId: input.operationId,
        chatId: input.chatId,
        kind: 'stop',
        requestHash: input.requestHash,
        status: 'accepted',
        receipt: receipt as unknown as Readonly<Record<string, unknown>>,
        targetInputId: chat.currentInputId,
        ...(currentInput.kind === 'directory_command' ||
        chat.currentExecutionId === undefined
          ? {}
          : { targetExecutionId: chat.currentExecutionId })
      });
      if (!inserted) return 'operation_exists';
      const now = this.#now();
      const marked = this.#db
        .prepare(
          `UPDATE chat_inputs
           SET priority_operation_id = ?, revision = revision + 1, updated_at = ?
           WHERE input_id = ? AND chat_id = ? AND status = 'pending'
             AND priority_operation_id IS NULL`
        )
        .run(input.operationId, now, input.inputId, input.chatId);
      if (marked.changes !== 1) return 'input_not_pending';
      this.#db
        .prepare(
          `UPDATE chat_chats
           SET queue_paused = 1, stop_operation_id = ?, revision = revision + 1,
               updated_at = ?
           WHERE chat_id = ?`
        )
        .run(input.operationId, now, input.chatId);
      return 'inserted';
    })();
  }

  releasePriority(operationId: string, reasonCode: string): boolean {
    return this.#db.transaction(() => {
      const control = this.getControl(operationId);
      const receipt = parsePriorityControlReceipt(control?.receiptJson);
      if (
        control === undefined ||
        receipt === undefined ||
        control.status !== 'stopped' ||
        receipt.priority === 'consumed' ||
        receipt.priority === 'cancelled' ||
        receipt.priorityReason === 'execution_interrupted' ||
        receipt.priorityReason === 'directory_committed' ||
        receipt.priorityReason === 'target_start_busy'
      ) {
        return false;
      }
      const input = this.priorityInput(operationId);
      const chat = this.getChat(control.chatId);
      if (
        input === undefined ||
        input.status !== 'pending' ||
        chat === undefined ||
        chat.stopOperationId !== operationId ||
        chat.currentInputId !== undefined ||
        chat.currentExecutionId !== undefined
      ) {
        return false;
      }
      const state: ChatPriorityState = this.#priorityBlocked(chat.chatId, input.queueOrder)
        ? 'waiting_directory'
        : 'selected';
      this.#db
        .prepare(
          `UPDATE chat_chats
           SET queue_paused = 0, revision = revision + 1, updated_at = ?
           WHERE chat_id = ? AND stop_operation_id = ?`
        )
        .run(this.#now(), chat.chatId, operationId);
      this.#writeControlReceipt(operationId, {
        ...receipt,
        priority: state,
        priorityReason: reasonCode
      });
      return true;
    })();
  }

  claimHead(
    chatId: string,
    operationId: string,
    priorityOperationId?: string
  ): ChatInputRow | undefined {
    return this.#db.transaction(() => {
      const chat = this.getChat(chatId);
      if (
        !chat ||
        chat.status !== 'active' ||
        chat.queuePaused ||
        chat.currentInputId !== undefined ||
        this.hasActiveCompactControl(chatId)
      ) {
        return undefined;
      }
      let row: unknown;
      if (priorityOperationId !== undefined) {
        row = this.#db
          .prepare(
            `SELECT * FROM chat_inputs p
             WHERE p.chat_id = ? AND p.status = 'pending'
               AND p.priority_operation_id = ?
               AND NOT EXISTS (
                 SELECT 1 FROM chat_inputs d
                 WHERE d.chat_id = p.chat_id AND d.kind = 'directory_command'
                   AND d.queue_order < p.queue_order
                   AND d.status NOT IN
                     ('succeeded','withdrawn','rejected','failed','interrupted')
               )
             LIMIT 1`
          )
          .get(chatId, priorityOperationId);
      }
      if (row === undefined) {
        row = this.#db
          .prepare(
            `SELECT * FROM chat_inputs
             WHERE chat_id = ? AND status = 'pending'
             ORDER BY queue_order ASC LIMIT 1`
          )
          .get(chatId);
      }
      if (row === undefined) return undefined;
      const input = inputRow(row);
      const now = this.#now();
      const updated = this.#db
        .prepare(
          `UPDATE chat_inputs
           SET status = 'preparing', operation_id = ?, recovery_attempted = 0,
               revision = revision + 1, updated_at = ?
           WHERE input_id = ? AND status = 'pending'`
        )
        .run(operationId, now, input.inputId);
      if (updated.changes !== 1) return undefined;
      this.#db
        .prepare(
          `UPDATE chat_chats
           SET current_input_id = ?, current_execution_id = NULL,
               current_execution_state = NULL, runtime_cursor = 0,
               updated_at = ?
           WHERE chat_id = ?`
        )
        .run(input.inputId, now, chatId);
      return this.getInput(input.inputId);
    })();
  }

  #admissionMatches(chatId: string, inputId: string, operationId: string | null): boolean {
    const row = this.#db
      .prepare(
        `SELECT 1 AS present FROM chat_inputs i
         JOIN chat_chats c ON c.chat_id = i.chat_id
         WHERE i.chat_id = ? AND i.input_id = ? AND c.current_input_id = ?
           AND ((? IS NULL AND i.operation_id IS NULL) OR i.operation_id = ?)`
      )
      .get(chatId, inputId, inputId, operationId, operationId);
    return row !== undefined;
  }

  matchesStartAdmission(chatId: string, inputId: string, operationId: string): boolean {
    return this.#admissionMatches(chatId, inputId, operationId);
  }

  markStartAccepted(
    chatId: string,
    inputId: string,
    operationId: string,
    executionId: string,
    nativeSessionRef?: { runtimeId: string; sessionId: string },
    options: {
      readonly consumeHandoffId?: string;
      readonly replaceNativeSessionRef?: boolean;
    } = {}
  ): { readonly input: ChatInputRow; readonly consumedHandoff?: ChatPendingHandoff } | undefined {
    const now = this.#now();
    const applied = this.#db.transaction(() => {
      if (!this.#admissionMatches(chatId, inputId, operationId)) return false;
      this.#db
        .prepare(
          `UPDATE chat_inputs
           SET status = 'accepted', execution_id = ?, revision = revision + 1, updated_at = ?
           WHERE input_id = ? AND chat_id = ?`
        )
        .run(executionId, now, inputId, chatId);
      const nativeJson =
        nativeSessionRef === undefined ? null : JSON.stringify(nativeSessionRef);
      this.#db
        .prepare(
          `UPDATE chat_chats
           SET current_execution_id = ?, current_execution_state = 'preparing',
               native_session_ref_json = CASE WHEN ? = 1 THEN ? ELSE COALESCE(?, native_session_ref_json) END,
               runtime_cursor = 0, dispatch_after = NULL, busy_attempts = 0,
               updated_at = ?
           WHERE chat_id = ?`
        )
        .run(
          executionId,
          options.replaceNativeSessionRef === true ? 1 : 0,
          nativeJson,
          nativeJson,
          now,
          chatId
        );
      let consumedHandoff: ChatPendingHandoff | undefined;
      const pendingHandoff = this.getChat(chatId)?.pendingHandoff;
      if (
        options.consumeHandoffId !== undefined &&
        nativeSessionRef !== undefined &&
        pendingHandoff?.handoffId === options.consumeHandoffId
      ) {
        this.#db
          .prepare('UPDATE chat_chats SET pending_handoff_json = NULL, updated_at = ? WHERE chat_id = ?')
          .run(now, chatId);
        consumedHandoff = pendingHandoff;
      }
      const admitted = this.getInput(inputId);
      if (admitted?.priorityOperationId !== undefined) {
        const priorityOperationId = admitted.priorityOperationId;
        this.#db
          .prepare(
            `UPDATE chat_inputs
             SET priority_operation_id = NULL, revision = revision + 1, updated_at = ?
             WHERE input_id = ? AND chat_id = ? AND priority_operation_id = ?`
          )
          .run(now, inputId, chatId, priorityOperationId);
        this.#db
          .prepare(
            `UPDATE chat_chats SET stop_operation_id = NULL, updated_at = ?
             WHERE chat_id = ? AND stop_operation_id = ?`
          )
          .run(now, chatId, priorityOperationId);
        const control = this.getControl(priorityOperationId);
        const receipt = parsePriorityControlReceipt(control?.receiptJson);
        if (control !== undefined && receipt !== undefined) {
          this.#writeControlReceipt(priorityOperationId, {
            ...receipt,
            priority: 'consumed',
            priorityReason: 'accepted'
          });
        }
      }
      return consumedHandoff === undefined ? {} : { consumedHandoff };
    })();
    if (applied === false) return undefined;
    const input = this.getInput(inputId);
    if (input === undefined) return undefined;
    return {
      input,
      ...(applied.consumedHandoff === undefined
        ? {}
        : { consumedHandoff: applied.consumedHandoff })
    };
  }

  #clearStopOperationIfCurrent(chatId: string, operationId: string, now: string): void {
    this.#db
      .prepare(
        `UPDATE chat_chats SET stop_operation_id = NULL, updated_at = ?
         WHERE chat_id = ? AND stop_operation_id = ?`
      )
      .run(now, chatId, operationId);
  }

  #convergeStopForInput(
    chatId: string,
    inputId: string,
    reasonCode: string,
    now: string,
    priorityReleaseReason?: string,
    priorityCancelReason?: string
  ): void {
    const rows = this.#db
      .prepare(
        `SELECT operation_id, receipt_json FROM chat_controls
         WHERE chat_id = ? AND kind = 'stop' AND status = 'accepted'
           AND target_input_id = ? AND target_execution_id IS NULL`
      )
      .all(chatId, inputId);
    for (const row of rows) {
      const operationId = string(record(row).operation_id);
      const existingJson = optionalString(record(row).receipt_json);
      const base: Record<string, unknown> = {
        operationId,
        chatId,
        status: 'stopped',
        reasonCode,
        ...(priorityReleaseReason === undefined ? {} : { priorityReleaseReason })
      };
      let receipt = this.#mergeStopReceipt(base, existingJson);
      const priorityReceipt = parsePriorityControlReceipt(existingJson);
      if (
        priorityReceipt !== undefined &&
        priorityReleaseReason === undefined &&
        priorityCancelReason !== undefined &&
        priorityReceipt.priority !== 'consumed' &&
        priorityReceipt.priority !== 'cancelled'
      ) {
        const markerInput = this.priorityInput(operationId);
        if (markerInput !== undefined) {
          this.#db
            .prepare(
              `UPDATE chat_inputs
               SET priority_operation_id = NULL, revision = revision + 1, updated_at = ?
               WHERE chat_id = ? AND input_id = ? AND priority_operation_id = ?`
            )
            .run(now, chatId, markerInput.inputId, operationId);
          receipt = {
            ...receipt,
            priority: 'cancelled',
            priorityReason: priorityCancelReason
          };
        }
      }
      this.#db
        .prepare(
          `UPDATE chat_controls SET status = 'stopped', receipt_json = ?, updated_at = ?
           WHERE operation_id = ? AND status = 'accepted'`
        )
        .run(JSON.stringify(receipt), now, operationId);
      if (priorityReceipt === undefined) {
        this.#clearStopOperationIfCurrent(chatId, operationId, now);
      }
    }
  }

  markStartBusy(
    chatId: string,
    inputId: string,
    operationId: string,
    at: string,
    options: { convergeStopReason?: string; priorityReleaseReason?: string } = {}
  ): boolean {
    const now = this.#now();
    return this.#db.transaction(() => {
      if (!this.#admissionMatches(chatId, inputId, operationId)) return false;
      this.#db
        .prepare(
          `UPDATE chat_inputs
           SET status = 'pending', operation_id = ?,
               responsible_role_id = NULL, responsible_role_revision = NULL,
               responsible_runtime_id = NULL,
               revision = revision + 1, updated_at = ?
           WHERE input_id = ? AND chat_id = ?`
        )
        .run(operationId, now, inputId, chatId);
      this.#db
        .prepare(
          `UPDATE chat_chats
           SET current_input_id = NULL, current_execution_id = NULL,
               current_execution_state = NULL, dispatch_after = ?,
               busy_attempts = busy_attempts + 1, resume_current_execution = 0,
               updated_at = ?
           WHERE chat_id = ?`
        )
        .run(at, now, chatId);
      if (options.convergeStopReason !== undefined) {
        this.#convergeStopForInput(
          chatId,
          inputId,
          options.convergeStopReason,
          now,
          options.priorityReleaseReason
        );
      }
      return true;
    })();
  }

  markStartFailure(
    chatId: string,
    inputId: string,
    operationId: string | null,
    status: 'rejected' | 'unknown',
    reasonCode: string,
    executionId?: string,
    options: { convergeStopReason?: string } = {}
  ): boolean {
    const now = this.#now();
    return this.#db.transaction(() => {
      if (!this.#admissionMatches(chatId, inputId, operationId)) return false;
      this.#db
        .prepare(
          `UPDATE chat_inputs
           SET status = ?, reason_code = ?, execution_id = COALESCE(?, execution_id),
               revision = revision + 1, updated_at = ?
           WHERE input_id = ? AND chat_id = ?`
        )
        .run(status, reasonCode, executionId ?? null, now, inputId, chatId);
      this.#db
        .prepare(
          `UPDATE chat_chats
           SET queue_paused = 1, stop_operation_id = NULL,
               current_input_id = CASE WHEN ? = 'rejected' THEN NULL ELSE current_input_id END,
               current_execution_id = CASE WHEN ? = 'rejected' THEN NULL ELSE COALESCE(?, current_execution_id) END,
               current_execution_state = CASE WHEN ? = 'unknown' AND ? IS NOT NULL
                 THEN 'unknown' ELSE NULL END,
               resume_current_execution = CASE WHEN ? = 'rejected' THEN 0
                 ELSE resume_current_execution END,
               updated_at = ?
           WHERE chat_id = ?`
        )
        .run(
          status,
          status,
          executionId ?? null,
          status,
          executionId ?? null,
          status,
          now,
          chatId
        );
      const input = this.getInputInChat(chatId, inputId);
      if (input?.priorityOperationId !== undefined) {
        // The chat update above already cleared the owner in this transaction;
        // a second conditional clear on the old operation id cannot match.
        this.#cancelPriorityMarker(
          chatId,
          inputId,
          input.priorityOperationId,
          `start_${status}`,
          now
        );
      }
      if (options.convergeStopReason !== undefined) {
        this.#convergeStopForInput(
          chatId,
          inputId,
          options.convergeStopReason,
          now,
          undefined,
          status === 'rejected' ? 'start_rejected' : 'start_unknown'
        );
      }
      return true;
    })();
  }

  markPreDispatchFailure(chatId: string, inputId: string, reasonCode: string): void {
    this.#db.transaction(() => {
      const now = this.#now();
      const input = this.getInputInChat(chatId, inputId);
      if (input?.priorityOperationId !== undefined) {
        this.#cancelPriorityMarker(
          chatId,
          inputId,
          input.priorityOperationId,
          'start_rejected',
          now
        );
      }
      this.#db
        .prepare(
          `UPDATE chat_inputs
           SET status = 'rejected', reason_code = ?, operation_id = NULL,
               revision = revision + 1, updated_at = ?
           WHERE input_id = ? AND chat_id = ?`
        )
        .run(reasonCode, now, inputId, chatId);
      this.#db
        .prepare(
          `UPDATE chat_chats
           SET queue_paused = 1, stop_operation_id = NULL,
               current_input_id = NULL, current_execution_id = NULL,
               current_execution_state = NULL, resume_current_execution = 0, updated_at = ?
           WHERE chat_id = ?`
        )
        .run(now, chatId);
      // A pre-Runtime refusal still settles the original admission bound to
      // this input. Reuse the target-bound convergence so a reopened database
      // already sees the matching stop and cancelled selection, without
      // granting a release or touching another operation.
      this.#convergeStopForInput(
        chatId,
        inputId,
        'target_not_started',
        now,
        undefined,
        'start_rejected'
      );
    })();
  }

  getDirectoryCommand(inputId: string): ChatDirectoryCommandRow | undefined {
    const row = this.#db
      .prepare('SELECT * FROM chat_directory_commands WHERE input_id = ?')
      .get(inputId);
    return row === undefined ? undefined : directoryCommandRow(row);
  }

  hasExecutionHistory(chatId: string): boolean {
    return (
      this.#db
        .prepare(
          `SELECT 1 AS present FROM chat_inputs
           WHERE chat_id = ? AND execution_id IS NOT NULL LIMIT 1`
        )
        .get(chatId) !== undefined
    );
  }

  latestCompletedMessageInputId(chatId: string, beforeQueueOrder?: number): string | undefined {
    const row =
      beforeQueueOrder === undefined
        ? this.#db
            .prepare(
              `SELECT input_id FROM chat_inputs
               WHERE chat_id = ? AND kind = 'message' AND status = 'succeeded'
               ORDER BY queue_order DESC LIMIT 1`
            )
            .get(chatId)
        : this.#db
            .prepare(
              `SELECT input_id FROM chat_inputs
               WHERE chat_id = ? AND kind = 'message' AND status = 'succeeded'
                 AND queue_order < ?
               ORDER BY queue_order DESC LIMIT 1`
            )
            .get(chatId, beforeQueueOrder);
    return row === undefined ? undefined : string(record(row).input_id);
  }

  handoffInputs(chatId: string): ChatInputRow[] {
    return this.#db
      .prepare(
        `SELECT * FROM chat_inputs
         WHERE chat_id = ? AND kind = 'message'
         ORDER BY queue_order ASC`
      )
      .all(chatId)
      .map((row) => inputRow(row));
  }

  handoffRecords(chatId: string): ChatRecord[] {
    return this.#db
      .prepare(
        `SELECT * FROM chat_records
         WHERE chat_id = ? AND kind IN ('reply.delta','terminal')
         ORDER BY sequence ASC`
      )
      .all(chatId)
      .map(recordRow);
  }

  latestKnownContextWindow(chatId: string): number | undefined {
    const row = this.#db
      .prepare(
        `SELECT data_json FROM chat_records
         WHERE chat_id = ? AND kind = 'usage'
         ORDER BY sequence DESC LIMIT 1`
      )
      .get(chatId);
    if (row === undefined) return undefined;
    const data = parseJson(record(row).data_json);
    if (typeof data !== 'object' || data === null) return undefined;
    const contextWindow = (data as Record<string, unknown>).contextWindow;
    return typeof contextWindow === 'number' &&
      Number.isFinite(contextWindow) &&
      contextWindow > 0
      ? Math.floor(contextWindow)
      : undefined;
  }

  /**
   * Re-binds an in-flight admission to the deterministically derived handoff
   * operation after the original resume was definitively lost.
   */
  rebindInputOperation(
    chatId: string,
    inputId: string,
    expectedOperationId: string,
    nextOperationId: string
  ): boolean {
    const result = this.#db
      .prepare(
        `UPDATE chat_inputs
         SET operation_id = ?, revision = revision + 1, updated_at = ?
         WHERE chat_id = ? AND input_id = ? AND operation_id = ?
           AND status = 'preparing'
           AND EXISTS (
             SELECT 1 FROM chat_chats
             WHERE chat_id = ? AND current_input_id = ? AND current_execution_id IS NULL
           )`
      )
      .run(
        nextOperationId,
        this.#now(),
        chatId,
        inputId,
        expectedOperationId,
        chatId,
        inputId
      );
    return result.changes === 1;
  }

  beginDirectoryCommand(input: {
    readonly inputId: string;
    readonly chatId: string;
    readonly operationId: string;
    readonly requestedPath: string;
    readonly fromDirectory: string;
    readonly targetDirectory: string;
    readonly nativeSessionRef?: { readonly runtimeId: string; readonly sessionId: string };
  }): ChatDirectoryCommandRow | undefined {
    const existing = this.getDirectoryCommand(input.inputId);
    if (existing !== undefined) {
      return existing.operationId === input.operationId &&
        existing.targetDirectory === input.targetDirectory
        ? existing
        : undefined;
    }
    const now = this.#now();
    return this.#db.transaction(() => {
      if (!this.#admissionMatches(input.chatId, input.inputId, input.operationId)) {
        return undefined;
      }
      if (this.hasActiveCompactControl(input.chatId)) {
        return undefined;
      }
      this.#db
        .prepare(
          `INSERT INTO chat_directory_commands
           (input_id, chat_id, requested_path, from_directory, target_directory,
            operation_id, runtime_id, native_session_id, status, reason_code,
            created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'moving', NULL, ?, ?)`
        )
        .run(
          input.inputId,
          input.chatId,
          input.requestedPath,
          input.fromDirectory,
          input.targetDirectory,
          input.operationId,
          input.nativeSessionRef?.runtimeId ?? null,
          input.nativeSessionRef?.sessionId ?? null,
          now,
          now
        );
      return this.getDirectoryCommand(input.inputId);
    })();
  }

  completeDirectoryCommand(
    chatId: string,
    inputId: string,
    operationId: string,
    targetDirectory: string,
    options: { readonly pause?: boolean } = {}
  ): boolean {
    const now = this.#now();
    return this.#db.transaction(() => {
      if (!this.#admissionMatches(chatId, inputId, operationId)) return false;
      this.#db
        .prepare(
          `UPDATE chat_chats
           SET directory = ?, current_input_id = NULL, current_execution_id = NULL,
               current_execution_state = NULL, runtime_cursor = 0,
               queue_paused = CASE WHEN ? = 1 THEN 1 ELSE queue_paused END,
               stop_operation_id = CASE WHEN ? = 1 THEN NULL ELSE stop_operation_id END,
               resume_current_execution = 0, updated_at = ?
           WHERE chat_id = ?`
        )
        .run(
          targetDirectory,
          options.pause === true ? 1 : 0,
          options.pause === true ? 1 : 0,
          now,
          chatId
        );
      this.#db
        .prepare(
          `UPDATE chat_inputs
           SET status = 'succeeded', reason_code = NULL, revision = revision + 1,
               updated_at = ?
           WHERE input_id = ? AND chat_id = ?`
        )
        .run(now, inputId, chatId);
      this.#db
        .prepare(
          `UPDATE chat_directory_commands
           SET status = 'succeeded', target_directory = ?, reason_code = NULL, updated_at = ?
           WHERE input_id = ? AND chat_id = ?`
        )
        .run(targetDirectory, now, inputId, chatId);
      this.#convergeStopForInput(
        chatId,
        inputId,
        'target_not_started',
        now,
        'directory_committed'
      );
      return true;
    })();
  }

  completeNoSessionDirectoryCommand(input: {
    readonly chatId: string;
    readonly inputId: string;
    readonly operationId: string;
    readonly requestedPath: string;
    readonly fromDirectory: string;
    readonly targetDirectory: string;
  }): boolean {
    const now = this.#now();
    return this.#db.transaction(() => {
      if (!this.#admissionMatches(input.chatId, input.inputId, input.operationId)) {
        return false;
      }
      const existing = this.getDirectoryCommand(input.inputId);
      if (existing === undefined) {
        this.#db
          .prepare(
            `INSERT INTO chat_directory_commands
             (input_id, chat_id, requested_path, from_directory, target_directory,
              operation_id, runtime_id, native_session_id, status, reason_code,
              created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 'succeeded', NULL, ?, ?)`
          )
          .run(
            input.inputId,
            input.chatId,
            input.requestedPath,
            input.fromDirectory,
            input.targetDirectory,
            input.operationId,
            now,
            now
          );
      } else {
        this.#db
          .prepare(
            `UPDATE chat_directory_commands
             SET status = 'succeeded', target_directory = ?, reason_code = NULL, updated_at = ?
             WHERE input_id = ? AND chat_id = ?`
          )
          .run(input.targetDirectory, now, input.inputId, input.chatId);
      }
      this.#db
        .prepare(
          `UPDATE chat_chats
           SET directory = ?, current_input_id = NULL, current_execution_id = NULL,
               current_execution_state = NULL, runtime_cursor = 0,
               resume_current_execution = 0, updated_at = ?
           WHERE chat_id = ?`
        )
        .run(input.targetDirectory, now, input.chatId);
      this.#db
        .prepare(
          `UPDATE chat_inputs
           SET status = 'succeeded', reason_code = NULL, revision = revision + 1,
               updated_at = ?
           WHERE input_id = ? AND chat_id = ?`
        )
        .run(now, input.inputId, input.chatId);
      this.#convergeStopForInput(
        input.chatId,
        input.inputId,
        'target_not_started',
        now,
        'directory_committed'
      );
      return true;
    })();
  }

  failDirectoryCommand(
    chatId: string,
    inputId: string,
    operationId: string,
    status: 'rejected' | 'unknown',
    reasonCode: string
  ): boolean {
    const now = this.#now();
    return this.#db.transaction(() => {
      if (!this.#admissionMatches(chatId, inputId, operationId)) return false;
      this.#db
        .prepare(
          `UPDATE chat_directory_commands
           SET status = ?, reason_code = ?, updated_at = ?
           WHERE input_id = ? AND chat_id = ?`
        )
        .run(status, reasonCode, now, inputId, chatId);
      this.#db
        .prepare(
          `UPDATE chat_inputs
           SET status = ?, reason_code = ?, recovery_attempted = 0,
               revision = revision + 1, updated_at = ?
           WHERE input_id = ? AND chat_id = ?`
        )
        .run(status, reasonCode, now, inputId, chatId);
      this.#db
        .prepare(
          `UPDATE chat_chats
           SET queue_paused = 1, stop_operation_id = NULL,
               current_input_id = CASE WHEN ? = 'rejected' THEN NULL ELSE current_input_id END,
               current_execution_id = NULL, current_execution_state = NULL,
               resume_current_execution = 0, updated_at = ?
           WHERE chat_id = ?`
        )
        .run(status, now, chatId);
      if (status === 'rejected') {
        this.#convergeStopForInput(
          chatId,
          inputId,
          'target_not_started',
          now,
          undefined,
          'directory_refused'
        );
      }
      return true;
    })();
  }

  executionOwnership(
    executionId: string
  ): readonly { readonly chatId: string; readonly inputId: string }[] {
    return this.#db
      .prepare(
        `SELECT chat_id, input_id FROM chat_inputs
         WHERE execution_id = ? ORDER BY queue_order ASC LIMIT 2`
      )
      .all(executionId)
      .map((row) => {
        const value = record(row);
        return { chatId: string(value.chat_id), inputId: string(value.input_id) };
      });
  }

  matchesCurrentInputExecution(
    chatId: string,
    inputId: string,
    executionId: string
  ): boolean {
    return (
      this.#db
        .prepare(
          `SELECT 1 AS present FROM chat_chats
           WHERE chat_id = ? AND current_input_id = ? AND current_execution_id = ?`
        )
        .get(chatId, inputId, executionId) !== undefined
    );
  }

  setCurrentExecutionState(chatId: string, state: string): void {
    this.#db
      .prepare(
        'UPDATE chat_chats SET current_execution_state = ?, updated_at = ? WHERE chat_id = ?'
      )
      .run(state, this.#now(), chatId);
  }

  setCurrentExecutionStateIfCurrent(
    chatId: string,
    executionId: string,
    state: string
  ): boolean {
    const result = this.#db
      .prepare(
        `UPDATE chat_chats SET current_execution_state = ?, updated_at = ?
         WHERE chat_id = ? AND current_execution_id = ?`
      )
      .run(state, this.#now(), chatId, executionId);
    return result.changes === 1;
  }

  finalizeTerminal(input: {
    readonly chatId: string;
    readonly inputId: string;
    readonly executionId: string;
    readonly state: 'succeeded' | 'failed' | 'interrupted';
    readonly reasonCode?: string;
    readonly nativeSessionRef?: { readonly runtimeId: string; readonly sessionId: string };
  }):
    | {
        readonly status: 'applied';
        readonly pause: boolean;
        readonly consumedHandoff?: ChatPendingHandoff;
        readonly priority?:
          | {
              readonly action: 'released' | 'cancelled';
              readonly operationId: string;
              readonly inputId: string;
              readonly reasonCode: string;
            }
          | undefined;
      }
    | { readonly status: 'stale' } {
    return this.#db.transaction(() => {
      const chat = this.getChat(input.chatId);
      if (
        chat === undefined ||
        chat.currentInputId !== input.inputId ||
        chat.currentExecutionId !== input.executionId
      ) {
        return { status: 'stale' as const };
      }
      const now = this.#now();
      const pause =
        input.state === 'failed' ||
        (input.state === 'interrupted' && !chat.resumeCurrentExecution);
      const pendingHandoff = chat.pendingHandoff;
      const consumeHandoff =
        pendingHandoff !== undefined &&
        input.state === 'succeeded' &&
        input.nativeSessionRef !== undefined;
      const clearPendingHandoff = consumeHandoff;
      const inputNativeJson =
        input.nativeSessionRef === undefined
          ? null
          : JSON.stringify(input.nativeSessionRef);
      const nativeJson =
        pendingHandoff !== undefined && !consumeHandoff ? null : inputNativeJson;
      this.#db
        .prepare(
          `UPDATE chat_inputs
           SET status = ?, reason_code = COALESCE(?, reason_code),
               revision = revision + 1, updated_at = ?
           WHERE input_id = ? AND chat_id = ?`
        )
        .run(input.state, input.reasonCode ?? null, now, input.inputId, input.chatId);
      this.#db
        .prepare(
          `UPDATE chat_chats
           SET current_input_id = NULL, current_execution_id = NULL,
               current_execution_state = NULL,
               native_session_ref_json = CASE WHEN ? = 1 THEN ?
                 ELSE COALESCE(?, native_session_ref_json) END,
               pending_handoff_json = CASE WHEN ? = 1 THEN NULL ELSE pending_handoff_json END,
               runtime_cursor = 0, resume_current_execution = 0,
               queue_paused = CASE WHEN ? = 1 THEN 1 ELSE queue_paused END,
               updated_at = ?
           WHERE chat_id = ? AND current_input_id = ? AND current_execution_id = ?`
        )
        .run(
          pendingHandoff === undefined ? 0 : 1,
          nativeJson,
          nativeJson,
          clearPendingHandoff ? 1 : 0,
          pause ? 1 : 0,
          now,
          input.chatId,
          input.inputId,
          input.executionId
        );

      let priority:
        | {
            action: 'released' | 'cancelled';
            operationId: string;
            inputId: string;
            reasonCode: string;
          }
        | undefined;
      const controls = this.#db
        .prepare(
          `SELECT * FROM chat_controls
           WHERE chat_id = ? AND kind = 'stop' AND target_input_id = ?
             AND status IN ('accepted','stopped')
             AND (target_execution_id IS NULL OR target_execution_id = ?)`
        )
        .all(input.chatId, input.inputId, input.executionId)
        .map(controlRow);
      for (const control of controls) {
        const receipt = parsePriorityControlReceipt(control.receiptJson);
        let nextReceipt = this.#mergeStopReceipt(
          {
            operationId: control.operationId,
            chatId: input.chatId,
            status: 'stopped',
            reasonCode: 'execution_terminal'
          },
          control.receiptJson
        ) as Record<string, unknown>;
        let nextStatus = control.status === 'accepted' ? 'stopped' : control.status;
        if (receipt !== undefined) {
          const markerInput = this.priorityInput(control.operationId);
          if (
            input.state === 'interrupted' &&
            markerInput !== undefined &&
            receipt.priority !== 'consumed' &&
            receipt.priority !== 'cancelled' &&
            chat.stopOperationId === control.operationId
          ) {
            const state: ChatPriorityState = this.#priorityBlocked(
              chat.chatId,
              markerInput.queueOrder
            )
              ? 'waiting_directory'
              : 'selected';
            this.#db
              .prepare(
                `UPDATE chat_chats
                 SET queue_paused = 0, revision = revision + 1, updated_at = ?
                 WHERE chat_id = ? AND stop_operation_id = ?`
              )
              .run(now, input.chatId, control.operationId);
            nextReceipt = {
              ...nextReceipt,
              priority: state,
              priorityReason: 'execution_interrupted'
            };
            priority = {
              action: 'released',
              operationId: control.operationId,
              inputId: markerInput.inputId,
              reasonCode: 'execution_interrupted'
            };
          } else if (
            markerInput !== undefined &&
            receipt.priority !== 'consumed' &&
            receipt.priority !== 'cancelled'
          ) {
            this.#db
              .prepare(
                `UPDATE chat_inputs
                 SET priority_operation_id = NULL, revision = revision + 1, updated_at = ?
                 WHERE chat_id = ? AND input_id = ? AND priority_operation_id = ?`
              )
              .run(now, input.chatId, markerInput.inputId, control.operationId);
            const reasonCode =
              input.state === 'failed' ? 'execution_failed' : 'execution_terminal';
            nextReceipt = {
              ...nextReceipt,
              priority: 'cancelled',
              priorityReason: reasonCode
            };
            priority = {
              action: 'cancelled',
              operationId: control.operationId,
              inputId: markerInput.inputId,
              reasonCode
            };
          }
        }
        if (control.status === 'accepted') {
          this.#db
            .prepare(
              `UPDATE chat_controls SET status = ?, receipt_json = ?, updated_at = ?
               WHERE operation_id = ? AND status = 'accepted'`
            )
            .run(nextStatus, JSON.stringify(nextReceipt), now, control.operationId);
        } else if (priority !== undefined && receipt !== undefined) {
          this.#db
            .prepare(
              `UPDATE chat_controls SET receipt_json = ?, updated_at = ?
               WHERE operation_id = ?`
            )
            .run(JSON.stringify(nextReceipt), now, control.operationId);
        }
        if (receipt === undefined) {
          this.#clearStopOperationIfCurrent(input.chatId, control.operationId, now);
        }
      }
      return {
        status: 'applied' as const,
        pause,
        ...(consumeHandoff && pendingHandoff !== undefined
          ? { consumedHandoff: pendingHandoff }
          : {}),
        ...(priority === undefined ? {} : { priority })
      };
    })();
  }

  setRuntimeCursor(chatId: string, executionId: string, cursor: number): void {
    this.#db
      .prepare(
        `UPDATE chat_chats SET runtime_cursor = ?, updated_at = ?
         WHERE chat_id = ? AND current_execution_id = ?`
      )
      .run(cursor, this.#now(), chatId, executionId);
  }

  activeChatIds(): string[] {
    return this.#db
      .prepare(
        `SELECT c.chat_id FROM chat_chats c
         WHERE c.status = 'active'
           AND (
             (c.current_execution_id IS NOT NULL
              AND (c.queue_paused = 0
                   OR c.current_execution_state NOT IN
                     ('unknown','succeeded','failed','interrupted')
                   OR EXISTS (
                     SELECT 1 FROM chat_inputs i
                     WHERE i.chat_id = c.chat_id AND i.input_id = c.current_input_id
                       AND (i.status IN ('preparing','accepted','running','waiting')
                            OR (i.status = 'unknown'
                                AND (i.recovery_attempted = 0
                                     OR c.current_execution_state IN
                                       ('succeeded','failed','interrupted'))))
                   )))
             OR (c.current_execution_id IS NULL AND c.current_input_id IS NOT NULL
                 AND EXISTS (
                   SELECT 1 FROM chat_inputs i
                   WHERE i.chat_id = c.chat_id AND i.input_id = c.current_input_id
                     AND (i.status IN ('preparing', 'accepted')
                          OR (i.status = 'unknown' AND i.recovery_attempted = 0))
                 ))
             OR (c.current_execution_id IS NULL AND c.queue_paused = 0
                 AND EXISTS (
                   SELECT 1 FROM chat_inputs i
                   WHERE i.chat_id = c.chat_id AND i.status = 'pending'
                 ))
             OR (c.current_execution_id IS NULL AND c.current_input_id IS NULL
                 AND EXISTS (
                   SELECT 1 FROM chat_inputs i
                   JOIN chat_controls ctl
                     ON ctl.operation_id = i.priority_operation_id
                    AND ctl.chat_id = i.chat_id
                   WHERE i.chat_id = c.chat_id AND i.status = 'pending'
                     AND i.priority_operation_id IS NOT NULL
                     AND c.stop_operation_id = i.priority_operation_id
                     AND ctl.kind = 'stop' AND ctl.status = 'stopped'
                     AND COALESCE(json_extract(ctl.receipt_json, '$.priorityReason'), '')
                       NOT IN ('execution_interrupted','directory_committed','target_start_busy')
                 ))
             OR EXISTS (
               SELECT 1 FROM chat_controls ctl
               JOIN chat_inputs i
                 ON i.chat_id = ctl.chat_id AND i.input_id = ctl.target_input_id
               WHERE ctl.chat_id = c.chat_id AND ctl.kind = 'stop'
                 AND ctl.status = 'accepted' AND i.status = 'rejected'
                 AND i.operation_id IS NULL
             )
           )
         ORDER BY c.created_at ASC`
      )
      .all()
      .map((row) => string(record(row).chat_id));
  }

  setInputStatus(
    chatId: string,
    inputId: string,
    status: ChatInputStatus,
    reasonCode?: string
  ): void {
    this.#db
      .prepare(
        `UPDATE chat_inputs
         SET status = ?, reason_code = COALESCE(?, reason_code), revision = revision + 1,
             updated_at = ?
         WHERE input_id = ? AND chat_id = ?`
      )
      .run(status, reasonCode ?? null, this.#now(), inputId, chatId);
  }

  #appendRecordRow(input: {
    chatId: string;
    kind: string;
    data: Readonly<Record<string, unknown>>;
    executionId?: string;
    runtimeSequence?: number;
    dedupe?: boolean;
  }): ChatRecord | undefined {
    if (
      input.dedupe === true &&
      input.executionId !== undefined &&
      input.runtimeSequence !== undefined
    ) {
      const existing = this.#db
        .prepare(
          `SELECT sequence FROM chat_records
           WHERE chat_id = ? AND execution_id = ? AND runtime_sequence = ?`
        )
        .get(input.chatId, input.executionId, input.runtimeSequence);
      if (existing !== undefined) return undefined;
    }
    const next = this.#db
      .prepare('SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM chat_records WHERE chat_id = ?')
      .get(input.chatId);
    const sequence = number(record(next).next);
    const now = this.#now();
    this.#db
      .prepare(
        `INSERT INTO chat_records
         (chat_id, sequence, kind, data_json, execution_id, runtime_sequence, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.chatId,
        sequence,
        input.kind,
        JSON.stringify(input.data),
        input.executionId ?? null,
        input.runtimeSequence ?? null,
        now
      );
    return {
      chatId: input.chatId,
      sequence,
      kind: input.kind,
      data: input.data,
      ...(input.executionId === undefined ? {} : { executionId: input.executionId }),
      ...(input.runtimeSequence === undefined
        ? {}
        : { runtimeSequence: input.runtimeSequence }),
      createdAt: now
    };
  }

  appendRecord(input: {
    chatId: string;
    kind: string;
    data: Readonly<Record<string, unknown>>;
    executionId?: string;
    runtimeSequence?: number;
    dedupe?: boolean;
  }): ChatRecord | undefined {
    return this.#db.transaction(() => this.#appendRecordRow(input))();
  }

  completeLocalCommand(input: {
    readonly chatId: string;
    readonly commandId: string;
    readonly requestHash: string;
    readonly build: (snapshot: ChatLocalCommandSnapshot) => {
      readonly command: ChatLocalCommandName;
      readonly result: ChatLocalCommandResult;
    };
  }): ChatLocalCommandStoreResult {
    return this.#db.transaction((): ChatLocalCommandStoreResult => {
      // Missing Chat must remain 404 even when the commandId was used elsewhere.
      const chat = this.getChat(input.chatId);
      if (chat === undefined) return { status: 'missing' };
      const existing = this.getControl(input.commandId);
      if (existing !== undefined) {
        return { status: 'existing', control: existing };
      }
      if (chat.status === 'archived') return { status: 'archived' };
      const current =
        chat.currentInputId === undefined
          ? undefined
          : this.getInputInChat(chat.chatId, chat.currentInputId);
      const pendingCount = this.countPendingInputs(chat.chatId);
      const built = input.build({
        chat,
        current,
        pendingCount
      });
      const data: ChatLocalCommandRecordData = {
        schema: 'sidera.chat-local-command.v1',
        commandId: input.commandId,
        command: built.command,
        result: built.result
      };
      const record = this.#appendRecordRow({
        chatId: chat.chatId,
        kind: 'local_command',
        data: data as unknown as Readonly<Record<string, unknown>>
      });
      if (record === undefined) {
        throw new Error('local command record was not persisted');
      }
      const receipt: ChatLocalCommandReceipt = {
        commandId: input.commandId,
        chatId: chat.chatId,
        command: built.command,
        status: 'accepted',
        record
      };
      this.insertControl({
        operationId: input.commandId,
        chatId: chat.chatId,
        kind: 'local_command',
        requestHash: input.requestHash,
        status: 'completed',
        receipt: receipt as unknown as Readonly<Record<string, unknown>>
      });
      return { status: 'inserted', record };
    })();
  }

  records(chatId: string, afterSequence: number, limit: number): ChatRecordsPage {
    const rows = this.#db
      .prepare(
        `SELECT * FROM chat_records
         WHERE chat_id = ? AND sequence > ?
         ORDER BY sequence ASC LIMIT ?`
      )
      .all(chatId, afterSequence, limit)
      .map(recordRow);
    const last = rows[rows.length - 1]?.sequence ?? afterSequence;
    const more = this.#db
      .prepare('SELECT 1 AS present FROM chat_records WHERE chat_id = ? AND sequence > ? LIMIT 1')
      .get(chatId, last);
    return {
      records: rows,
      nextSequence: last,
      hasMore: more !== undefined
    };
  }

  getControl(operationId: string): ChatControlRow | undefined {
    const row = this.#db.prepare('SELECT * FROM chat_controls WHERE operation_id = ?').get(operationId);
    return row === undefined ? undefined : controlRow(row);
  }

  completeShellCommand(input: {
    readonly chatId: string;
    readonly commandId: string;
    readonly requestHash: string;
    readonly data: ChatShellCommandRecordData;
  }): ChatShellCommandStoreResult {
    return this.#db.transaction((): ChatShellCommandStoreResult => {
      const chat = this.getChat(input.chatId);
      if (chat === undefined) return { status: 'missing' };
      const existing = this.getControl(input.commandId);
      if (existing !== undefined) return { status: 'existing', control: existing };
      if (chat.status === 'archived') return { status: 'archived' };
      const record = this.#appendRecordRow({
        chatId: chat.chatId,
        kind: 'chat.shell_command',
        data: input.data as unknown as Readonly<Record<string, unknown>>
      });
      if (record === undefined) throw new Error('shell command record was not persisted');
      const receipt: ChatShellCommandReceipt = {
        commandId: input.commandId,
        chatId: chat.chatId,
        status: 'accepted',
        record
      };
      this.insertControl({
        operationId: input.commandId,
        chatId: chat.chatId,
        kind: 'shell_command',
        requestHash: input.requestHash,
        status: 'completed',
        receipt: receipt as unknown as Readonly<Record<string, unknown>>
      });
      return { status: 'accepted', record, receipt };
    })();
  }

  searchChats(query: string, limit: number): readonly ChatSearchHit[] {
    const trimmed = query.trim();
    if (trimmed === '') return [];
    const escaped = trimmed.replace(/[\\%_]/g, (char) => `\\${char}`);
    const pattern = `%${escaped}%`;
    const rows = (
      this.#db.prepare(
        `SELECT c.chat_id AS chat_id, c.updated_at AS updated_at,
                'input' AS source, i.kind AS record_kind, i.text AS text
         FROM chat_inputs i JOIN chat_chats c ON c.chat_id = i.chat_id
         WHERE i.kind = 'message' AND i.text LIKE ? ESCAPE '\\'
         UNION ALL
         SELECT c.chat_id AS chat_id, c.updated_at AS updated_at,
                'record' AS source, r.kind AS record_kind,
                COALESCE(json_extract(r.data_json, '$.delta'), '') AS text
         FROM chat_records r JOIN chat_chats c ON c.chat_id = r.chat_id
         WHERE r.kind = 'reply.delta'
           AND json_extract(r.data_json, '$.delta') LIKE ? ESCAPE '\\'
         UNION ALL
         SELECT c.chat_id AS chat_id, c.updated_at AS updated_at,
                'record' AS source, r.kind AS record_kind,
                COALESCE(json_extract(r.data_json, '$.command'), '') || char(10) ||
                COALESCE(json_extract(r.data_json, '$.stdout'), '') || char(10) ||
                COALESCE(json_extract(r.data_json, '$.stderr'), '') AS text
         FROM chat_records r JOIN chat_chats c ON c.chat_id = r.chat_id
         WHERE r.kind = 'chat.shell_command'
           AND (COALESCE(json_extract(r.data_json, '$.command'), '') LIKE ? ESCAPE '\\'
             OR COALESCE(json_extract(r.data_json, '$.stdout'), '') LIKE ? ESCAPE '\\'
             OR COALESCE(json_extract(r.data_json, '$.stderr'), '') LIKE ? ESCAPE '\\')
         ORDER BY updated_at DESC`
      ) as unknown as {
        iterate(...params: unknown[]): IterableIterator<{
          chat_id: string;
          updated_at: string;
          source: string;
          record_kind: string;
          text: string;
        }>;
      }
    ).iterate(pattern, pattern, pattern, pattern, pattern);
    const hits: ChatSearchHit[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      if (seen.has(row.chat_id)) continue;
      const text = this.#searchText(row.source, row.record_kind, row.text);
      if (text === null) continue;
      const normalized = text.replace(/\s+/g, ' ').trim();
      const index = normalized
        .toLocaleLowerCase()
        .indexOf(trimmed.toLocaleLowerCase());
      if (index < 0) continue;
      const start = Math.max(0, index - 12);
      const end = Math.min(normalized.length, start + 68);
      const slice = normalized.slice(start, end).trim();
      const snippet = `${start > 0 ? '…' : ''}${slice}${
        end < normalized.length ? '…' : ''
      }`;
      seen.add(row.chat_id);
      hits.push({ chatId: row.chat_id, snippet });
      if (hits.length >= limit) break;
    }
    return hits;
  }

  executionToolRecords(
    chatId: string,
    executionId: string,
    limit = 2000
  ): readonly ChatRecord[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM chat_records
         WHERE chat_id = ? AND execution_id = ? AND kind IN ('tool.start','tool.update')
         ORDER BY sequence ASC LIMIT ?`
      )
      .all(chatId, executionId, limit)
      .map(recordRow);
    return rows;
  }

  #searchText(source: string, _recordKind: string, raw: string): string | null {
    if (source === 'input') {
      return raw.replace(/^\s*\[Skill:[^\]]+\]\s*/i, '').trim();
    }
    return raw;
  }

  latestInput(chatId: string): ChatInputRow | undefined {
    const row = this.#db
      .prepare(
        `SELECT * FROM chat_inputs
         WHERE chat_id = ?
         ORDER BY queue_order DESC LIMIT 1`
      )
      .get(chatId);
    return row === undefined ? undefined : this.#withRefs(inputRow(row));
  }

  resumeAfterContextRestart(chatId: string): ChatRow | undefined {
    return this.#db.transaction((): ChatRow | undefined => {
      const chat = this.getChat(chatId);
      if (
        chat === undefined ||
        chat.status !== 'active' ||
        !chat.queuePaused ||
        chat.nativeSessionRef !== undefined ||
        chat.currentInputId !== undefined ||
        chat.currentExecutionId !== undefined ||
        chat.currentExecutionState !== undefined
      ) {
        return undefined;
      }
      if (this.latestContextRestart(chatId) === undefined) return undefined;
      const openControl = this.#db
        .prepare(
          `SELECT 1 AS present FROM chat_controls
           WHERE chat_id = ? AND (
             (kind = 'stop' AND status IN ('accepted','unknown'))
             OR (kind = 'approval' AND status = 'unknown')
           )
           LIMIT 1`
        )
        .get(chatId);
      if (openControl !== undefined) return undefined;
      const now = this.#now();
      // The conditional EXISTS closes the withdrawal/insert race: only the
      // earliest pending input, and only when it is an ordinary message, can
      // unlock the queue after an explicit boundary.
      const updated = this.#db
        .prepare(
          `UPDATE chat_chats
           SET queue_paused = 0, dispatch_after = NULL, busy_attempts = 0,
               revision = revision + 1, updated_at = ?
           WHERE chat_id = ? AND revision = ? AND status = 'active' AND queue_paused = 1
             AND native_session_ref_json IS NULL AND current_input_id IS NULL
             AND current_execution_id IS NULL AND current_execution_state IS NULL
             AND EXISTS (
               SELECT 1 FROM chat_controls c
               WHERE c.chat_id = ? AND c.kind = 'context_restart' AND c.status = 'accepted'
             )
             AND EXISTS (
               SELECT 1 FROM chat_inputs i
               WHERE i.chat_id = ? AND i.status = 'pending' AND i.kind = 'message'
                 AND NOT EXISTS (
                   SELECT 1 FROM chat_inputs p
                   WHERE p.chat_id = i.chat_id AND p.status = 'pending'
                     AND p.queue_order < i.queue_order
                 )
             )`
        )
        .run(now, chatId, chat.revision, chatId, chatId);
      if (updated.changes !== 1) return undefined;
      return this.getChat(chatId);
    })();
  }

  latestContextRestart(
    chatId: string
  ): { readonly operationId: string; readonly receipt?: ChatContextRestartReceipt } | undefined {
    const row = this.#db
      .prepare(
        `SELECT * FROM chat_controls
         WHERE chat_id = ? AND kind = 'context_restart' AND status = 'accepted'
         ORDER BY rowid DESC LIMIT 1`
      )
      .get(chatId);
    if (row === undefined) return undefined;
    const control = controlRow(row);
    return {
      operationId: control.operationId,
      ...(control.receiptJson === undefined
        ? {}
        : { receipt: parseContextRestartReceipt(control.receiptJson) })
    };
  }

  contextRestartReplay(input: {
    readonly operationId: string;
    readonly chatId: string;
    readonly requestHash: string;
    readonly expectedRevision: number;
    readonly expectedNativeSessionRef: { readonly runtimeId: string; readonly sessionId: string };
    readonly expectedDirectory: string;
    readonly unavailableInputId: string;
  }):
    | { readonly status: 'none' }
    | { readonly status: 'duplicate'; readonly receipt: ChatContextRestartReceipt }
    | { readonly status: 'conflict' } {
    const existing = this.getControl(input.operationId);
    if (existing === undefined) return { status: 'none' };
    const replay = this.#inspectContextRestart(existing, {
      ...input,
      revision: input.expectedRevision + 1
    });
    return replay;
  }

  #inspectContextRestart(
    existing: ChatControlRow,
    expected: {
      readonly operationId: string;
      readonly chatId: string;
      readonly requestHash: string;
      readonly revision: number;
      readonly expectedNativeSessionRef: { readonly runtimeId: string; readonly sessionId: string };
      readonly expectedDirectory: string;
      readonly unavailableInputId: string;
      readonly unavailableExecutionId?: string;
      readonly roleId?: string;
    }
  ):
    | { readonly status: 'duplicate'; readonly receipt: ChatContextRestartReceipt }
    | { readonly status: 'conflict' } {
    if (
      existing.kind !== 'context_restart' ||
      existing.chatId !== expected.chatId ||
      existing.requestHash !== expected.requestHash
    ) {
      return { status: 'conflict' };
    }
    const receipt = parseContextRestartReceipt(existing.receiptJson, {
      operationId: expected.operationId,
      chatId: expected.chatId,
      revision: expected.revision,
      fromNativeSessionRef: expected.expectedNativeSessionRef,
      unavailableInputId: expected.unavailableInputId,
      ...(expected.unavailableExecutionId === undefined
        ? {}
        : { unavailableExecutionId: expected.unavailableExecutionId }),
      ...(expected.roleId === undefined ? {} : { roleId: expected.roleId }),
      directory: expected.expectedDirectory
    });
    if (receipt === undefined) return { status: 'conflict' };
    return { status: 'duplicate', receipt: { ...receipt, status: 'duplicate' } };
  }

  restartContext(input: {
    readonly operationId: string;
    readonly chatId: string;
    readonly requestHash: string;
    readonly expectedRevision: number;
    readonly expectedNativeSessionRef: { readonly runtimeId: string; readonly sessionId: string };
    readonly expectedDirectory: string;
    readonly defaultDirectory: string;
    readonly unavailableInputId: string;
    readonly unavailableInputRevision: number;
    readonly unavailableOperationId: string;
    readonly unavailableExecutionId: string;
    readonly roleId: string;
    readonly runtimeId: string;
  }): ContextRestartStoreResult {
    return this.#db.transaction((): ContextRestartStoreResult => {
      const existing = this.getControl(input.operationId);
      if (existing !== undefined) {
        const replay = this.#inspectContextRestart(existing, {
          operationId: input.operationId,
          chatId: input.chatId,
          requestHash: input.requestHash,
          revision: input.expectedRevision + 1,
          expectedNativeSessionRef: input.expectedNativeSessionRef,
          expectedDirectory: input.expectedDirectory,
          unavailableInputId: input.unavailableInputId
        });
        return replay.status === 'conflict' ? { status: 'conflict' } : replay;
      }
      const chat = this.getChat(input.chatId);
      if (chat === undefined) return { status: 'missing' };
      if (chat.status !== 'active') return { status: 'archived' };
      if (chat.revision !== input.expectedRevision) return { status: 'revision' };
      if (!chat.queuePaused) return { status: 'not_paused' };
      if (chat.nativeSessionRef === undefined) {
        return { status: 'stale', reasonCode: 'native_session_missing' };
      }
      if (
        chat.nativeSessionRef.runtimeId !== input.expectedNativeSessionRef.runtimeId ||
        chat.nativeSessionRef.sessionId !== input.expectedNativeSessionRef.sessionId
      ) {
        return { status: 'stale', reasonCode: 'context_evidence_stale' };
      }
      if ((chat.directory ?? input.defaultDirectory) !== input.expectedDirectory) {
        return { status: 'stale', reasonCode: 'context_evidence_stale' };
      }
      if (chat.roleId !== input.roleId) {
        return { status: 'stale', reasonCode: 'context_evidence_stale' };
      }
      if (
        chat.currentInputId !== undefined ||
        chat.currentExecutionId !== undefined ||
        chat.currentExecutionState !== undefined
      ) {
        return { status: 'busy', reasonCode: 'context_busy' };
      }
      const openInput = this.#db
        .prepare(
          `SELECT status FROM chat_inputs
           WHERE chat_id = ?
             AND status IN ('pending','preparing','accepted','waiting','running','unknown')
           ORDER BY queue_order ASC LIMIT 1`
        )
        .get(input.chatId);
      if (openInput !== undefined) {
        return {
          status: 'busy',
          reasonCode:
            string(record(openInput).status) === 'pending' ? 'queue_not_empty' : 'context_busy'
        };
      }
      // Completed approval controls remain `accepted` as history. An unknown
      // reply is not definitively ended and still blocks. With no current or
      // non-terminal input/execution, only a live stop or that unknown
      // approval can still own unresolved work.
      const openControl = this.#db
        .prepare(
          `SELECT 1 AS present FROM chat_controls
           WHERE chat_id = ? AND (
             (kind = 'stop' AND status IN ('accepted','unknown'))
             OR (kind = 'approval' AND status = 'unknown')
             OR (kind = 'compact' AND status = 'preparing')
           )
           LIMIT 1`
        )
        .get(input.chatId);
      const priority = this.#db
        .prepare(
          `SELECT 1 AS present FROM chat_inputs
           WHERE chat_id = ? AND priority_operation_id IS NOT NULL LIMIT 1`
        )
        .get(input.chatId);
      const openDirectory = this.#db
        .prepare(
          `SELECT 1 AS present FROM chat_directory_commands
           WHERE chat_id = ? AND status NOT IN ('succeeded','rejected') LIMIT 1`
        )
        .get(input.chatId);
      if (openControl !== undefined || priority !== undefined || openDirectory !== undefined) {
        return { status: 'busy', reasonCode: 'control_pending' };
      }
      const latest = this.latestInput(input.chatId);
      if (
        latest === undefined ||
        latest.inputId !== input.unavailableInputId ||
        latest.revision !== input.unavailableInputRevision ||
        latest.kind !== 'message' ||
        latest.status !== 'rejected' ||
        latest.reasonCode !== 'session_resume_not_found' ||
        latest.operationId !== input.unavailableOperationId ||
        latest.responsibleRoleId !== input.roleId ||
        latest.responsibleRuntimeId !== input.expectedNativeSessionRef.runtimeId ||
        latest.responsibleRoleRevision === undefined ||
        (latest.executionId !== undefined &&
          latest.executionId !== input.unavailableExecutionId)
      ) {
        return { status: 'stale', reasonCode: 'context_evidence_stale' };
      }

      const now = this.#now();
      const updated = this.#db
        .prepare(
          `UPDATE chat_chats
           SET native_session_ref_json = NULL, queue_paused = 1,
               dispatch_after = NULL, busy_attempts = 0,
               revision = revision + 1, updated_at = ?
           WHERE chat_id = ? AND revision = ? AND status = 'active' AND queue_paused = 1
             AND role_id = ? AND current_input_id IS NULL
             AND current_execution_id IS NULL AND current_execution_state IS NULL`
        )
        .run(
          now,
          input.chatId,
          input.expectedRevision,
          input.roleId
        );
      if (updated.changes !== 1) {
        const current = this.getChat(input.chatId);
        if (current === undefined) return { status: 'missing' };
        if (current.status !== 'active') return { status: 'archived' };
        if (current.revision !== input.expectedRevision) return { status: 'revision' };
        return { status: 'stale', reasonCode: 'context_evidence_stale' };
      }
      const revision = input.expectedRevision + 1;
      if (latest.executionId === undefined) {
        const filled = this.#db
          .prepare(
            `UPDATE chat_inputs
             SET execution_id = ?, revision = revision + 1, updated_at = ?
             WHERE input_id = ? AND chat_id = ? AND status = 'rejected'
               AND reason_code = 'session_resume_not_found' AND operation_id = ?
               AND execution_id IS NULL`
          )
          .run(
            input.unavailableExecutionId,
            now,
            latest.inputId,
            input.chatId,
            input.unavailableOperationId
          );
        if (filled.changes !== 1) {
          throw new Error('context restart lost the unavailable execution binding');
        }
      }
      const boundaryRecord = this.#appendRecordRow({
        chatId: input.chatId,
        kind: 'chat.context_boundary',
        data: {
          operationId: input.operationId,
          fromNativeSessionRef: input.expectedNativeSessionRef,
          unavailableInputId: latest.inputId,
          unavailableExecutionId: input.unavailableExecutionId,
          reasonCode: 'session_resume_not_found',
          roleId: input.roleId,
          runtimeId: input.runtimeId,
          directory: input.expectedDirectory,
          revision,
          queuePaused: true,
          queueResumed: false,
          next: 'explicit_input_and_resume'
        }
      });
      if (boundaryRecord === undefined) {
        throw new Error('context boundary record was not persisted');
      }
      const receipt: ChatContextRestartReceipt = {
        operationId: input.operationId,
        chatId: input.chatId,
        status: 'accepted',
        revision,
        fromNativeSessionRef: input.expectedNativeSessionRef,
        unavailableInputId: latest.inputId,
        unavailableExecutionId: input.unavailableExecutionId,
        boundarySequence: boundaryRecord.sequence,
        roleId: input.roleId,
        runtimeId: input.runtimeId,
        directory: input.expectedDirectory,
        reasonCode: 'session_resume_not_found',
        queuePaused: true,
        next: 'explicit_input_and_resume'
      };
      const inserted = this.insertControlIfAbsent({
        operationId: input.operationId,
        chatId: input.chatId,
        kind: 'context_restart',
        requestHash: input.requestHash,
        status: 'accepted',
        receipt: receipt as unknown as Readonly<Record<string, unknown>>,
        targetInputId: latest.inputId,
        targetExecutionId: input.unavailableExecutionId
      });
      if (!inserted) throw new Error('context restart control was not persisted');
      return { status: 'accepted', receipt, record: boundaryRecord };
    })();
  }

  findControl(chatId: string, kind: string, status?: string): ChatControlRow | undefined {
    const row = status
      ? this.#db
          .prepare(
            'SELECT * FROM chat_controls WHERE chat_id = ? AND kind = ? AND status = ? ORDER BY created_at DESC LIMIT 1'
          )
          .get(chatId, kind, status)
      : this.#db
          .prepare(
            'SELECT * FROM chat_controls WHERE chat_id = ? AND kind = ? ORDER BY created_at DESC LIMIT 1'
          )
          .get(chatId, kind);
    return row === undefined ? undefined : controlRow(row);
  }

  insertControl(input: {
    operationId: string;
    chatId: string;
    kind: string;
    requestHash: string;
    status: string;
    receipt?: Readonly<Record<string, unknown>>;
  }): void {
    const now = this.#now();
    this.#db
      .prepare(
        `INSERT INTO chat_controls
         (operation_id, chat_id, kind, request_hash, status, receipt_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.operationId,
        input.chatId,
        input.kind,
        input.requestHash,
        input.status,
        input.receipt === undefined ? null : JSON.stringify(input.receipt),
        now,
        now
      );
  }

  insertControlIfAbsent(input: {
    operationId: string;
    chatId: string;
    kind: string;
    requestHash: string;
    status: string;
    receipt?: Readonly<Record<string, unknown>>;
    targetInputId?: string;
    targetExecutionId?: string;
  }): boolean {
    const now = this.#now();
    const result = this.#db
      .prepare(
        `INSERT OR IGNORE INTO chat_controls
         (operation_id, chat_id, kind, request_hash, status, receipt_json,
          target_input_id, target_execution_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.operationId,
        input.chatId,
        input.kind,
        input.requestHash,
        input.status,
        input.receipt === undefined ? null : JSON.stringify(input.receipt),
        input.targetInputId ?? null,
        input.targetExecutionId ?? null,
        now,
        now
      );
    return result.changes === 1;
  }

  /**
   * Atomically admits one approval reply per chat/execution/request. The row is
   * reserved as unknown before the caller crosses the Runtime boundary; an exact
   * replay only reads it, and a competing operation cannot reuse the request.
   */
  beginApprovalReply(input: {
    readonly operationId: string;
    readonly chatId: string;
    readonly inputId: string;
    readonly executionId: string;
    readonly requestId: string;
    readonly decision: 'once' | 'reject';
    readonly requestHash: string;
  }):
    | { readonly status: 'reserved'; readonly receipt: ChatApprovalReplyReceipt }
    | { readonly status: 'replay'; readonly receipt: ChatApprovalReplyReceipt }
    | { readonly status: 'rejected'; readonly reasonCode: string }
    | { readonly status: 'conflict' }
    | { readonly status: 'not_current' }
    | { readonly status: 'archived' }
    | { readonly status: 'terminal' }
    | { readonly status: 'not_found' } {
    return this.#db.transaction(() => {
      const inspectExisting = (existing: ChatControlRow) => {
        if (existing.kind !== 'approval') {
          return { status: 'conflict' } as const;
        }
        const receipt = parseApprovalControlReceipt(existing.receiptJson);
        if (
          receipt === undefined ||
          receipt.operationId !== input.operationId ||
          receipt.chatId !== input.chatId ||
          receipt.inputId !== input.inputId ||
          receipt.executionId !== input.executionId ||
          receipt.requestId !== input.requestId ||
          receipt.decision !== input.decision
        ) {
          return { status: 'conflict' } as const;
        }
        if (existing.status === 'accepted' || existing.status === 'unknown') {
          return { status: 'replay', receipt } as const;
        }
        if (existing.status === 'rejected') {
          return {
            status: 'rejected',
            reasonCode: receipt.reasonCode ?? 'approval_reply_rejected'
          } as const;
        }
        return { status: 'conflict' } as const;
      };
      const existing = this.getControl(input.operationId);
      if (existing !== undefined) return inspectExisting(existing);
      const chat = this.getChat(input.chatId);
      if (chat !== undefined && chat.status === 'archived') {
        return { status: 'archived' } as const;
      }
      if (
        chat === undefined ||
        chat.currentInputId !== input.inputId ||
        chat.currentExecutionId !== input.executionId
      ) {
        return { status: 'not_current' } as const;
      }
      const approvalControls = this.#db
        .prepare(
          `SELECT * FROM chat_controls
           WHERE chat_id = ? AND kind = 'approval' AND target_execution_id = ?`
        )
        .all(input.chatId, input.executionId)
        .map(controlRow);
      for (const control of approvalControls) {
        const receipt = parseApprovalControlReceipt(control.receiptJson);
        if (receipt?.requestId !== input.requestId) continue;
        if (control.status === 'rejected') {
          return {
            status: 'rejected',
            reasonCode: receipt.reasonCode ?? 'approval_reply_rejected'
          } as const;
        }
        return { status: 'conflict' } as const;
      }
      if (
        chat.currentExecutionState !== undefined &&
        TERMINAL_EXECUTION_STATES.has(chat.currentExecutionState)
      ) {
        return { status: 'terminal' } as const;
      }
      const records = this.#db
        .prepare(
          `SELECT data_json FROM chat_records
           WHERE chat_id = ? AND execution_id = ? AND kind = 'approval'
           ORDER BY sequence DESC`
        )
        .all(input.chatId, input.executionId);
      const latest = records
        .map((row): Record<string, unknown> | undefined => {
          const data = parseJson(record(row).data_json);
          if (data === null || typeof data !== 'object' || Array.isArray(data)) {
            return undefined;
          }
          const value = data as Record<string, unknown>;
          return value.requestId === input.requestId ? value : undefined;
        })
        .find((data): data is Record<string, unknown> => data !== undefined);
      if (latest === undefined || latest.status !== 'pending') {
        return { status: 'not_found' } as const;
      }
      const receipt: ChatApprovalReplyReceipt = {
        operationId: input.operationId,
        chatId: input.chatId,
        inputId: input.inputId,
        executionId: input.executionId,
        requestId: input.requestId,
        decision: input.decision,
        status: 'unknown',
        reasonCode: 'approval_reply_pending'
      };
      const inserted = this.insertControlIfAbsent({
        operationId: input.operationId,
        chatId: input.chatId,
        kind: 'approval',
        requestHash: input.requestHash,
        status: 'unknown',
        receipt: receipt as unknown as Readonly<Record<string, unknown>>,
        targetInputId: input.inputId,
        targetExecutionId: input.executionId
      });
      if (inserted) return { status: 'reserved', receipt } as const;
      const raced = this.getControl(input.operationId);
      return raced === undefined ? ({ status: 'conflict' } as const) : inspectExisting(raced);
    })();
  }

  completeApprovalReply(
    operationId: string,
    status: 'accepted' | 'unknown' | 'rejected',
    reasonCode?: string
  ): ChatApprovalReplyReceipt | undefined {
    return this.#db.transaction(() => {
      const control = this.getControl(operationId);
      if (control === undefined || control.kind !== 'approval') return undefined;
      const receipt = parseApprovalControlReceipt(control.receiptJson);
      if (receipt === undefined) return undefined;
      const { reasonCode: _previous, ...base } = receipt;
      const next: ChatApprovalReplyReceipt = {
        ...base,
        status: status === 'accepted' ? 'accepted' : 'unknown',
        ...(reasonCode === undefined ? {} : { reasonCode })
      };
      this.updateControl(operationId, status, next as unknown as Readonly<Record<string, unknown>>);
      return next;
    })();
  }

  beginStop(input: {
    operationId: string;
    chatId: string;
    requestHash: string;
    receipt: Readonly<Record<string, unknown>>;
    targetInputId?: string;
    targetExecutionId?: string;
  }): boolean {
    return this.#db.transaction(() => {
      if (this.findControl(input.chatId, 'stop', 'accepted') !== undefined) return false;
      const inserted = this.insertControlIfAbsent({
        operationId: input.operationId,
        chatId: input.chatId,
        kind: 'stop',
        requestHash: input.requestHash,
        status: 'accepted',
        receipt: input.receipt,
        ...(input.targetInputId === undefined ? {} : { targetInputId: input.targetInputId }),
        ...(input.targetExecutionId === undefined
          ? {}
          : { targetExecutionId: input.targetExecutionId })
      });
      if (!inserted) return false;
      this.cancelAllPriorities(input.chatId, 'later_stop');
      this.#db
        .prepare(
          `UPDATE chat_chats
           SET queue_paused = 1, stop_operation_id = ?, revision = revision + 1, updated_at = ?
           WHERE chat_id = ?`
        )
        .run(input.operationId, this.#now(), input.chatId);
      return true;
    })();
  }

  switchRole(input: {
    readonly operationId: string;
    readonly chatId: string;
    readonly expectedRevision: number;
    readonly targetRoleId: string;
    readonly targetRoleRevision: number;
    readonly runtimeId: string;
    readonly sourceRuntimeId?: string;
    readonly requestHash: string;
  }): RoleSwitchStoreResult {
    return this.#db.transaction((): RoleSwitchStoreResult => {
      const readExisting = (): RoleSwitchStoreResult | undefined => {
        const existing = this.getControl(input.operationId);
        if (existing === undefined) return undefined;
        if (
          existing.kind !== 'role_switch' ||
          existing.chatId !== input.chatId ||
          existing.requestHash !== input.requestHash
        ) {
          return { status: 'conflict' };
        }
        const receipt = parseRoleSwitchReceipt(existing.receiptJson, {
          operationId: input.operationId,
          chatId: input.chatId,
          toRoleId: input.targetRoleId,
          revision: input.expectedRevision + 1
        });
        if (receipt === undefined) return { status: 'conflict' };
        return { status: 'duplicate', receipt: { ...receipt, status: 'duplicate' } };
      };
      const existing = readExisting();
      if (existing !== undefined) return existing;
      const chat = this.getChat(input.chatId);
      if (chat === undefined) return { status: 'missing' };
      if (chat.status !== 'active') return { status: 'archived' };
      if (chat.revision !== input.expectedRevision) return { status: 'revision' };
      if (chat.queuePaused) return { status: 'paused' };
      if (chat.roleId === input.targetRoleId) return { status: 'same_role' };
      if (
        chat.currentInputId !== undefined ||
        chat.currentExecutionId !== undefined ||
        chat.currentExecutionState !== undefined
      ) {
        return { status: 'busy', reasonCode: 'chat_busy' };
      }
      const openInput = this.#db
        .prepare(
          `SELECT status FROM chat_inputs
           WHERE chat_id = ?
             AND status IN ('pending','preparing','accepted','waiting','running','unknown')
           ORDER BY queue_order ASC LIMIT 1`
        )
        .get(input.chatId);
      if (openInput !== undefined) {
        const status = string(record(openInput).status);
        return {
          status: 'busy',
          reasonCode:
            status === 'pending'
              ? 'queue_not_empty'
              : status === 'unknown'
                ? 'unknown_pending'
                : 'chat_busy'
        };
      }
      const openControl = this.#db
        .prepare(
          `SELECT 1 AS present FROM chat_controls
           WHERE chat_id = ? AND (
             (kind IN ('stop','approval') AND status IN ('accepted','unknown'))
             OR (kind = 'compact' AND status = 'preparing')
           )
           LIMIT 1`
        )
        .get(input.chatId);
      const priority = this.#db
        .prepare(
          `SELECT 1 AS present FROM chat_inputs
           WHERE chat_id = ? AND priority_operation_id IS NOT NULL LIMIT 1`
        )
        .get(input.chatId);
      const openDirectory = this.#db
        .prepare(
          `SELECT 1 AS present FROM chat_directory_commands
           WHERE chat_id = ? AND status NOT IN ('succeeded','rejected') LIMIT 1`
        )
        .get(input.chatId);
      if (openControl !== undefined || priority !== undefined || openDirectory !== undefined) {
        return { status: 'busy', reasonCode: 'control_pending' };
      }
      const now = this.#now();
      const coveredThroughInputId = this.latestCompletedMessageInputId(input.chatId);
      const hasHistory =
        chat.nativeSessionRef !== undefined || coveredThroughInputId !== undefined;
      const sourceRuntimeId =
        chat.nativeSessionRef?.runtimeId ??
        input.sourceRuntimeId ??
        (() => {
          const row = this.#db
            .prepare(
              `SELECT responsible_runtime_id FROM chat_inputs
               WHERE chat_id = ? AND responsible_runtime_id IS NOT NULL
               ORDER BY queue_order DESC LIMIT 1`
            )
            .get(input.chatId);
          return row === undefined
            ? undefined
            : optionalString(record(row).responsible_runtime_id);
        })();
      const pendingHandoff: ChatPendingHandoff | undefined = hasHistory
        ? {
            handoffId: randomUUID(),
            reason: 'role_switched',
            ...(coveredThroughInputId === undefined ? {} : { coveredThroughInputId }),
            ...(sourceRuntimeId === undefined ? {} : { fromRuntimeId: sourceRuntimeId }),
            createdAt: now
          }
        : undefined;
      const nextSettings: {
        model?: ChatSettingsOverrides['model'];
        thinking?: ChatSettingsOverrides['thinking'];
        permissionMode?: ChatSettingsOverrides['permissionMode'];
      } = { ...chat.settings };
      delete nextSettings.model;
      delete nextSettings.thinking;
      const updated = this.#db
        .prepare(
          `UPDATE chat_chats
           SET role_id = ?, settings_json = ?, native_session_ref_json = NULL,
               pending_handoff_json = ?, revision = revision + 1, updated_at = ?
           WHERE chat_id = ? AND revision = ? AND status = 'active' AND queue_paused = 0
             AND current_input_id IS NULL AND current_execution_id IS NULL
             AND current_execution_state IS NULL`
        )
        .run(
          input.targetRoleId,
          JSON.stringify(nextSettings),
          pendingHandoff === undefined ? null : JSON.stringify(pendingHandoff),
          now,
          input.chatId,
          input.expectedRevision
        );
      if (updated.changes !== 1) {
        return readExisting() ?? { status: 'revision' };
      }
      const revision = input.expectedRevision + 1;
      const receipt: ChatRoleSwitchReceipt = {
        operationId: input.operationId,
        chatId: input.chatId,
        status: 'accepted',
        fromRoleId: chat.roleId,
        toRoleId: input.targetRoleId,
        targetRoleRevision: input.targetRoleRevision,
        runtimeId: input.runtimeId,
        revision
      };
      this.insertControl({
        operationId: input.operationId,
        chatId: input.chatId,
        kind: 'role_switch',
        requestHash: input.requestHash,
        status: 'accepted',
        receipt: receipt as unknown as Readonly<Record<string, unknown>>
      });
      const switchedRecord = this.#appendRecordRow({
        chatId: input.chatId,
        kind: 'chat.role_switched',
        data: {
          operationId: input.operationId,
          fromRoleId: chat.roleId,
          toRoleId: input.targetRoleId,
          fromRevision: chat.revision,
          revision,
          targetRoleRevision: input.targetRoleRevision,
          runtimeId: input.runtimeId,
          ...(pendingHandoff === undefined
            ? {}
            : {
                handoffId: pendingHandoff.handoffId,
                handoffReason: pendingHandoff.reason,
                ...(pendingHandoff.coveredThroughInputId === undefined
                  ? {}
                  : { coveredThroughInputId: pendingHandoff.coveredThroughInputId }),
                ...(pendingHandoff.fromRuntimeId === undefined
                  ? {}
                  : { fromRuntimeId: pendingHandoff.fromRuntimeId })
              })
        }
      });
      if (switchedRecord === undefined) throw new Error('role switch record was not persisted');
      return { status: 'accepted', receipt, record: switchedRecord };
    })();
  }

  resetRecoveryAttempts(): void {
    this.#db
      .prepare(
        `UPDATE chat_inputs SET recovery_attempted = 0
         WHERE status = 'unknown' AND input_id IN (
           SELECT current_input_id FROM chat_chats WHERE current_input_id IS NOT NULL
         )`
      )
      .run();
  }

  markRecoveryAttemptedIfCurrent(
    chatId: string,
    inputId: string,
    operationId: string
  ): boolean {
    const result = this.#db
      .prepare(
        `UPDATE chat_inputs
         SET recovery_attempted = 1
         WHERE input_id = ? AND chat_id = ? AND operation_id = ?
           AND status IN ('preparing','unknown')
           AND EXISTS (
             SELECT 1 FROM chat_chats
             WHERE chat_id = ? AND current_input_id = ?
           )`
      )
      .run(inputId, chatId, operationId, chatId, inputId);
    return result.changes === 1;
  }

  markRecoveryAttempted(inputId: string, attempted: boolean): void {
    this.#db
      .prepare('UPDATE chat_inputs SET recovery_attempted = ? WHERE input_id = ?')
      .run(attempted ? 1 : 0, inputId);
  }

  allowNextRecoveryObservation(chatId: string, inputId: string, executionId: string): boolean {
    const result = this.#db
      .prepare(
        `UPDATE chat_inputs SET recovery_attempted = 0
         WHERE chat_id = ? AND input_id = ? AND status = 'unknown' AND execution_id = ?
           AND EXISTS (
             SELECT 1 FROM chat_chats
             WHERE chat_id = ? AND current_input_id = ? AND current_execution_id = ?
           )`
      )
      .run(chatId, inputId, executionId, chatId, inputId, executionId);
    return result.changes === 1;
  }

  setResumeCurrentExecution(chatId: string, resume: boolean): void {
    this.#db
      .prepare('UPDATE chat_chats SET resume_current_execution = ? WHERE chat_id = ?')
      .run(resume ? 1 : 0, chatId);
  }

  setControlTargetExecution(operationId: string, executionId: string): void {
    this.#db
      .prepare(
        'UPDATE chat_controls SET target_execution_id = ?, updated_at = ? WHERE operation_id = ?'
      )
      .run(executionId, this.#now(), operationId);
  }

  markControlInterruptResult(
    operationId: string,
    result: { readonly status: string; readonly reasonCode?: string }
  ): void {
    this.#db.transaction(() => {
      const control = this.getControl(operationId);
      if (control === undefined || control.status !== 'accepted') return;
      if (result.status === 'failed' || result.status === 'unknown') {
        const base = {
          operationId,
          chatId: control.chatId,
          status: result.status,
          ...(result.reasonCode === undefined ? {} : { reasonCode: result.reasonCode })
        };
        const receipt = this.#mergeStopReceipt(base, control.receiptJson);
        this.#db
          .prepare(
            `UPDATE chat_controls
             SET status = ?, receipt_json = ?, interrupt_sent = 1, updated_at = ?
             WHERE operation_id = ? AND status = 'accepted'`
          )
          .run(result.status, JSON.stringify(receipt), this.#now(), operationId);
      } else if (result.reasonCode !== undefined) {
        const receipt = this.#mergeStopReceipt(
          {
            operationId,
            chatId: control.chatId,
            status: 'accepted',
            reasonCode: result.reasonCode
          },
          control.receiptJson
        );
        this.#db
          .prepare(
            `UPDATE chat_controls
             SET status = 'accepted', receipt_json = ?, interrupt_sent = 1, updated_at = ?
             WHERE operation_id = ? AND status = 'accepted'`
          )
          .run(JSON.stringify(receipt), this.#now(), operationId);
      } else {
        this.#db
          .prepare(
            `UPDATE chat_controls SET interrupt_sent = 1, updated_at = ?
             WHERE operation_id = ? AND status = 'accepted'`
          )
          .run(this.#now(), operationId);
      }
    })();
  }

  acceptedStopControls(chatId: string): ChatControlRow[] {
    return this.#db
      .prepare(
        `SELECT * FROM chat_controls
         WHERE chat_id = ? AND kind = 'stop' AND status = 'accepted'`
      )
      .all(chatId)
      .map(controlRow);
  }

  resetBusyAttempts(chatId: string): void {
    this.#db
      .prepare('UPDATE chat_chats SET busy_attempts = 0 WHERE chat_id = ?')
      .run(chatId);
  }

  updateControlUnlessTerminal(
    operationId: string,
    status: string,
    receipt?: Readonly<Record<string, unknown>>
  ): void {
    this.#db.transaction(() => {
      const now = this.#now();
      const existing = this.getControl(operationId);
      const merged =
        receipt === undefined ? undefined : this.#mergeStopReceipt(receipt, existing?.receiptJson);
      this.#db
        .prepare(
          `UPDATE chat_controls SET status = ?, receipt_json = ?, updated_at = ?
           WHERE operation_id = ? AND status NOT IN ('stopped','failed')`
        )
        .run(
          status,
          merged === undefined ? null : JSON.stringify(merged),
          now,
          operationId
        );
      const current = this.getControl(operationId);
      if (
        existing !== undefined &&
        current !== undefined &&
        (current.status === 'stopped' || current.status === 'failed') &&
        parsePriorityControlReceipt(current.receiptJson) === undefined
      ) {
        this.#clearStopOperationIfCurrent(existing.chatId, operationId, now);
      }
    })();
  }

  updateControl(
    operationId: string,
    status: string,
    receipt?: Readonly<Record<string, unknown>>
  ): void {
    const existing = this.getControl(operationId)?.receiptJson;
    const merged =
      receipt === undefined ? undefined : this.#mergeStopReceipt(receipt, existing);
    this.#db
      .prepare(
        `UPDATE chat_controls SET status = ?, receipt_json = ?, updated_at = ?
         WHERE operation_id = ?`
      )
      .run(
        status,
        merged === undefined ? null : JSON.stringify(merged),
        this.#now(),
        operationId
      );
  }

  tryBeginCompact(input: {
    readonly chatId: string;
    readonly operationId: string;
    readonly requestHash: string;
  }):
    | { readonly status: 'acquired'; readonly chat: ChatRow }
    | { readonly status: 'existing'; readonly control: ChatControlRow }
    | { readonly status: 'missing' | 'archived' | 'busy' | 'no_session' } {
    return this.#db.transaction(() => {
      const existing = this.getControl(input.operationId);
      if (existing !== undefined) {
        return { status: 'existing', control: existing } as const;
      }
      const chat = this.getChat(input.chatId);
      if (chat === undefined) return { status: 'missing' } as const;
      if (chat.status === 'archived') return { status: 'archived' } as const;
      if (
        chat.currentInputId !== undefined ||
        chat.currentExecutionId !== undefined ||
        chat.currentExecutionState !== undefined
      ) {
        return { status: 'busy' } as const;
      }
      const openInput = this.#db
        .prepare(
          `SELECT 1 AS present FROM chat_inputs
           WHERE chat_id = ?
             AND status IN ('preparing','accepted','waiting','running','unknown')
           LIMIT 1`
        )
        .get(input.chatId);
      if (openInput !== undefined) return { status: 'busy' } as const;
      const openDirectory = this.#db
        .prepare(
          `SELECT 1 AS present FROM chat_directory_commands
           WHERE chat_id = ? AND status NOT IN ('succeeded','rejected') LIMIT 1`
        )
        .get(input.chatId);
      if (openDirectory !== undefined) return { status: 'busy' } as const;
      const openControl = this.#db
        .prepare(
          `SELECT 1 AS present FROM chat_controls
           WHERE chat_id = ? AND (
             (kind = 'compact' AND status = 'preparing')
             OR (kind IN ('stop','context_restart','role_switch') AND status IN ('accepted','unknown'))
             OR (kind = 'approval' AND status = 'unknown')
           )
           LIMIT 1`
        )
        .get(input.chatId);
      if (openControl !== undefined) return { status: 'busy' } as const;
      if (chat.nativeSessionRef === undefined) return { status: 'no_session' } as const;
      this.insertControl({
        operationId: input.operationId,
        chatId: input.chatId,
        kind: 'compact',
        requestHash: input.requestHash,
        status: 'preparing',
        receipt: {
          operationId: input.operationId,
          chatId: input.chatId,
          status: 'preparing',
          nativeSessionRef: chat.nativeSessionRef
        }
      });
      return { status: 'acquired', chat } as const;
    })();
  }

  completeCompact(input: {
    readonly operationId: string;
    readonly chatId: string;
    readonly expectedNativeSessionRef: { readonly runtimeId: string; readonly sessionId: string };
    readonly receipt: ChatCompactReceipt;
    readonly contextUsage?: RuntimeCompactionReceipt['contextUsage'];
  }):
    | { readonly status: 'completed'; readonly record?: ChatRecord }
    | { readonly status: 'stale' } {
    return this.#db.transaction(() => {
      const control = this.getControl(input.operationId);
      const chat = this.getChat(input.chatId);
      if (
        control === undefined ||
        control.kind !== 'compact' ||
        control.status !== 'preparing' ||
        chat === undefined ||
        chat.status !== 'active' ||
        chat.nativeSessionRef === undefined ||
        chat.nativeSessionRef.runtimeId !== input.expectedNativeSessionRef.runtimeId ||
        chat.nativeSessionRef.sessionId !== input.expectedNativeSessionRef.sessionId
      ) {
        const fallbackReceipt: ChatCompactReceipt = {
          operationId: input.operationId,
          chatId: input.chatId,
          status: 'unconfirmed',
          reasonCode: 'context_evidence_stale',
          nativeSessionRef: input.expectedNativeSessionRef
        };
        this.#db
          .prepare(
            `UPDATE chat_controls SET status = 'unknown', receipt_json = ?, updated_at = ?
             WHERE operation_id = ? AND kind = 'compact' AND status = 'preparing'`
          )
          .run(JSON.stringify(fallbackReceipt), this.#now(), input.operationId);
        return { status: 'stale' } as const;
      }
      this.#db
        .prepare(
          `UPDATE chat_controls SET status = 'completed', receipt_json = ?, updated_at = ?
           WHERE operation_id = ? AND kind = 'compact' AND status = 'preparing'`
        )
        .run(JSON.stringify(input.receipt), this.#now(), input.operationId);
      const appended = this.#appendRecordRow({
        chatId: input.chatId,
        kind: 'chat.compacted',
        data: {
          operationId: input.operationId,
          nativeSessionRef: input.receipt.nativeSessionRef,
          ...(input.contextUsage === undefined ? {} : { contextUsage: input.contextUsage })
        }
      });
      return {
        status: 'completed',
        ...(appended === undefined ? {} : { record: appended })
      } as const;
    })();
  }

  markCompactUnknown(input: {
    readonly operationId: string;
    readonly receipt: ChatCompactReceipt;
  }): void {
    this.#db
      .prepare(
        `UPDATE chat_controls SET status = 'unknown', receipt_json = ?, updated_at = ?
         WHERE operation_id = ? AND kind = 'compact' AND status = 'preparing'`
      )
      .run(JSON.stringify(input.receipt), this.#now(), input.operationId);
  }

  markCompactRejected(input: {
    readonly operationId: string;
    readonly code: ChatModuleErrorCode;
    readonly reasonCode: string;
    readonly message: string;
  }): void {
    this.#db
      .prepare(
        `UPDATE chat_controls SET status = 'rejected', receipt_json = ?, updated_at = ?
         WHERE operation_id = ? AND kind = 'compact' AND status = 'preparing'`
      )
      .run(
        JSON.stringify({
          status: 'rejected',
          code: input.code,
          reasonCode: input.reasonCode,
          message: input.message
        }),
        this.#now(),
        input.operationId
      );
  }

  abortCompact(operationId: string): void {
    this.#db
      .prepare(
        `DELETE FROM chat_controls
         WHERE operation_id = ? AND kind = 'compact' AND status = 'preparing'`
      )
      .run(operationId);
  }
}
