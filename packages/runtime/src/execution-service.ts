import { randomUUID } from 'node:crypto';

import {
  WORKBENCH_CONTRACT_VERSION,
  type ApprovalReply,
  type ExecutionEvent,
  type ExecutionEventKind,
  type ExecutionEventPage,
  type ExecutionSnapshot,
  type ExecutionStartReceipt,
  type ExecutionState,
  type ModelSelection,
  type NativeSessionRef,
  type RuntimeAuthorizer,
  type RuntimeExecutionRequest,
  type RuntimeNativeSession,
  type RuntimeNativeSessionService,
  type RuntimePreparation,
  type StopReceipt,
  type Uuid
} from './contracts.js';
import { RuntimeModuleError } from './errors.js';
import { descendingId } from './adapters/opencode/identifier.js';
import { OpenCodeApiError } from './adapters/opencode/client.js';
import type {
  NativeModelRef,
  NativeSessionInfo,
  NativeSessionMessage
} from './adapters/opencode/protocol.js';
import {
  accessibleWorkspace,
  hash as stableHash,
  providerAliasFor
} from './native-service.js';
import type { NativeExecutionPort, NativeExecutionPortProvider } from './execution-port.js';
import {
  RuntimeStore,
  type RuntimeExecutionRow,
  type RuntimeOperationRow
} from './store.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TERMINAL_STATES: ReadonlySet<string> = new Set(['succeeded', 'failed', 'interrupted']);
const ACTIVE_STATES = new Set(['preparing', 'running', 'waiting']);

function assertUuid(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `'${field}' must be a UUID.`,
      'invalid_runtime_id'
    );
  }
}

function assertText(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      "'input.text' must be a non-empty string.",
      'invalid_input'
    );
  }
  if (value.length > 100_000) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      "'input.text' exceeds the supported length.",
      'invalid_input'
    );
  }
  return value;
}

function isTerminal(state: string): boolean {
  return TERMINAL_STATES.has(state);
}

function executionState(value: string): ExecutionState {
  switch (value) {
    case 'preparing':
    case 'running':
    case 'waiting':
    case 'succeeded':
    case 'failed':
    case 'interrupted':
      return value;
    default:
      return 'unknown';
  }
}

function eventKind(value: string): ExecutionEventKind {
  switch (value) {
    case 'status':
    case 'reply.delta':
    case 'reasoning.delta':
    case 'tool.start':
    case 'tool.update':
    case 'tool.result':
    case 'approval':
    case 'usage':
    case 'terminal':
      return value;
    default:
      return 'unknown';
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function sessionIsBusy(native: NativeSessionInfo): boolean {
  if (native.time.busy === undefined) return false;
  return native.time.idle === undefined || native.time.busy > native.time.idle;
}

function nativeModelMatches(
  model: NativeModelRef | undefined,
  alias: string,
  selection: ModelSelection
): boolean {
  return (
    model !== undefined &&
    model.providerID === alias &&
    model.id === selection.modelId &&
    model.variant === selection.variant
  );
}

export interface RuntimeExecutionServiceOptions {
  readonly store: RuntimeStore;
  readonly nativeSessions: RuntimeNativeSessionService;
  readonly ports: NativeExecutionPortProvider;
  readonly authorizer: RuntimeAuthorizer;
  readonly now?: () => string;
  readonly idFactory?: () => string;
  /** Installation-wide concurrent execution ceiling. */
  readonly maxActiveExecutions?: number;
}

interface RunState {
  streamEnded: boolean;
}

/**
 * Persistent execution gateway. It owns admission, operation/execution rows,
 * the real native input identity, event persistence and the running turn. The
 * server only maps HTTP; no chat/web type is imported here.
 */
export class RuntimeExecutionService {
  readonly #store: RuntimeStore;
  readonly #nativeSessions: RuntimeNativeSessionService;
  readonly #ports: NativeExecutionPortProvider;
  readonly #authorizer: RuntimeAuthorizer;
  readonly #now: () => string;
  readonly #idFactory: () => string;
  readonly #maxActiveExecutions: number;
  readonly #controllers = new Map<string, AbortController>();
  readonly #prompting = new Set<string>();
  #closing = false;

  constructor(options: RuntimeExecutionServiceOptions) {
    this.#store = options.store;
    this.#nativeSessions = options.nativeSessions;
    this.#ports = options.ports;
    this.#authorizer = options.authorizer;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#idFactory = options.idFactory ?? (() => randomUUID());
    this.#maxActiveExecutions = Math.max(1, options.maxActiveExecutions ?? 4);
  }

  /**
   * Stop owning the in-memory turn loops. Persisted active executions are left
   * explicitly unknown so a later reconcile can read the native Session instead
   * of claiming a fabricated terminal state.
   */
  async dispose(): Promise<void> {
    this.#closing = true;
    for (const controller of this.#controllers.values()) controller.abort();
    this.#controllers.clear();
    for (const execution of this.#store.listActiveExecutions()) {
      this.#store.updateExecutionState(
        execution.executionId,
        'unknown',
        'runtime_closed',
        this.#now()
      );
      this.#store.setOperationStatus(execution.operationId, 'unknown', this.#now());
    }
  }

  async start(request: RuntimeExecutionRequest): Promise<ExecutionStartReceipt> {
    if (this.#closing) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The runtime is closing and does not accept new executions.',
        'runtime_closed'
      );
    }
    assertUuid(request.operationId, 'operationId');
    assertUuid(request.runtimeId, 'runtimeId');
    if (request.nativeSessionRef !== undefined) {
      assertUuid(request.nativeSessionRef.runtimeId, 'nativeSessionRef.runtimeId');
      if (request.nativeSessionRef.runtimeId !== request.runtimeId) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The native Session reference belongs to a different runtime installation.',
          'session_runtime_mismatch'
        );
      }
    }
    const workspaceDirectory = accessibleWorkspace(request.workspaceDirectory);
    const scopeId = request.settings.scopeId;
    if (scopeId === undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Execution settings must carry their resolved scope.',
        'missing_scope'
      );
    }
    assertUuid(scopeId, 'settings.scopeId');
    if (!request.settings.model) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'An explicit model is required before execution.',
        'missing_model'
      );
    }
    const text = assertText(request.input?.text);
    const nativeSessionId = request.nativeSessionRef?.sessionId;
    if (nativeSessionId !== undefined) {
      if (typeof nativeSessionId !== 'string' || nativeSessionId.trim() === '') {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          "'nativeSessionRef.sessionId' must be a non-empty string.",
          'invalid_request'
        );
      }
      const owned = this.#store.getSession(nativeSessionId);
      if (!owned || owned.runtimeId !== request.runtimeId) {
        throw new RuntimeModuleError(
          'runtime_not_found',
          'The requested native Session is not owned by this runtime.',
          'session_not_found'
        );
      }
      if (owned.scopeId !== scopeId) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The requested native Session belongs to a different scope.',
          'session_scope_mismatch'
        );
      }
    }

    this.#authorizer.authorize('execution.start', {
      actor: 'local-owner',
      scopeId,
      runtimeId: request.runtimeId,
      workspaceDirectory,
      ...(nativeSessionId === undefined
        ? {}
        : {
            nativeSessionId,
            nativeSessionRef: request.nativeSessionRef
          })
    });

    const canonicalRequest: RuntimeExecutionRequest = {
      ...request,
      workspaceDirectory,
      input: { text }
    };
    const requestHash = stableHash(canonicalRequest);
    const executionId = this.#idFactory();
    const claim = this.#store.tryClaimExecution({
      operationId: request.operationId,
      requestHash,
      executionId,
      runtimeId: request.runtimeId,
      scopeId,
      ...(nativeSessionId === undefined ? {} : { nativeSessionId }),
      requestedModel: request.settings.model,
      maxActivePerRuntime: this.#maxActiveExecutions,
      now: this.#now()
    });

    if (claim.status === 'operation_exists') {
      if (claim.operation.requestHash !== requestHash) {
        return this.#receipt(request.operationId, 'rejected', {
          reasonCode: 'operation_conflict'
        });
      }
      let existingReceipt: Partial<ExecutionStartReceipt> = {};
      try {
        existingReceipt = JSON.parse(
          claim.operation.receiptJson ?? '{}'
        ) as Partial<ExecutionStartReceipt>;
      } catch {
        return this.#storedReceipt(claim.operation);
      }
      const existingExecution = this.#store.getExecutionByOperation(request.operationId);
      if (
        existingReceipt.status === 'busy' &&
        existingExecution !== undefined &&
        this.#store.reopenExecution(existingExecution.executionId, this.#now())
      ) {
        const provisional = this.#receipt(request.operationId, 'accepted', {
          executionId: existingExecution.executionId,
          ...(existingExecution.nativeSessionId === undefined
            ? {}
            : {
                nativeSessionRef: {
                  runtimeId: existingExecution.runtimeId,
                  sessionId: existingExecution.nativeSessionId
                }
              })
        });
        this.#store.setOperationReceipt(
          request.operationId,
          'accepted',
          JSON.stringify(provisional),
          this.#now()
        );
        this.#store.setOperationStatus(request.operationId, 'preparing', this.#now());
        return this.#dispatchClaimed(existingExecution.executionId, canonicalRequest, text);
      }
      return this.#storedReceipt(claim.operation);
    }
    if (claim.status === 'session_busy') {
      return this.#receipt(request.operationId, 'busy', { reasonCode: 'session_busy' });
    }
    if (claim.status === 'runtime_busy') {
      return this.#receipt(request.operationId, 'busy', { reasonCode: 'runtime_capacity' });
    }

    return this.#dispatchClaimed(executionId, canonicalRequest, text);
  }

  async #dispatchClaimed(
    executionId: string,
    request: RuntimeExecutionRequest,
    text: string
  ): Promise<ExecutionStartReceipt> {
    try {
      await this.#dispatch(executionId, request, text);
    } catch (error) {
      const reasonCode =
        error instanceof RuntimeModuleError
          ? (error.reasonCode ?? 'execution_preparation_failed')
          : 'execution_preparation_failed';
      const execution = this.#store.getExecution(executionId);
      const busy = reasonCode === 'session_busy';
      const ref =
        (error instanceof RuntimeModuleError ? error.nativeSessionRef : undefined) ??
        (execution?.nativeSessionId === undefined
          ? undefined
          : { runtimeId: execution.runtimeId, sessionId: execution.nativeSessionId });
      const status = busy ? 'busy' : ref === undefined ? 'rejected' : 'unknown';
      if (busy) {
        this.#store.updateExecutionState(executionId, 'failed', reasonCode, this.#now());
        this.#store.setOperationStatus(request.operationId, 'busy', this.#now());
      } else if (status === 'unknown') {
        this.#store.updateExecutionState(executionId, 'unknown', reasonCode, this.#now());
        this.#store.setOperationStatus(request.operationId, 'unknown', this.#now());
      } else {
        this.#store.updateExecutionState(executionId, 'failed', reasonCode, this.#now());
        this.#store.setOperationStatus(request.operationId, 'failed', this.#now());
      }
      const receipt = this.#receipt(request.operationId, status, {
        reasonCode,
        ...(execution === undefined ? {} : { executionId }),
        ...(ref === undefined ? {} : { nativeSessionRef: ref })
      });
      this.#store.setOperationReceipt(
        request.operationId,
        status,
        JSON.stringify(receipt),
        this.#now()
      );
      return receipt;
    }
    const stored = this.#store.getOperation(request.operationId);
    if (stored === undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The accepted operation receipt was not persisted.',
        'operation_state_store_failed'
      );
    }
    return this.#storedReceipt(stored);
  }

  async getOperation(operationId: Uuid): Promise<ExecutionStartReceipt> {
    assertUuid(operationId, 'operationId');
    const operation = this.#store.getOperation(operationId);
    if (!operation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        `Operation '${operationId}' was not found.`,
        'operation_not_found'
      );
    }
    const execution = this.#store.getExecutionByOperation(operationId);
    if (!execution) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        `Operation '${operationId}' has no execution record.`,
        'operation_not_found'
      );
    }
    this.#authorizeExecution('execution.get', execution);
    return this.#storedReceipt(operation);
  }

  async observe(executionId: Uuid): Promise<ExecutionSnapshot> {
    assertUuid(executionId, 'executionId');
    const execution = this.#execution(executionId);
    this.#authorizeExecution('execution.get', execution);
    return this.#snapshot(execution);
  }

  async events(
    executionId: Uuid,
    afterSequence: number,
    limit?: number
  ): Promise<ExecutionEventPage> {
    assertUuid(executionId, 'executionId');
    if (!Number.isInteger(afterSequence) || afterSequence < 0) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'afterSequence' must be a non-negative integer.",
        'invalid_sequence'
      );
    }
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'limit' must be a positive integer.",
        'invalid_sequence'
      );
    }
    const execution = this.#execution(executionId);
    this.#authorizeExecution('execution.events', execution);
    const bounded = Math.min(Math.max(limit ?? 100, 1), 500);
    const rows = this.#store.listExecutionEvents(executionId, afterSequence, bounded + 1);
    const page = rows.slice(0, bounded);
    const last = page[page.length - 1];
    return {
      events: page.map((row) => this.#publicEvent(execution, row)),
      nextSequence: last?.sequence ?? afterSequence,
      hasMore: rows.length > bounded
    };
  }

  async interrupt(executionId: Uuid, operationId: Uuid): Promise<StopReceipt> {
    assertUuid(executionId, 'executionId');
    assertUuid(operationId, 'operationId');
    const execution = this.#execution(executionId);
    this.#authorizeExecution('execution.interrupt', execution, operationId);
    if (isTerminal(execution.state)) {
      if (execution.interruptOperationId === operationId) {
        return this.#interruptReceipt(execution, operationId);
      }
      return {
        operationId,
        status: execution.state === 'interrupted' ? 'stopped' : 'unknown',
        reasonCode: 'execution_terminal'
      };
    }
    if (execution.interruptOperationId !== undefined) {
      if (execution.interruptOperationId === operationId) {
        return this.#interruptReceipt(execution, operationId);
      }
      return { operationId, status: 'unknown', reasonCode: 'interrupt_pending' };
    }

    const now = this.#now();
    this.#store.setInterruptIntent(executionId, operationId, 'requested', now);
    this.#store.appendExecutionEvent({
      executionId,
      kind: 'status',
      data: { interrupt: 'requested' },
      occurredAt: now,
      nativeEventId: `local:interrupt:${operationId}`
    });

    if (execution.nativeInputId === undefined || execution.state === 'preparing') {
      // Nothing has been accepted by Native yet. The run loop will observe the
      // persisted intent and never dispatch the prompt.
      if (this.#prompting.has(executionId)) {
        // Keep the intent 'requested'; the turn loop observes it immediately
        // after the prompt response and issues the native interrupt.
        return { operationId, status: 'accepted', reasonCode: 'interrupt_pending_dispatch' };
      }
      this.#finish(executionId, 'interrupted', 'interrupted_before_dispatch', {
        reason: 'before_dispatch'
      });
      this.#store.setInterruptIntent(executionId, operationId, 'stopped', now);
      return { operationId, status: 'stopped' };
    }

    if (this.#prompting.has(executionId)) {
      // The prompt request is in flight. Calling interrupt now could race the
      // native accept; the run loop issues the stop immediately afterwards.
      // The intent stays 'requested' until Native acknowledges it.
      return { operationId, status: 'accepted', reasonCode: 'interrupt_pending_dispatch' };
    }

    let port: NativeExecutionPort;
    try {
      port = await this.#port(execution);
    } catch {
      this.#store.setInterruptIntent(executionId, operationId, 'unknown', now);
      return { operationId, status: 'unknown', reasonCode: 'interrupt_native_unavailable' };
    }
    try {
      const result = await port.interrupt();
      if (result.interrupted) {
        this.#store.setInterruptIntent(executionId, operationId, 'accepted', now);
        this.#store.appendExecutionEvent({
          executionId,
          kind: 'status',
          data: { interrupt: 'accepted' },
          occurredAt: now,
          nativeEventId: `local:interrupt-accepted:${operationId}`
        });
        return { operationId, status: 'accepted' };
      }
      const current = this.#store.getExecution(executionId);
      if (current !== undefined && isTerminal(current.state)) {
        this.#store.setInterruptIntent(executionId, operationId, 'stopped', now);
        return this.#interruptReceipt(current, operationId);
      }
      this.#store.setInterruptIntent(executionId, operationId, 'unknown', now);
      return { operationId, status: 'unknown', reasonCode: 'interrupt_not_acknowledged' };
    } catch {
      this.#store.setInterruptIntent(executionId, operationId, 'unknown', now);
      return { operationId, status: 'unknown', reasonCode: 'interrupt_request_unknown' };
    }
  }

  async replyApproval(executionId: Uuid, reply: ApprovalReply): Promise<void> {
    assertUuid(executionId, 'executionId');
    assertUuid(reply.operationId, 'approval.operationId');
    if (typeof reply.requestId !== 'string' || reply.requestId.trim() === '') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'approval.requestId' must be a non-empty string.",
        'invalid_request'
      );
    }
    if (reply.decision !== 'once' && reply.decision !== 'always' && reply.decision !== 'reject') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'approval.decision' is not supported.",
        'invalid_request'
      );
    }
    const execution = this.#execution(executionId);
    this.#authorizeExecution('execution.approval', execution, reply.operationId);

    const existing = this.#store.getApproval(executionId, reply.requestId);
    if (existing !== undefined && existing.operationId !== '') {
      if (
        existing.operationId !== reply.operationId ||
        existing.decision !== reply.decision ||
        (existing.message ?? '') !== (reply.message ?? '')
      ) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'This approval request already has a different reply.',
          'approval_reply_conflict'
        );
      }
      if (existing.status === 'replied' || existing.status === 'observed') return;
    }
    if (isTerminal(execution.state)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The execution is already terminal.',
        'execution_terminal'
      );
    }

    let port: NativeExecutionPort;
    try {
      port = await this.#port(execution);
    } catch {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The owned native Session is not available for this approval.',
        'approval_session_unavailable'
      );
    }
    let requestPresent: boolean;
    try {
      const permissions = await port.listPermissionRequests();
      requestPresent = permissions.some((permission) => permission.id === reply.requestId);
    } catch {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Pending approvals could not be read from the owned native Session.',
        'approval_state_unavailable'
      );
    }
    if (!requestPresent) {
      if (existing?.status === 'unknown') {
        this.#store.updateApprovalStatus(
          executionId,
          reply.requestId,
          'replied',
          'approval_no_longer_pending',
          this.#now()
        );
        return;
      }
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The approval request is not pending on the owned native Session.',
        'approval_not_found'
      );
    }

    const submitted = this.#store.insertApproval({
      executionId,
      requestId: reply.requestId,
      operationId: reply.operationId,
      decision: reply.decision,
      ...(reply.message === undefined ? {} : { message: reply.message }),
      status: 'submitting',
      now: this.#now()
    });
    if (
      submitted.operationId !== reply.operationId ||
      submitted.decision !== reply.decision
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'This approval request already has a different reply.',
        'approval_reply_conflict'
      );
    }
    try {
      if (reply.message === undefined) {
        await port.replyPermission(reply.requestId, reply.decision);
      } else {
        await port.replyPermission(reply.requestId, reply.decision, reply.message);
      }
    } catch (error) {
      const notFound = error instanceof OpenCodeApiError && error.status === 404;
      if (notFound) {
        this.#store.updateApprovalStatus(
          executionId,
          reply.requestId,
          'replied',
          'approval_no_longer_pending',
          this.#now()
        );
        return;
      }
      this.#store.updateApprovalStatus(
        executionId,
        reply.requestId,
        'unknown',
        'approval_reply_unknown',
        this.#now()
      );
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The approval reply has an unknown native outcome; retry the same operation.',
        'approval_reply_unknown'
      );
    }
    const now = this.#now();
    this.#store.updateApprovalStatus(executionId, reply.requestId, 'replied', undefined, now);
    this.#store.appendExecutionEvent({
      executionId,
      kind: 'approval',
      data: {
        requestId: reply.requestId,
        decision: reply.decision,
        status: 'replied'
      },
      occurredAt: now,
      nativeEventId: `local:approval:${reply.operationId}`
    });
  }

  async reconcile(executionId: Uuid): Promise<ExecutionSnapshot> {
    assertUuid(executionId, 'executionId');
    const execution = this.#execution(executionId);
    this.#authorizeExecution('execution.reconcile', execution);
    if (isTerminal(execution.state)) return this.#snapshot(execution);

    if (
      execution.interruptStatus === 'requested' &&
      (execution.nativeInputId === undefined || execution.state === 'preparing')
    ) {
      this.#finish(executionId, 'interrupted', 'interrupted_before_dispatch', {
        reason: 'before_dispatch'
      });
      return this.#snapshot(this.#execution(executionId));
    }
    if (execution.nativeSessionId === undefined || execution.nativeInputId === undefined) {
      return this.#snapshot(execution);
    }

    let port: NativeExecutionPort;
    try {
      port = await this.#port(execution);
    } catch {
      this.#store.updateExecutionState(
        executionId,
        'unknown',
        'reconcile_native_unavailable',
        this.#now()
      );
      return this.#snapshot(this.#execution(executionId));
    }

    let messages: readonly NativeSessionMessage[];
    let native: NativeSessionInfo;
    try {
      [messages, native] = await Promise.all([
        port.listMessages('asc'),
        port.readSession()
      ]);
    } catch {
      this.#store.updateExecutionState(
        executionId,
        'unknown',
        'reconcile_read_failed',
        this.#now()
      );
      return this.#snapshot(this.#execution(executionId));
    }

    const inputIndex = messages.findIndex((message) => message.id === execution.nativeInputId);
    if (inputIndex < 0) {
      if (sessionIsBusy(native)) {
        this.#store.updateExecutionState(
          executionId,
          'unknown',
          'native_input_unverified',
          this.#now()
        );
        return this.#snapshot(this.#execution(executionId));
      }
      this.#finish(executionId, 'failed', 'native_input_not_observed', {
        outcome: 'failed',
        reason: 'native_input_not_observed'
      });
      return this.#snapshot(this.#execution(executionId));
    }

    const assistants = messages.filter(
      (message, index) => index > inputIndex && message.type === 'assistant'
    );
    const latest = assistants[assistants.length - 1];
    if (latest !== undefined) {
      await this.#captureReportedModel(executionId, port, latest);
      const now = this.#now();
      this.#store.appendExecutionEvent({
        executionId,
        kind: 'status',
        data: {
          reconciled: true,
          assistantMessageId: latest.id,
          observedMessages: assistants.length
        },
        occurredAt: now,
        nativeEventId: `local:reconcile:${execution.nativeInputId}:${latest.id}`
      });
    }

    if (latest !== undefined && this.#completed(latest)) {
      const failed = this.#failed(latest);
      this.#finish(executionId, failed ? 'failed' : 'succeeded', 'reconciled_message_terminal', {
        outcome: failed ? 'failed' : 'succeeded',
        assistantMessageId: latest.id
      });
      return this.#snapshot(this.#execution(executionId));
    }
    if (
      latest === undefined &&
      execution.state !== 'waiting' &&
      !sessionIsBusy(native) &&
      (native.outcome === 'succeeded' ||
        native.outcome === 'failed' ||
        native.outcome === 'interrupted')
    ) {
      this.#finish(executionId, native.outcome, `reconciled_${native.outcome}`, {
        outcome: native.outcome
      });
      return this.#snapshot(this.#execution(executionId));
    }
    if (latest !== undefined && execution.state !== 'waiting') {
      this.#store.updateExecutionState(executionId, 'running', undefined, this.#now());
    }
    return this.#snapshot(this.#execution(executionId));
  }

  async moveSession(reference: NativeSessionRef, directory: string): Promise<NativeSessionRef> {
    assertUuid(reference.runtimeId, 'nativeSessionRef.runtimeId');
    if (typeof reference.sessionId !== 'string' || reference.sessionId.trim() === '') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'nativeSessionRef.sessionId' must be a non-empty string.",
        'invalid_request'
      );
    }
    const row = this.#store.getSession(reference.sessionId);
    if (!row || row.runtimeId !== reference.runtimeId) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The native Session is not owned by this runtime.',
        'session_not_found'
      );
    }
    const target = accessibleWorkspace(directory);
    const active = this.#store.getActiveExecutionBySession(reference.sessionId);
    this.#authorizer.authorize('execution.move', {
      actor: 'local-owner',
      scopeId: row.scopeId,
      runtimeId: row.runtimeId,
      nativeSessionId: row.nativeSessionId,
      nativeSessionRef: reference,
      workspaceDirectory: row.directory,
      targetDirectory: target,
      ...(active === undefined ? {} : { executionId: active.executionId })
    });
    if (active !== undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session has an active execution and cannot move until it stops.',
        'session_busy'
      );
    }
    const moved = await this.#nativeSessions.moveSession(reference.sessionId, target);
    return { runtimeId: moved.runtimeId, sessionId: moved.nativeSessionId };
  }

  #rejectDispatch(
    operationId: string,
    executionId: string,
    reasonCode: string,
    nativeSessionId?: string
  ): void {
    const receipt = this.#receipt(operationId, 'rejected', {
      executionId,
      reasonCode,
      ...(nativeSessionId === undefined
        ? {}
        : { nativeSessionRef: { runtimeId: this.#execution(executionId).runtimeId, sessionId: nativeSessionId } })
    });
    this.#store.setOperationReceipt(
      operationId,
      'rejected',
      JSON.stringify(receipt),
      this.#now()
    );
    this.#store.setOperationStatus(operationId, 'rejected', this.#now());
  }

  async #dispatch(
    executionId: string,
    request: RuntimeExecutionRequest,
    text: string
  ): Promise<void> {
    const scopeId = request.settings.scopeId!;
    const workspaceDirectory = request.workspaceDirectory;
    const preparation = await this.#nativeSessions.prepare({
      runtimeId: request.runtimeId,
      scopeId,
      workspaceDirectory,
      settings: request.settings
    });
    let execution = this.#execution(executionId);
    if (this.#closing) {
      this.#rejectDispatch(request.operationId, executionId, 'runtime_closed');
      return;
    }
    if (isTerminal(execution.state) || execution.interruptStatus === 'requested') {
      this.#finishIfActive(executionId, 'interrupted', 'interrupted_before_dispatch');
      this.#rejectDispatch(request.operationId, executionId, 'interrupted_before_dispatch');
      return;
    }

    const existingSessionId = request.nativeSessionRef?.sessionId;
    let session: RuntimeNativeSession;
    if (existingSessionId !== undefined) {
      session = await this.#rebindOwnedSession(preparation, request, workspaceDirectory);
    } else {
      session = await this.#nativeSessions.createSession({
        preparationId: preparation.preparationId,
        title: `workbench-${scopeId.slice(0, 8)}`
      });
    }

    execution = this.#execution(executionId);
    if (this.#closing) {
      this.#rejectDispatch(
        request.operationId,
        executionId,
        'runtime_closed',
        session.nativeSessionId
      );
      return;
    }
    if (isTerminal(execution.state) || execution.interruptStatus === 'requested') {
      this.#finishIfActive(executionId, 'interrupted', 'interrupted_before_dispatch');
      this.#rejectDispatch(
        request.operationId,
        executionId,
        'interrupted_before_dispatch',
        session.nativeSessionId
      );
      return;
    }
    const bound = this.#store.bindExecutionSession(
      executionId,
      session.nativeSessionId,
      preparation.preparationId,
      this.#now()
    );
    if (!bound) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Another execution acquired the native Session first.',
        'session_busy'
      );
    }

    const port = await this.#ports.openExecutionPort(
      session.nativeSessionId,
      preparation.preparationId
    );
    const messages = await port.listMessages('desc');
    const baselineMessageId = messages[0]?.id;
    const now = this.#now();
    this.#store.setExecutionBaseline(executionId, baselineMessageId, undefined, now);
    const nativeInputId = descendingId();
    this.#store.updateExecutionInput(executionId, nativeInputId, baselineMessageId, now);
    const receipt = this.#receipt(request.operationId, 'accepted', {
      executionId,
      nativeSessionRef: { runtimeId: request.runtimeId, sessionId: session.nativeSessionId }
    });
    this.#store.setOperationReceipt(
      request.operationId,
      'accepted',
      JSON.stringify(receipt),
      this.#now()
    );
    const final = this.#execution(executionId);
    if (isTerminal(final.state) || final.interruptStatus === 'requested' || this.#closing) {
      this.#finishIfActive(executionId, 'interrupted', 'interrupted_before_dispatch');
      this.#rejectDispatch(
        request.operationId,
        executionId,
        this.#closing ? 'runtime_closed' : 'interrupted_before_dispatch',
        session.nativeSessionId
      );
      return;
    }

    void this.#run(executionId, port, text, nativeInputId, Date.parse(now));
  }

  async #rebindOwnedSession(
    preparation: RuntimePreparation,
    request: RuntimeExecutionRequest,
    workspaceDirectory: string
  ): Promise<RuntimeNativeSession> {
    const sessionId = request.nativeSessionRef!.sessionId;
    const owned = this.#store.getSession(sessionId);
    if (!owned) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The native Session is not owned by this runtime.',
        'session_not_found'
      );
    }
    if (owned.directory !== workspaceDirectory) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The owned native Session is bound to a different workspace directory.',
        'session_directory_mismatch'
      );
    }
    const port = await this.#ports.openExecutionPort(sessionId, preparation.preparationId);
    let native: NativeSessionInfo;
    try {
      native = await port.readSession();
    } catch (error) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The owned native Session identity could not be read.',
        error instanceof OpenCodeApiError && error.status === 404
          ? 'session_reconcile_not_found'
          : 'session_reconcile_failed'
      );
    }
    const metadata = native.metadata ?? {};
    if (
      metadata.owner !== 'workbench' ||
      metadata.scopeId !== owned.scopeId ||
      native.location.directory !== workspaceDirectory
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session did not match its recorded owner, scope and directory.',
        'session_identity_mismatch'
      );
    }
    if (sessionIsBusy(native)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session is still busy with another turn.',
        'session_busy'
      );
    }
    const needsRebind =
      owned.snapshotHash !== preparation.snapshotHash ||
      owned.model.providerId !== preparation.model.providerId ||
      owned.model.modelId !== preparation.model.modelId ||
      owned.model.variant !== preparation.model.variant ||
      owned.agentId !== preparation.agentId;
    if (needsRebind) {
      try {
        await port.rebind({
          model: preparation.model,
          agentId: preparation.agentId,
          preparationId: preparation.preparationId,
          snapshotHash: preparation.snapshotHash,
          directory: workspaceDirectory
        });
      } catch {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The owned Session route update has an unknown native outcome.',
          'session_rebind_unknown'
        );
      }
      let readback: NativeSessionInfo;
      try {
        readback = await port.readSession();
      } catch {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The native Session route update could not be confirmed.',
          'session_rebind_unconfirmed'
        );
      }
      const alias = providerAliasFor(preparation.snapshotHash);
      const readbackMetadata = readback.metadata ?? {};
      if (
        readback.agent !== preparation.agentId ||
        !nativeModelMatches(readback.model, alias, preparation.model) ||
        readbackMetadata.snapshotHash !== preparation.snapshotHash ||
        readbackMetadata.preparationId !== preparation.preparationId ||
        readback.location.directory !== workspaceDirectory
      ) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The native Session did not read back the updated route and metadata.',
          'session_rebind_mismatch'
        );
      }
      const updated = this.#store.updateSessionBinding(sessionId, {
        preparationId: preparation.preparationId,
        snapshotHash: preparation.snapshotHash,
        directory: workspaceDirectory,
        model: preparation.model,
        agentId: preparation.agentId,
        now: this.#now()
      });
      if (!updated) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The owned Session binding could not be updated after the native rebind.',
          'session_binding_update_failed'
        );
      }
    }
    return {
      nativeSessionId: owned.nativeSessionId,
      runtimeId: owned.runtimeId,
      scopeId: owned.scopeId,
      snapshotHash: preparation.snapshotHash,
      directory: workspaceDirectory,
      model: preparation.model,
      agentId: preparation.agentId,
      title: owned.title,
      createdAt: owned.createdAt,
      status: 'ready'
    };
  }

  async #run(
    executionId: string,
    port: NativeExecutionPort,
    text: string,
    nativeInputId: string,
    baselineMs: number
  ): Promise<void> {
    const controller = new AbortController();
    this.#controllers.set(executionId, controller);
    const run: RunState = { streamEnded: false };
    try {
      let execution = this.#execution(executionId);
      if (
        this.#closing ||
        isTerminal(execution.state) ||
        execution.interruptStatus === 'requested'
      ) {
        this.#finishIfActive(executionId, 'interrupted', 'interrupted_before_dispatch');
        return;
      }
      let openResolve: () => void = () => undefined;
      const opened = new Promise<void>((resolve) => {
        openResolve = resolve;
      });
      const iterator = port.subscribe({
        signal: controller.signal,
        onOpen: openResolve
      });
      const pump = this.#pump(executionId, port, iterator, baselineMs, run, controller);
      await Promise.race([opened, pump]);
      if (run.streamEnded) {
        if (!isTerminal(this.#execution(executionId).state)) {
          this.#store.updateExecutionState(
            executionId,
            'unknown',
            'event_stream_unavailable',
            this.#now()
          );
        }
        controller.abort();
        await pump.catch(() => undefined);
        return;
      }
      if (controller.signal.aborted || isTerminal(this.#execution(executionId).state)) {
        controller.abort();
        await pump.catch(() => undefined);
        return;
      }

      execution = this.#execution(executionId);
      if (
        this.#closing ||
        execution.interruptStatus === 'requested' ||
        isTerminal(execution.state)
      ) {
        this.#finishIfActive(executionId, 'interrupted', 'interrupted_before_dispatch');
        controller.abort();
        await pump.catch(() => undefined);
        return;
      }

      this.#prompting.add(executionId);
      try {
        const result = await port.prompt({ messageId: nativeInputId, text });
        if (result.id !== nativeInputId) {
          this.#store.updateExecutionInput(executionId, result.id, execution.baselineMessageId, this.#now());
        }
      } catch (error) {
        const current = this.#execution(executionId);
        if (current.interruptStatus === 'requested') {
          this.#finishIfActive(executionId, 'interrupted', 'interrupted_before_dispatch');
        } else if (error instanceof OpenCodeApiError && error.status >= 400 && error.status < 500) {
          this.#finishIfActive(executionId, 'failed', `prompt_rejected_${error.status}`, {
            outcome: 'failed',
            reason: `prompt_rejected_${error.status}`
          });
        } else {
          this.#store.updateExecutionState(
            executionId,
            'unknown',
            'prompt_dispatch_unknown',
            this.#now()
          );
        }
        controller.abort();
        await pump.catch(() => undefined);
        return;
      } finally {
        this.#prompting.delete(executionId);
      }

      const now = this.#now();
      if (this.#isActive(executionId)) {
        if (this.#execution(executionId).state !== 'waiting') {
          this.#store.updateExecutionState(executionId, 'running', undefined, now);
        }
        this.#store.appendExecutionEvent({
          executionId,
          kind: 'status',
          data: { prompt: 'dispatched', inputMessageId: nativeInputId },
          occurredAt: now,
          nativeEventId: `local:prompt:${nativeInputId}`
        });
      }

      const current = this.#execution(executionId);
      if (current.interruptStatus === 'requested' && this.#isActive(executionId)) {
        await this.#issueInterrupt(executionId, port);
      }
      await pump.catch(() => undefined);
    } catch {
      if (!isTerminal(this.#execution(executionId).state)) {
        this.#store.updateExecutionState(
          executionId,
          'unknown',
          'event_stream_failed',
          this.#now()
        );
      }
    } finally {
      controller.abort();
      this.#controllers.delete(executionId);
    }
  }

  async #pump(
    executionId: string,
    port: NativeExecutionPort,
    iterator: AsyncGenerator<import('./adapters/opencode/protocol.js').NativeEvent>,
    baselineMs: number,
    run: RunState,
    controller: AbortController
  ): Promise<void> {
    try {
      for await (const event of iterator) {
        if (controller.signal.aborted) break;
        const terminal = await this.#handleEvent(executionId, port, event, baselineMs);
        if (terminal) break;
      }
      if (!controller.signal.aborted) {
        run.streamEnded = true;
        if (!isTerminal(this.#execution(executionId).state)) {
          this.#store.updateExecutionState(
            executionId,
            'unknown',
            'event_stream_ended',
            this.#now()
          );
        }
      }
    } catch {
      if (!controller.signal.aborted) {
        run.streamEnded = true;
        if (!isTerminal(this.#execution(executionId).state)) {
          this.#store.updateExecutionState(
            executionId,
            'unknown',
            'event_stream_failed',
            this.#now()
          );
        }
      }
    }
  }

  async #handleEvent(
    executionId: string,
    port: NativeExecutionPort,
    event: import('./adapters/opencode/protocol.js').NativeEvent,
    baselineMs: number
  ): Promise<boolean> {
    const data = event.data ?? {};
    const sessionID = data.sessionID;
    if (typeof sessionID === 'string' && sessionID !== port.nativeSessionId) return false;
    const created = typeof event.created === 'number' ? event.created : Date.now();
    if (Number.isFinite(baselineMs) && created < baselineMs) return false;
    if (isTerminal(this.#execution(executionId).state)) return true;

    const type = event.type;
    const now = new Date(created).toISOString();
    if (type === 'permission.asked') {
      const requestId = nonEmptyString(data.id);
      if (requestId !== undefined) {
        this.#store.insertApproval({
          executionId,
          requestId,
          operationId: '',
          decision: '',
          status: 'pending',
          now
        });
        if (this.#isActive(executionId)) {
          this.#store.updateExecutionState(executionId, 'waiting', undefined, now);
        }
      }
    } else if (type === 'permission.replied') {
      const requestId = nonEmptyString(data.id) ?? nonEmptyString(data.requestID);
      const decision =
        nonEmptyString(data.decision) ?? nonEmptyString(data.reply) ?? 'unknown';
      if (requestId !== undefined) {
        this.#store.markApprovalObserved(executionId, requestId, decision, now);
        if (this.#isActive(executionId)) {
          this.#store.updateExecutionState(executionId, 'running', undefined, now);
        }
      }
    }

    const mapped = this.#mapEvent(type, data);
    const appended = this.#store.appendExecutionEvent({
      executionId,
      kind: mapped.kind,
      data: mapped.data,
      occurredAt: now,
      ...(event.id === undefined ? {} : { nativeEventId: event.id }),
      ...(event.durable?.aggregateID === undefined
        ? {}
        : { durableAggregateId: event.durable.aggregateID }),
      ...(event.durable?.seq === undefined ? {} : { durableSeq: event.durable.seq })
    });
    if (appended === undefined) return false;

    if (type === 'session.text.started' || type === 'session.text.ended') {
      const assistantMessageId = nonEmptyString(data.assistantMessageID);
      if (assistantMessageId !== undefined) {
        await this.#captureReportedModel(executionId, port, assistantMessageId);
      }
    }
    if (type === 'session.execution.succeeded') {
      this.#finish(executionId, 'succeeded', 'native_succeeded', {
        outcome: 'succeeded'
      });
      return true;
    }
    if (type === 'session.execution.failed') {
      this.#finish(executionId, 'failed', 'native_failed', {
        outcome: 'failed',
        ...(data.error === undefined ? {} : { error: data.error })
      });
      return true;
    }
    if (type === 'session.execution.interrupted') {
      this.#finish(executionId, 'interrupted', 'native_interrupted', {
        outcome: 'interrupted',
        ...(typeof data.reason === 'string' ? { reason: data.reason } : {})
      });
      return true;
    }
    return false;
  }

  #mapEvent(
    type: string,
    data: Readonly<Record<string, unknown>>
  ): { readonly kind: string; readonly data: Readonly<Record<string, unknown>> } {
    const assistantMessageId = nonEmptyString(data.assistantMessageID);
    const permissionRequestId = nonEmptyString(data.id) ?? nonEmptyString(data.requestID);
    switch (type) {
      case 'session.execution.started':
        return { kind: 'status', data: { phase: 'running' } };
      case 'session.reasoning.started':
        return {
          kind: 'status',
          data: {
            phase: 'reasoning',
            ...(assistantMessageId === undefined ? {} : { assistantMessageId })
          }
        };
      case 'session.reasoning.delta':
        return {
          kind: 'reasoning.delta',
          data: {
            ...(assistantMessageId === undefined ? {} : { assistantMessageId }),
            ...(typeof data.ordinal === 'number' ? { ordinal: data.ordinal } : {}),
            ...(typeof data.delta === 'string' ? { delta: data.delta } : {})
          }
        };
      case 'session.reasoning.ended':
        return {
          kind: 'status',
          data: {
            phase: 'reasoning.ended',
            ...(assistantMessageId === undefined ? {} : { assistantMessageId })
          }
        };
      case 'session.text.started':
        return {
          kind: 'status',
          data: {
            phase: 'text',
            ...(assistantMessageId === undefined ? {} : { assistantMessageId }),
            ...(typeof data.ordinal === 'number' ? { ordinal: data.ordinal } : {})
          }
        };
      case 'session.text.delta':
        return {
          kind: 'reply.delta',
          data: {
            ...(assistantMessageId === undefined ? {} : { assistantMessageId }),
            ...(typeof data.ordinal === 'number' ? { ordinal: data.ordinal } : {}),
            ...(typeof data.delta === 'string' ? { delta: data.delta } : {})
          }
        };
      case 'session.text.ended':
        return {
          kind: 'status',
          data: {
            phase: 'text.ended',
            ...(assistantMessageId === undefined ? {} : { assistantMessageId }),
            ...(typeof data.ordinal === 'number' ? { ordinal: data.ordinal } : {})
          }
        };
      case 'session.tool.called':
        return {
          kind: 'tool.start',
          data: {
            ...(assistantMessageId === undefined ? {} : { assistantMessageId }),
            ...(nonEmptyString(data.id) === undefined ? {} : { toolCallId: nonEmptyString(data.id) }),
            ...(record(data.input) === undefined ? {} : { input: record(data.input) }),
            ...(typeof data.executed === 'boolean' ? { executed: data.executed } : {})
          }
        };
      case 'session.tool.progress':
        return {
          kind: 'tool.update',
          data: {
            ...(assistantMessageId === undefined ? {} : { assistantMessageId }),
            ...(nonEmptyString(data.id) === undefined ? {} : { toolCallId: nonEmptyString(data.id) }),
            ...(record(data.metadata) === undefined ? {} : { metadata: record(data.metadata) })
          }
        };
      case 'session.tool.success':
      case 'session.tool.failed':
        return {
          kind: 'tool.result',
          data: {
            ...(assistantMessageId === undefined ? {} : { assistantMessageId }),
            ...(nonEmptyString(data.id) === undefined ? {} : { toolCallId: nonEmptyString(data.id) }),
            ok: type === 'session.tool.success',
            ...(data.content === undefined ? {} : { content: data.content }),
            ...(data.error === undefined ? {} : { error: data.error })
          }
        };
      case 'permission.asked':
        return {
          kind: 'approval',
          data: {
            ...(permissionRequestId === undefined ? {} : { requestId: permissionRequestId }),
            ...(typeof data.action === 'string' ? { action: data.action } : {}),
            ...(Array.isArray(data.resources) ? { resources: data.resources } : {}),
            ...(typeof data.message === 'string' ? { message: data.message } : {}),
            status: 'pending'
          }
        };
      case 'permission.replied':
        return {
          kind: 'approval',
          data: {
            ...(permissionRequestId === undefined ? {} : { requestId: permissionRequestId }),
            ...(typeof data.decision === 'string'
              ? { decision: data.decision }
              : typeof data.reply === 'string'
                ? { decision: data.reply }
                : {}),
            status: 'replied'
          }
        };
      case 'session.idle':
        return { kind: 'status', data: { phase: 'idle' } };
      case 'session.permissions':
        return { kind: 'status', data: { phase: 'permissions' } };
      default:
        return { kind: 'unknown', data: { type } };
    }
  }

  async #captureReportedModel(
    executionId: string,
    port: NativeExecutionPort,
    messageOrId: NativeSessionMessage | string
  ): Promise<void> {
    const execution = this.#store.getExecution(executionId);
    if (!execution || execution.reportedModel !== undefined) return;
    let message: NativeSessionMessage;
    if (typeof messageOrId === 'string') {
      try {
        message = await port.getMessage(messageOrId);
      } catch {
        return;
      }
    } else {
      message = messageOrId;
    }
    const model = message.model;
    const preparation =
      execution.preparationId === undefined
        ? undefined
        : this.#store.getPreparation(execution.preparationId);
    if (!model || !preparation) return;
    const alias = providerAliasFor(preparation.snapshotHash);
    if (model.providerID !== alias || model.id !== execution.requestedModel.modelId) return;
    this.#store.updateExecutionReportedModel(
      executionId,
      {
        providerId: execution.requestedModel.providerId,
        modelId: model.id,
        ...(model.variant === undefined ? {} : { variant: model.variant })
      },
      this.#now()
    );
  }

  async #issueInterrupt(executionId: string, port: NativeExecutionPort): Promise<void> {
    const execution = this.#execution(executionId);
    if (isTerminal(execution.state) || execution.interruptOperationId === undefined) return;
    const now = this.#now();
    try {
      const result = await port.interrupt();
      if (result.interrupted) {
        this.#store.setInterruptIntent(
          executionId,
          execution.interruptOperationId,
          'accepted',
          now
        );
      } else {
        this.#store.setInterruptIntent(
          executionId,
          execution.interruptOperationId,
          'unknown',
          now
        );
      }
    } catch {
      this.#store.setInterruptIntent(
        executionId,
        execution.interruptOperationId,
        'unknown',
        now
      );
    }
  }

  #completed(message: NativeSessionMessage): boolean {
    const time = record(message.time);
    return typeof time?.completed === 'number';
  }

  #failed(message: NativeSessionMessage): boolean {
    return message.finish === 'error' || message.error != null;
  }

  #finishIfActive(
    executionId: string,
    state: 'succeeded' | 'failed' | 'interrupted',
    reason: string,
    data: Readonly<Record<string, unknown>> = { outcome: state }
  ): void {
    if (this.#isActive(executionId)) this.#finish(executionId, state, reason, data);
  }

  #finish(
    executionId: string,
    state: 'succeeded' | 'failed' | 'interrupted',
    reasonCode: string,
    data: Readonly<Record<string, unknown>>
  ): boolean {
    const now = this.#now();
    const changed = this.#store.finishExecution(executionId, state, reasonCode, now);
    if (!changed) return false;
    this.#store.appendExecutionEvent({
      executionId,
      kind: 'terminal',
      data,
      occurredAt: now
    });
    const execution = this.#store.getExecution(executionId);
    if (execution !== undefined) {
      this.#store.setOperationStatus(execution.operationId, state, now);
    }
    this.#controllers.get(executionId)?.abort();
    return true;
  }

  #isActive(executionId: string): boolean {
    return ACTIVE_STATES.has(this.#execution(executionId).state);
  }

  #execution(executionId: string): RuntimeExecutionRow {
    const execution = this.#store.getExecution(executionId);
    if (!execution) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        `Execution '${executionId}' was not found.`,
        'execution_not_found'
      );
    }
    return execution;
  }

  async #port(execution: RuntimeExecutionRow): Promise<NativeExecutionPort> {
    if (execution.nativeSessionId === undefined || execution.preparationId === undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The execution has no owned native Session yet.',
        'session_not_bound'
      );
    }
    return this.#ports.openExecutionPort(
      execution.nativeSessionId,
      execution.preparationId
    );
  }

  #authorizeExecution(
    action: 'execution.get' | 'execution.events' | 'execution.interrupt' | 'execution.approval' | 'execution.reconcile',
    execution: RuntimeExecutionRow,
    operationId?: string
  ): void {
    this.#authorizer.authorize(action, {
      actor: 'local-owner',
      scopeId: execution.scopeId,
      runtimeId: execution.runtimeId,
      ...(execution.nativeSessionId === undefined
        ? {}
        : {
            nativeSessionId: execution.nativeSessionId,
            nativeSessionRef: {
              runtimeId: execution.runtimeId,
              sessionId: execution.nativeSessionId
            }
          }),
      ...(execution.preparationId === undefined
        ? {}
        : { preparationId: execution.preparationId }),
      operationId: operationId ?? execution.operationId,
      executionId: execution.executionId
    });
  }

  #snapshot(execution: RuntimeExecutionRow): ExecutionSnapshot {
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      executionId: execution.executionId,
      runtimeId: execution.runtimeId,
      state: executionState(execution.state),
      requestedModel: execution.requestedModel,
      ...(execution.reportedModel === undefined
        ? {}
        : { reportedModel: execution.reportedModel }),
      ...(execution.nativeSessionId === undefined
        ? {}
        : {
            nativeSessionRef: {
              runtimeId: execution.runtimeId,
              sessionId: execution.nativeSessionId
            }
          }),
      lastEventSequence: execution.lastEventSequence,
      ...(execution.reasonCode === undefined ? {} : { reasonCode: execution.reasonCode })
    };
  }

  #publicEvent(
    execution: RuntimeExecutionRow,
    row: import('./store.js').RuntimeExecutionEventRow
  ): ExecutionEvent {
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      executionId: row.executionId,
      sequence: row.sequence,
      kind: eventKind(row.kind),
      occurredAt: row.occurredAt,
      operationId: execution.operationId,
      ...(execution.nativeSessionId === undefined
        ? {}
        : {
            nativeSessionRef: {
              runtimeId: execution.runtimeId,
              sessionId: execution.nativeSessionId
            }
          }),
      data: row.data
    };
  }

  #receipt(
    operationId: string,
    status: 'accepted' | 'busy' | 'rejected' | 'unknown',
    extra: {
      readonly executionId?: string;
      readonly nativeSessionRef?: NativeSessionRef;
      readonly reasonCode?: string;
    } = {}
  ): ExecutionStartReceipt {
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      operationId,
      status,
      ...(extra.executionId === undefined ? {} : { executionId: extra.executionId }),
      ...(extra.nativeSessionRef === undefined
        ? {}
        : { nativeSessionRef: extra.nativeSessionRef }),
      ...(extra.reasonCode === undefined ? {} : { reasonCode: extra.reasonCode })
    };
  }

  #storedReceipt(operation: RuntimeOperationRow): ExecutionStartReceipt {
    if (operation.receiptJson !== undefined) {
      try {
        return JSON.parse(operation.receiptJson) as ExecutionStartReceipt;
      } catch {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The stored operation receipt is not readable.',
          'operation_state_corrupt'
        );
      }
    }
    const execution = this.#store.getExecutionByOperation(operation.operationId);
    if (execution === undefined) {
      return this.#receipt(operation.operationId, 'unknown', {
        reasonCode: 'operation_receipt_missing'
      });
    }
    if (execution.nativeInputId === undefined) {
      // The claim may exist without a receipt after a process failure. Do not
      // claim acceptance: the prompt was never persisted as dispatched.
      return this.#receipt(operation.operationId, 'unknown', {
        executionId: execution.executionId,
        reasonCode: 'operation_receipt_missing',
        ...(execution.nativeSessionId === undefined
          ? {}
          : {
              nativeSessionRef: {
                runtimeId: execution.runtimeId,
                sessionId: execution.nativeSessionId
              }
            })
      });
    }
    return this.#receipt(operation.operationId, 'accepted', {
      executionId: execution.executionId,
      nativeSessionRef: {
        runtimeId: execution.runtimeId,
        sessionId: execution.nativeSessionId!
      }
    });
  }

  #interruptReceipt(execution: RuntimeExecutionRow, operationId: string): StopReceipt {
    if (isTerminal(execution.state)) {
      return execution.state === 'interrupted'
        ? { operationId, status: 'stopped' }
        : { operationId, status: 'unknown', reasonCode: 'execution_terminal' };
    }
    switch (execution.interruptStatus) {
      case 'accepted':
        return isTerminal(execution.state)
          ? {
              operationId,
              status: execution.state === 'interrupted' ? 'stopped' : 'unknown',
              reasonCode: 'execution_terminal'
            }
          : { operationId, status: 'accepted' };
      case 'stopped':
        return { operationId, status: 'stopped' };
      case 'unknown':
        return { operationId, status: 'unknown', reasonCode: 'interrupt_outcome_unknown' };
      case 'requested':
        return { operationId, status: 'accepted', reasonCode: 'interrupt_pending' };
      default:
        return { operationId, status: 'unknown', reasonCode: 'interrupt_not_requested' };
    }
  }
}
