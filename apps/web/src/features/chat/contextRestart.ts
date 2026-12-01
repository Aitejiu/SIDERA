import type {
  ChatContextRestartReceipt,
  ChatInput,
  ChatRecord,
  ChatSummary,
  NativeSessionRef
} from './types.js';
import {
  contextBoundaryEntries,
  contextBoundaryEvidence,
  type ContextBoundaryEntry,
  type ContextBoundaryEvidenceEntry
} from './chatRecords.js';

const NON_TERMINAL: ReadonlySet<string> = new Set([
  'pending',
  'preparing',
  'accepted',
  'waiting',
  'running',
  'unknown'
]);

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function sameRef(
  left: NativeSessionRef | undefined,
  right: NativeSessionRef
): boolean {
  return (
    left !== undefined &&
    left.runtimeId === right.runtimeId &&
    left.sessionId === right.sessionId
  );
}

function latestInput(inputs: readonly ChatInput[]): ChatInput | undefined {
  return [...inputs].sort((left, right) => left.queueOrder - right.queueOrder).at(-1);
}

export interface ContextRestartPlan {
  readonly chatId: string;
  readonly roleId: string;
  readonly expectedRevision: number;
  readonly expectedNativeSessionRef: NativeSessionRef;
  readonly expectedDirectory: string;
  readonly unavailableInputId: string;
  /** The original failed input's operation, retained for authoritative binding. */
  readonly unavailableOperationId: string;
  /** Known when the rejection was persisted; C2 may fill it only on commit. */
  readonly unavailableExecutionId?: string;
}

export type ContextRestartUnavailableReason =
  | 'loading'
  | 'read_error'
  | 'archived'
  | 'not_paused'
  | 'current_work'
  | 'no_native_session'
  | 'missing_directory'
  | 'non_terminal_input'
  | 'priority_control'
  | 'not_latest_message'
  | 'not_exact_missing'
  | 'missing_operation'
  | 'missing_attribution'
  | 'attribution_mismatch'
  | 'existing_boundary';

export type ContextRestartCandidate =
  | {
      readonly status: 'available';
      readonly plan: ContextRestartPlan;
      readonly latestInputId: string;
    }
  | {
      readonly status: 'unavailable';
      readonly reason: ContextRestartUnavailableReason;
    };

/** A boundary that already proves this exact failure was restarted. */
export function boundaryForFailure(
  records: readonly ChatRecord[],
  chat: ChatSummary,
  unavailableInputId: string,
  unavailableExecutionId?: string
): ContextBoundaryEntry | undefined {
  const ref = chat.nativeSessionRef;
  if (ref === undefined || chat.directory === undefined) return undefined;
  const matches = contextBoundaryEvidence(records, chat.chatId).entries.filter(
    (entry) =>
      entry.unavailableInputId === unavailableInputId &&
      (unavailableExecutionId === undefined ||
        entry.unavailableExecutionId === unavailableExecutionId) &&
      sameRef(entry.fromNativeSessionRef, ref) &&
      entry.runtimeId === ref.runtimeId &&
      entry.directory === chat.directory &&
      entry.roleId === chat.roleId
  );
  return matches.length === 1 ? matches[0] : undefined;
}

export function findContextRestartCandidate(
  chat: ChatSummary,
  inputs: readonly ChatInput[],
  records: readonly ChatRecord[],
  options: { readonly loaded: boolean; readonly readError?: boolean } = { loaded: true }
): ContextRestartCandidate {
  if (options.readError === true) return { status: 'unavailable', reason: 'read_error' };
  if (!options.loaded) return { status: 'unavailable', reason: 'loading' };
  if (chat.status === 'archived') return { status: 'unavailable', reason: 'archived' };
  if (!chat.queuePaused) return { status: 'unavailable', reason: 'not_paused' };
  if (
    chat.currentInputId !== undefined ||
    chat.currentExecutionId !== undefined ||
    chat.currentExecutionState !== undefined
  ) {
    return { status: 'unavailable', reason: 'current_work' };
  }
  if (chat.nativeSessionRef === undefined) {
    return { status: 'unavailable', reason: 'no_native_session' };
  }
  if (chat.directory === undefined || chat.directory === '') {
    return { status: 'unavailable', reason: 'missing_directory' };
  }
  if (inputs.some((input) => NON_TERMINAL.has(input.status))) {
    return { status: 'unavailable', reason: 'non_terminal_input' };
  }
  if (inputs.some((input) => input.priority === true)) {
    return { status: 'unavailable', reason: 'priority_control' };
  }
  const latest = latestInput(inputs);
  if (latest === undefined || latest.kind !== 'message') {
    return { status: 'unavailable', reason: 'not_latest_message' };
  }
  if (
    latest.status !== 'rejected' ||
    latest.reasonCode !== 'session_resume_not_found'
  ) {
    return { status: 'unavailable', reason: 'not_exact_missing' };
  }
  if (latest.operationId === undefined || latest.operationId === '') {
    return { status: 'unavailable', reason: 'missing_operation' };
  }
  const responsible = latest.responsibleRole;
  if (
    responsible === undefined ||
    responsible.roleId === '' ||
    responsible.runtimeId === '' ||
    !positive(responsible.roleRevision)
  ) {
    return { status: 'unavailable', reason: 'missing_attribution' };
  }
  if (
    responsible.roleId !== chat.roleId ||
    responsible.runtimeId !== chat.nativeSessionRef.runtimeId
  ) {
    return { status: 'unavailable', reason: 'attribution_mismatch' };
  }
  if (
    boundaryForFailure(records, chat, latest.inputId, latest.executionId) !==
    undefined
  ) {
    return { status: 'unavailable', reason: 'existing_boundary' };
  }
  return {
    status: 'available',
    latestInputId: latest.inputId,
    plan: {
      chatId: chat.chatId,
      roleId: chat.roleId,
      expectedRevision: chat.revision,
      expectedNativeSessionRef: chat.nativeSessionRef,
      expectedDirectory: chat.directory,
      unavailableInputId: latest.inputId,
      unavailableOperationId: latest.operationId,
      ...(latest.executionId === undefined
        ? {}
        : { unavailableExecutionId: latest.executionId })
    }
  };
}

export interface ContextRestartExpectation extends ContextRestartPlan {
  readonly operationId: string;
  readonly boundarySequence?: number;
}

export function validateContextRestartReceipt(
  receipt: ChatContextRestartReceipt,
  expected: ContextRestartExpectation
): boolean {
  return (
    receipt.operationId === expected.operationId &&
    receipt.chatId === expected.chatId &&
    (receipt.status === 'accepted' || receipt.status === 'duplicate') &&
    receipt.revision === expected.expectedRevision + 1 &&
    sameRef(receipt.fromNativeSessionRef, expected.expectedNativeSessionRef) &&
    receipt.unavailableInputId === expected.unavailableInputId &&
    (expected.unavailableExecutionId === undefined ||
      receipt.unavailableExecutionId === expected.unavailableExecutionId) &&
    receipt.unavailableExecutionId !== '' &&
    positive(receipt.boundarySequence) &&
    (expected.boundarySequence === undefined ||
      receipt.boundarySequence === expected.boundarySequence) &&
    receipt.roleId === expected.roleId &&
    receipt.runtimeId === expected.expectedNativeSessionRef.runtimeId &&
    receipt.directory === expected.expectedDirectory &&
    receipt.reasonCode === 'session_resume_not_found' &&
    receipt.queuePaused === true &&
    receipt.next === 'explicit_input_and_resume'
  );
}

function boundaryMatches(
  entry: ContextBoundaryEvidenceEntry,
  expected: ContextRestartExpectation
): boolean {
  return (
    entry.operationId === expected.operationId &&
    entry.unavailableInputId === expected.unavailableInputId &&
    (expected.unavailableExecutionId === undefined ||
      entry.unavailableExecutionId === expected.unavailableExecutionId) &&
    sameRef(entry.fromNativeSessionRef, expected.expectedNativeSessionRef) &&
    entry.roleId === expected.roleId &&
    entry.runtimeId === expected.expectedNativeSessionRef.runtimeId &&
    entry.directory === expected.expectedDirectory &&
    entry.revision === expected.expectedRevision + 1 &&
    entry.reasonCode === 'session_resume_not_found' &&
    entry.queuePaused === true &&
    entry.next === 'explicit_input_and_resume'
  );
}

export function boundaryForIntent(
  records: readonly ChatRecord[],
  expected: ContextRestartExpectation
): ContextBoundaryEvidenceEntry | undefined {
  const evidence = contextBoundaryEvidence(records, expected.chatId);
  if (evidence.conflicts.includes(expected.operationId)) return undefined;
  const matches = evidence.entries.filter((entry) => boundaryMatches(entry, expected));
  if (matches.length !== 1) return undefined;
  const boundary = matches[0]!;
  if (
    expected.boundarySequence !== undefined &&
    boundary.sequence !== expected.boundarySequence
  ) {
    return undefined;
  }
  return boundary;
}

/**
 * Bind the boundary to the authoritative failed input and to any receipt or
 * previously known execution identity. Native references stay internal.
 */
export function contextBoundarySettlement(
  boundary: ContextBoundaryEvidenceEntry,
  expected: ContextRestartExpectation,
  input: ChatInput,
  receipt?: ChatContextRestartReceipt
): boolean {
  if (
    input.chatId !== expected.chatId ||
    input.inputId !== expected.unavailableInputId ||
    input.kind !== 'message' ||
    input.status !== 'rejected' ||
    input.reasonCode !== 'session_resume_not_found' ||
    input.operationId !== expected.unavailableOperationId
  ) {
    return false;
  }
  const responsible = input.responsibleRole;
  if (
    responsible === undefined ||
    responsible.roleId !== expected.roleId ||
    responsible.runtimeId !== expected.expectedNativeSessionRef.runtimeId
  ) {
    return false;
  }
  const expectedExecution =
    expected.unavailableExecutionId ?? receipt?.unavailableExecutionId;
  if (
    input.executionId === undefined ||
    boundary.unavailableExecutionId !== input.executionId
  ) {
    return false;
  }
  if (
    expectedExecution !== undefined &&
    boundary.unavailableExecutionId !== expectedExecution
  ) {
    return false;
  }
  if (receipt !== undefined) {
    if (
      receipt.unavailableExecutionId !== boundary.unavailableExecutionId ||
      receipt.boundarySequence !== boundary.sequence ||
      receipt.revision !== boundary.revision
    ) {
      return false;
    }
  }
  return true;
}

/** Equal revision must show the committed no-ref/paused state; newer may move on. */
export function canSettleContextBoundary(
  chat: ChatSummary,
  boundary: ContextBoundaryEntry
): boolean {
  if (chat.revision < boundary.revision) return false;
  if (chat.revision === boundary.revision) {
    return chat.nativeSessionRef === undefined && chat.queuePaused;
  }
  return true;
}

export function contextRestartResumeBlock(
  chat: ChatSummary,
  inputs: readonly ChatInput[],
  records: readonly ChatRecord[],
  candidate: ContextRestartCandidate,
  hasIntent: boolean
): 'pending_intent' | 'restart_required' | 'awaiting_new_message' | 'directory_first' | null {
  if (hasIntent) return 'pending_intent';
  if (candidate.status === 'available') return 'restart_required';
  if (chat.nativeSessionRef !== undefined || !chat.queuePaused) return null;
  if (contextBoundaryEntries(records, chat.chatId).length === 0) return null;
  const pending = inputs
    .filter((input) => input.status === 'pending')
    .sort((left, right) => left.queueOrder - right.queueOrder);
  if (pending.length === 0) return 'awaiting_new_message';
  return pending[0]!.kind === 'message' ? null : 'directory_first';
}

export function contextRestartReasonLabel(reason: string | undefined): string | null {
  if (!reason) return null;
  const labels: Readonly<Record<string, string>> = {
    session_resume_not_found: '原会话已不可恢复',
    context_restart_awaiting_input: '请先发送一条新消息，再继续队列',
    operation_conflict: '原操作标识已被其他请求使用',
    revision_conflict: '聊天版本已变化，请重新读取后再确认',
    context_evidence_stale: '原失败证据已变化，不能重开',
    context_still_bound: '当前上下文仍绑定，不能重开',
    native_session_missing: '没有可替换的旧上下文',
    context_busy: '当前仍有未完成工作',
    queue_not_empty: '队列中仍有未完成输入',
    control_pending: '仍有未完成的控制操作',
    context_unavailable_unproven: '无法确认原会话不可恢复',
    runtime_incompatible: '当前角色安装已变化',
    role_not_runnable: '当前角色不可运行',
    role_archived: '当前角色已归档',
    role_not_found: '当前角色不存在',
    chat_archived: '聊天已归档',
    chat_not_found: '聊天不存在',
    chat_closed: '聊天模块已关闭',
    context_restart_failed: '重开未确认'
  };
  return labels[reason] ?? null;
}
