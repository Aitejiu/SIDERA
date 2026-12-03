import { createHash, randomUUID } from 'node:crypto';

import {
  WORKBENCH_CONTRACT_VERSION,
  type ApprovalReply,
  type ExecutionEvent,
  type ExecutionEventKind,
  type ExecutionEventPage,
  type ExecutionSnapshot,
  type ExecutionRecoveryReceipt,
  type ExecutionRecoveryRequest,
  type ExecutionStartReceipt,
  type ExecutionState,
  type ExecutionTurnSnapshot,
  type ModelSelection,
  type NativeSessionMoveResult,
  type NativeSessionRef,
  type RuntimeAuthorizer,
  type RuntimeExecutionRequest,
  type RuntimeInputImage,
  type RuntimeNativeSession,
  type RuntimeNativeSessionService,
  type RuntimePreparation,
  type RuntimeSessionMoveSubmission,
  type RuntimeSessionMoveVerification,
  type RuntimeSessionMoveVerificationRequest,
  type StopReceipt,
  type Uuid
} from './contracts.js';
import { RuntimeModuleError } from './errors.js';
import { ascendingId } from './adapters/opencode/identifier.js';
import { isExactSessionNotFound, OpenCodeApiError } from './adapters/opencode/client.js';
import { OpenCodeProtocolError } from './adapters/opencode/protocol.js';
import type {
  NativeModelRef,
  NativeSessionInfo,
  NativeSessionMessage
} from './adapters/opencode/protocol.js';
import { projectStringList, projectText, projectValue } from './event-projection.js';
import { projectNativeTurnSnapshot } from './turn-snapshot.js';
import {
  accessibleWorkspace,
  hash as stableHash,
  providerAliasFor
} from './native-service.js';
import type {
  NativeExecutionPort,
  NativeExecutionPortProvider,
  NativeRecoveryPort
} from './execution-port.js';
import {
  RuntimeStore,
  type RuntimeExecutionRow,
  type RuntimeOperationRow,
  type RuntimeRecoveryRow,
  type RuntimeSessionRow
} from './store.js';

function preparationProviderId(preparation: {
  readonly authSource?: string;
  readonly snapshotHash: string;
  readonly model: ModelSelection;
}): string {
  return preparation.authSource === 'native_current'
    ? preparation.model.providerId
    : providerAliasFor(preparation.snapshotHash);
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TERMINAL_STATES: ReadonlySet<string> = new Set(['succeeded', 'failed', 'interrupted']);
const ACTIVE_STATES = new Set(['preparing', 'running', 'waiting']);

/** Only the committed exact-missing transaction may produce this result. */
class SessionResumeNotFoundSettled extends RuntimeModuleError {
  constructor(reference: NativeSessionRef) {
    super(
      'runtime_unavailable',
      'The owned native Session no longer exists.',
      'session_resume_not_found',
      reference
    );
  }
}

function assertUuid(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `'${field}' must be a UUID.`,
      'invalid_runtime_id'
    );
  }
}

function assertText(value: unknown, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && value.trim() === '')) {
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

function assertImages(value: unknown): readonly RuntimeInputImage[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 10) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      "'input.images' must contain at most 10 PNG images.",
      'invalid_input'
    );
  }
  let total = 0;
  return value.map((entry) => {
    if (
      typeof entry !== 'object' ||
      entry === null ||
      (entry as { mimeType?: unknown }).mimeType !== 'image/png' ||
      !((entry as { data?: unknown }).data instanceof Uint8Array)
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'input.images' entries must be image/png byte arrays.",
        'invalid_input'
      );
    }
    const data = Buffer.from((entry as { data: Uint8Array }).data);
    if (
      data.length === 0 ||
      data.length < 8 ||
      !data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'input.images' contains invalid PNG content.",
        'invalid_input'
      );
    }
    total += data.length;
    if (total > 8 * 1024 * 1024) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'input.images' exceeds the 8 MiB dispatch budget.",
        'invalid_input'
      );
    }
    return { mimeType: 'image/png', data };
  });
}

function effectiveModel(settings: RuntimeExecutionRequest['settings']): ModelSelection | undefined {
  const model = settings.model;
  if (!model) return undefined;
  const variant = settings.thinking?.variant ?? model.variant;
  return { ...model, ...(variant === undefined ? {} : { variant }) };
}

function isTerminal(state: string): boolean {
  return TERMINAL_STATES.has(state);
}

function turnSnapshotStatus(
  executionId: string,
  status: 'pending' | 'unavailable' | 'unsupported',
  reasonCode: import('./contracts.js').ExecutionTurnSnapshotReason
): ExecutionTurnSnapshot {
  return {
    executionId,
    source: 'native-turn-snapshot',
    status,
    reasonCode
  };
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

function messageCreated(message: NativeSessionMessage): number | undefined {
  const time = record(message.time);
  return typeof time?.created === 'number' && Number.isFinite(time.created)
    ? time.created
    : undefined;
}

function recoveryMessageText(message: NativeSessionMessage): string | undefined {
  if (typeof message.text === 'string') return message.text;
  const payload = record(message.payload);
  return typeof payload?.text === 'string' ? payload.text : undefined;
}

function sessionIsBusy(native: NativeSessionInfo): boolean {
  if (native.time.busy === undefined) return false;
  return native.time.idle === undefined || native.time.busy > native.time.idle;
}

function nativeVariantMatches(actual: string | undefined, expected: string | undefined): boolean {
  if (expected === undefined) return actual === undefined || actual === 'default';
  return actual === expected;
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
    nativeVariantMatches(model.variant, selection.variant)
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
  /** Bound on waiting for a parsed server.connected event before prompting. */
  readonly streamReadyTimeoutMs?: number;
  /** Bound on an explicit recovery turn reaching its real terminal/idle. */
  readonly recoveryTimeoutMs?: number;
}

const WINDOW_MAX_PAGES = 20;
const WINDOW_MAX_MESSAGES = 2000;

type RouteStatus = 'matched' | 'unverified' | 'mismatch';

type InputWindowResult =
  | {
      readonly complete: true;
      readonly input: NativeSessionMessage;
      readonly assistants: readonly NativeSessionMessage[];
      readonly hasNextUser: boolean;
    }
  | { readonly complete: false; readonly reasonCode: string };

type RecoveryOutcome =
  | {
      readonly kind: 'resolved';
      readonly state: 'succeeded' | 'failed' | 'interrupted';
      readonly reasonCode: string;
      readonly assistantMessageId?: string;
      readonly interruptRequested?: boolean;
      readonly interruptAcknowledged?: boolean;
      readonly nativeTerminal?: string;
      readonly wakeUsed?: boolean;
    }
  | { readonly kind: 'unknown'; readonly reasonCode: string };

interface RunState {
  streamEnded: boolean;
  readonly validatedAssistantIds: Set<string>;
  readonly toolNames: Map<string, string>;
  readonly toolStarted: Set<string>;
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
  readonly #streamReadyTimeoutMs: number;
  readonly #recoveryTimeoutMs: number;
  readonly #controllers = new Map<string, AbortController>();
  readonly #turns = new Map<string, Promise<void>>();
  readonly #activePorts = new Map<string, NativeExecutionPort>();
  readonly #recoveries = new Map<string, Promise<void>>();
  readonly #recoveryCalls = new Set<Promise<void>>();
  readonly #recoveryControllers = new Map<string, AbortController>();
  readonly #ownedExecutions = new Set<string>();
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
    this.#streamReadyTimeoutMs = Math.max(1, options.streamReadyTimeoutMs ?? 10_000);
    this.#recoveryTimeoutMs = Math.max(1, options.recoveryTimeoutMs ?? 30_000);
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
    // Wait for every accepted turn and tracked native port call to observe the
    // close/abort and finish its DB writes before the host closes the DB.
    for (const controller of this.#recoveryControllers.values()) controller.abort();
    this.#recoveryControllers.clear();
    const turns = [
      ...this.#turns.values(),
      ...this.#recoveries.values(),
      ...this.#recoveryCalls
    ];
    if (turns.length > 0) await Promise.allSettled(turns);
    // Only this facade's owned executions may be marked by this close. A
    // shared DB may contain another facade's active work; unresolved Native
    // ownership is retained instead of being released.
    for (const executionId of this.#ownedExecutions) {
      const execution = this.#store.getExecution(executionId);
      if (!execution || isTerminal(execution.state)) continue;
      this.#store.updateExecutionState(
        executionId,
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
    const images = assertImages(request.input?.images);
    const text = assertText(request.input?.text, images.length > 0);
    const requestedModel = effectiveModel(request.settings);
    if (!requestedModel) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'An explicit model is required before execution.',
        'missing_model'
      );
    }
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
      if (owned.state === 'route_mismatch') {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The native Session is blocked after a route mismatch.',
          'session_route_mismatch'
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
      input: { text, ...(images.length === 0 ? {} : { images }) }
    };
    const requestHash = stableHash({
      ...request,
      workspaceDirectory,
      input: {
        text,
        ...(images.length === 0
          ? {}
          : {
              images: images.map((image) => ({
                mimeType: image.mimeType,
                bytes: image.data.length,
                sha256: createHash('sha256').update(image.data).digest('hex')
              }))
            })
      }
    });
    const executionId = this.#idFactory();
    const claim = this.#store.tryClaimExecution({
      operationId: request.operationId,
      requestHash,
      executionId,
      runtimeId: request.runtimeId,
      scopeId,
      ...(nativeSessionId === undefined ? {} : { nativeSessionId }),
      requestedModel,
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
      if (existingReceipt.status === 'busy' && existingExecution !== undefined) {
        const provisional = this.#receipt(request.operationId, 'unknown', {
          executionId: existingExecution.executionId,
          reasonCode: 'operation_retry_pending',
          ...(existingExecution.nativeSessionId === undefined
            ? {}
            : {
                nativeSessionRef: {
                  runtimeId: existingExecution.runtimeId,
                  sessionId: existingExecution.nativeSessionId
                }
              })
        });
        const reopened = this.#store.tryReopenExecution({
          executionId: existingExecution.executionId,
          runtimeId: existingExecution.runtimeId,
          ...(existingExecution.nativeSessionId === undefined
            ? {}
            : { nativeSessionId: existingExecution.nativeSessionId }),
          maxActivePerRuntime: this.#maxActiveExecutions,
          now: this.#now(),
          operationId: request.operationId,
          requestHash,
          expectedOperationReceiptJson: claim.operation.receiptJson!,
          provisionalReceipt: provisional as unknown as Readonly<Record<string, unknown>>
        });
        if (reopened.status === 'reopened') {
          this.#ownedExecutions.add(existingExecution.executionId);
          return this.#dispatchClaimed(existingExecution.executionId, canonicalRequest, text);
        }
        if (reopened.status === 'runtime_busy') {
          return this.#receipt(request.operationId, 'busy', { reasonCode: 'runtime_capacity' });
        }
        if (reopened.status === 'session_busy') {
          return this.#receipt(request.operationId, 'busy', { reasonCode: 'session_busy' });
        }
        const current =
          reopened.operation ?? this.#store.getOperation(request.operationId);
        if (current?.receiptJson !== undefined) return this.#storedReceipt(current);
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The busy retry lost its operation receipt before admission.',
          'operation_receipt_missing'
        );
      }
      return this.#storedReceipt(claim.operation);
    }
    if (claim.status === 'session_busy') {
      return this.#receipt(request.operationId, 'busy', { reasonCode: 'session_busy' });
    }
    if (claim.status === 'runtime_busy') {
      return this.#receipt(request.operationId, 'busy', { reasonCode: 'runtime_capacity' });
    }

    this.#ownedExecutions.add(executionId);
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
      if (error instanceof SessionResumeNotFoundSettled) {
        const operation = this.#store.getOperation(request.operationId);
        if (operation === undefined || operation.receiptJson === undefined) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'The session-missing receipt was not persisted.',
            'operation_receipt_missing'
          );
        }
        this.#ownedExecutions.delete(executionId);
        return this.#storedReceipt(operation);
      }
      const rawReasonCode =
        error instanceof RuntimeModuleError
          ? (error.reasonCode ?? 'execution_preparation_failed')
          : 'execution_preparation_failed';
      // The reserved reason is proof that our exact transaction committed.
      // An upstream error carrying the same public string is only a generic
      // preparation failure.
      const reasonCode =
        rawReasonCode === 'session_resume_not_found'
          ? 'execution_preparation_failed'
          : rawReasonCode;
      const execution = this.#store.getExecution(executionId);
      const busy = reasonCode === 'session_busy';
      const capabilityRejection = reasonCode === 'image_input_unsupported';
      const ref =
        (error instanceof RuntimeModuleError ? error.nativeSessionRef : undefined) ??
        (execution?.nativeSessionId === undefined
          ? undefined
          : { runtimeId: execution.runtimeId, sessionId: execution.nativeSessionId });
      const status = busy
        ? 'busy'
        : capabilityRejection
          ? 'rejected'
          : ref === undefined
            ? 'rejected'
            : 'unknown';
      const receipt = this.#receipt(request.operationId, status, {
        reasonCode,
        ...(execution === undefined ? {} : { executionId }),
        ...(ref === undefined ? {} : { nativeSessionRef: ref })
      });
      const settled = this.#store.commitDispatchFailure({
        executionId,
        operationId: request.operationId,
        operationStatus: busy ? 'busy' : status === 'unknown' ? 'unknown' : 'failed',
        executionState: status === 'unknown' ? 'unknown' : 'failed',
        reasonCode,
        releaseClaim: status !== 'unknown',
        receipt: receipt as unknown as Readonly<Record<string, unknown>>,
        now: this.#now()
      });
      if (settled.status === 'winner') {
        this.#ownedExecutions.delete(executionId);
        return this.#storedReceipt(settled.operation);
      }
      if (settled.status === 'stale') {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The operation changed before its failure could be recorded.',
          'operation_state_conflict'
        );
      }
      if (status !== 'unknown') this.#ownedExecutions.delete(executionId);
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

  async executionTurnSnapshot(executionId: Uuid): Promise<ExecutionTurnSnapshot> {
    assertUuid(executionId, 'executionId');
    if (this.#closing) {
      return turnSnapshotStatus(executionId, 'unavailable', 'runtime_closed');
    }
    const execution = this.#execution(executionId);
    const installation = this.#store.getInstallation(execution.runtimeId);
    if (installation?.kind !== 'opencode') {
      this.#authorizer.authorize('execution.turn-snapshot', {
        actor: 'local-owner',
        scopeId: execution.scopeId,
        runtimeId: execution.runtimeId,
        ...(execution.preparationId === undefined
          ? {}
          : { preparationId: execution.preparationId }),
        ...(execution.nativeSessionId === undefined
          ? {}
          : {
              nativeSessionId: execution.nativeSessionId,
              nativeSessionRef: {
                runtimeId: execution.runtimeId,
                sessionId: execution.nativeSessionId
              }
            }),
        operationId: execution.operationId,
        executionId: execution.executionId
      });
      return turnSnapshotStatus(executionId, 'unsupported', 'native_adapter_unsupported');
    }
    const preparation =
      execution.preparationId === undefined
        ? undefined
        : this.#store.getPreparation(execution.preparationId);
    this.#authorizer.authorize('execution.turn-snapshot', {
      actor: 'local-owner',
      scopeId: execution.scopeId,
      runtimeId: execution.runtimeId,
      ...(preparation === undefined
        ? {}
        : { workspaceDirectory: preparation.workspaceDirectory }),
      ...(execution.preparationId === undefined
        ? {}
        : { preparationId: execution.preparationId }),
      ...(execution.nativeSessionId === undefined
        ? {}
        : {
            nativeSessionId: execution.nativeSessionId,
            nativeSessionRef: {
              runtimeId: execution.runtimeId,
              sessionId: execution.nativeSessionId
            }
          }),
      operationId: execution.operationId,
      executionId: execution.executionId
    });

    if (execution.state === 'running' || execution.state === 'waiting') {
      return turnSnapshotStatus(executionId, 'pending', 'turn_in_progress');
    }
    if (!TERMINAL_STATES.has(execution.state)) {
      return turnSnapshotStatus(
        executionId,
        'unavailable',
        execution.state === 'unknown'
          ? 'execution_state_unverified'
          : 'native_input_missing'
      );
    }
    if (execution.nativeSessionId === undefined || execution.nativeInputId === undefined) {
      return turnSnapshotStatus(executionId, 'unavailable', 'native_input_missing');
    }
    if (execution.preparationId === undefined) {
      return turnSnapshotStatus(executionId, 'unavailable', 'preparation_missing');
    }
    if (
      preparation === undefined ||
      preparation.runtimeId !== execution.runtimeId ||
      preparation.scopeId !== execution.scopeId
    ) {
      return turnSnapshotStatus(executionId, 'unavailable', 'preparation_missing');
    }
    const session = this.#store.getSession(execution.nativeSessionId);
    if (
      session === undefined ||
      session.runtimeId !== execution.runtimeId ||
      session.scopeId !== execution.scopeId
    ) {
      return turnSnapshotStatus(executionId, 'unavailable', 'session_missing');
    }
    if (preparation.workspaceDirectory !== session.directory) {
      return turnSnapshotStatus(executionId, 'unavailable', 'directory_changed');
    }
    if (this.#store.getPendingMove(execution.nativeSessionId)?.state === 'pending') {
      return turnSnapshotStatus(executionId, 'unavailable', 'session_busy');
    }
    if (this.#store.getSessionClaim(execution.nativeSessionId) !== undefined) {
      return turnSnapshotStatus(executionId, 'unavailable', 'session_busy');
    }

    if (this.#ports.openExistingExecutionPort === undefined) {
      return turnSnapshotStatus(executionId, 'unsupported', 'native_adapter_unsupported');
    }
    let port: NativeExecutionPort | undefined;
    try {
      port = await this.#ports.openExistingExecutionPort(
        execution.nativeSessionId,
        execution.preparationId
      );
    } catch {
      return turnSnapshotStatus(executionId, 'unavailable', 'process_not_available');
    }
    if (port === undefined) {
      return turnSnapshotStatus(executionId, 'unavailable', 'process_not_available');
    }
    if (port.originalProcessAvailable !== true) {
      return turnSnapshotStatus(executionId, 'unavailable', 'process_not_available');
    }
    if (
      port.info === undefined ||
      port.turnSnapshot === undefined ||
      port.originalProcessCurrent === undefined
    ) {
      return turnSnapshotStatus(executionId, 'unsupported', 'native_adapter_unsupported');
    }

    let version: { readonly version: string; readonly pid: number };
    try {
      version = await port.info();
    } catch {
      return turnSnapshotStatus(executionId, 'unavailable', 'process_not_available');
    }
    const liveVersion = version.version.replace(/^v/, '');
    const registeredVersion = installation.version?.replace(/^v/, '');
    if (
      !/^2\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(liveVersion) ||
      liveVersion !== registeredVersion
    ) {
      return turnSnapshotStatus(executionId, 'unsupported', 'native_version_unsupported');
    }

    let native: NativeSessionInfo;
    let inputMessage: NativeSessionMessage;
    try {
      native = await port.readSession();
      inputMessage = await port.getMessage(execution.nativeInputId);
    } catch {
      return turnSnapshotStatus(executionId, 'unavailable', 'native_identity_unverified');
    }
    if (
      native.id !== session.nativeSessionId ||
      native.location.directory !== preparation.workspaceDirectory ||
      inputMessage.id !== execution.nativeInputId ||
      inputMessage.type !== 'user'
    ) {
      return turnSnapshotStatus(executionId, 'unavailable', 'native_identity_unverified');
    }
    const inputTime = messageCreated(inputMessage);
    const idle = native.time.idle;
    const busy = native.time.busy;
    if (busy !== undefined && idle !== undefined && busy > idle) {
      return turnSnapshotStatus(executionId, 'unavailable', 'session_busy');
    }
    if (inputTime === undefined || idle === undefined || idle < inputTime) {
      return turnSnapshotStatus(executionId, 'unavailable', 'native_idle_unverified');
    }
    let beforeInfo: { readonly version: string; readonly pid: number };
    let beforeNative: NativeSessionInfo;
    try {
      beforeInfo = await port.info();
      beforeNative = await port.readSession();
    } catch {
      return turnSnapshotStatus(executionId, 'unavailable', 'native_identity_unverified');
    }
    if (
      beforeInfo.version !== version.version ||
      beforeInfo.pid !== version.pid ||
      beforeNative.id !== native.id ||
      beforeNative.location.directory !== preparation.workspaceDirectory ||
      beforeNative.time.idle !== native.time.idle ||
      beforeNative.time.busy !== native.time.busy ||
      beforeNative.time.updated !== native.time.updated ||
      beforeNative.outcome !== native.outcome
    ) {
      return turnSnapshotStatus(executionId, 'unavailable', 'native_identity_unverified');
    }
    if (port.originalProcessCurrent() !== true) {
      return turnSnapshotStatus(executionId, 'unavailable', 'process_not_available');
    }
    if (
      !this.#turnSnapshotOwnershipCurrent(
        execution,
        execution.preparationId,
        execution.nativeSessionId,
        execution.nativeInputId,
        preparation.workspaceDirectory
      )
    ) {
      return turnSnapshotStatus(executionId, 'unavailable', 'session_busy');
    }

    let raw: unknown;
    try {
      raw = await port.turnSnapshot({ fromMessageId: execution.nativeInputId });
    } catch (error) {
      if (
        error instanceof OpenCodeProtocolError &&
        error.field === 'diff_body_too_large'
      ) {
        return turnSnapshotStatus(executionId, 'unavailable', 'native_response_too_large');
      }
      return turnSnapshotStatus(executionId, 'unavailable', 'native_unavailable');
    }
    const projected = projectNativeTurnSnapshot(raw);
    if (!projected.ok) {
      return turnSnapshotStatus(executionId, 'unavailable', projected.reasonCode);
    }

    if (this.#closing) {
      return turnSnapshotStatus(executionId, 'unavailable', 'runtime_closed');
    }
    let afterNative: NativeSessionInfo;
    let afterInfo: { readonly version: string; readonly pid: number };
    try {
      afterNative = await port.readSession();
      afterInfo = await port.info();
    } catch {
      return turnSnapshotStatus(executionId, 'unavailable', 'native_identity_unverified');
    }
    if (
      afterInfo.version !== version.version ||
      afterInfo.pid !== version.pid ||
      afterNative.id !== native.id ||
      afterNative.location.directory !== preparation.workspaceDirectory ||
      afterNative.time.idle !== native.time.idle ||
      afterNative.time.busy !== native.time.busy ||
      afterNative.time.updated !== native.time.updated ||
      afterNative.outcome !== native.outcome
    ) {
      return turnSnapshotStatus(executionId, 'unavailable', 'native_identity_unverified');
    }
    if (this.#closing) {
      return turnSnapshotStatus(executionId, 'unavailable', 'runtime_closed');
    }
    if (port.originalProcessCurrent() !== true) {
      return turnSnapshotStatus(executionId, 'unavailable', 'process_not_available');
    }
    if (
      !this.#turnSnapshotOwnershipCurrent(
        execution,
        execution.preparationId,
        execution.nativeSessionId,
        execution.nativeInputId,
        preparation.workspaceDirectory
      )
    ) {
      return turnSnapshotStatus(executionId, 'unavailable', 'session_busy');
    }

    return {
      executionId,
      source: 'native-turn-snapshot',
      status: 'ready',
      observedAt: this.#now(),
      files: projected.value.files,
      more: projected.value.more,
      truncated: projected.value.truncated
    };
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
      // A used-Session start is already bound and may be in a rebind
      // pre-read/write across any facade. A non-dispatcher must only record
      // the intent; the owner settles and releases the claim. A new-Session
      // start has no native Session yet, so the existing early-stop behavior
      // remains.
      if (execution.nativeSessionId !== undefined) {
        if (!this.#ownsExecutionClaim(executionId)) {
          this.#store.setInterruptIntent(executionId, operationId, 'unknown', now);
          return { operationId, status: 'unknown', reasonCode: 'execution_not_owned' };
        }
        return { operationId, status: 'accepted', reasonCode: 'interrupt_pending_dispatch' };
      }
      if (this.#prompting.has(executionId)) {
        return { operationId, status: 'accepted', reasonCode: 'interrupt_pending_dispatch' };
      }
      this.#finish(executionId, 'interrupted', 'interrupted_before_dispatch', {
        reason: 'before_dispatch'
      });
      this.#store.setInterruptIntent(executionId, operationId, 'stopped', now);
      return { operationId, status: 'stopped' };
    }

    if (!this.#ownsExecutionClaim(executionId)) {
      this.#store.setInterruptIntent(executionId, operationId, 'unknown', now);
      return { operationId, status: 'unknown', reasonCode: 'execution_not_owned' };
    }
    if (this.#prompting.has(executionId)) {
      // The prompt request is in flight. Calling interrupt now could race the
      // native accept; the run loop issues the stop immediately afterwards.
      // The intent stays 'requested' until Native acknowledges it.
      return { operationId, status: 'accepted', reasonCode: 'interrupt_pending_dispatch' };
    }

    let port: NativeExecutionPort;
    try {
      port = await this.#existingOrOpenPort(execution);
    } catch {
      this.#store.setInterruptIntent(executionId, operationId, 'unknown', now);
      return { operationId, status: 'unknown', reasonCode: 'interrupt_native_unavailable' };
    }
    const ownership = this.#store.getExecution(executionId);
    if (
      !ownership ||
      ownership.nativeInputId !== execution.nativeInputId ||
      ownership.nativeSessionId !== execution.nativeSessionId ||
      isTerminal(ownership.state) ||
      !this.#ownsExecutionClaim(executionId)
    ) {
      this.#store.setInterruptIntent(executionId, operationId, 'unknown', now);
      return { operationId, status: 'unknown', reasonCode: 'interrupt_ownership_changed' };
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
    const safeMessage = projectText(reply.message);

    const existing = this.#store.getApproval(executionId, reply.requestId);
    if (existing !== undefined && existing.operationId !== '') {
      if (
        existing.operationId !== reply.operationId ||
        existing.decision !== reply.decision ||
        (existing.message ?? '') !== (safeMessage ?? '')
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
    if (!this.#ownsExecutionClaim(executionId)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The execution does not own the current native Session claim.',
        'approval_ownership_changed'
      );
    }
    const begun = this.#store.beginApprovalReply({
      executionId,
      requestId: reply.requestId,
      operationId: reply.operationId,
      decision: reply.decision,
      ...(safeMessage === undefined ? {} : { message: safeMessage }),
      now: this.#now()
    });
    if (begun.status === 'conflict') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'This approval request already has a different reply.',
        'approval_reply_conflict'
      );
    }
    if (begun.status === 'replied' || begun.status === 'in_progress') return;
    if (begun.status === 'not_pending') {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The approval request is not pending on the owned native Session.',
        'approval_not_found'
      );
    }

    let port: NativeExecutionPort;
    try {
      port = await this.#port(execution);
    } catch {
      this.#store.updateApprovalStatus(
        executionId,
        reply.requestId,
        'unknown',
        'approval_session_unavailable',
        this.#now()
      );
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
      this.#store.updateApprovalStatus(
        executionId,
        reply.requestId,
        'unknown',
        'approval_state_unavailable',
        this.#now()
      );
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Pending approvals could not be read from the owned native Session.',
        'approval_state_unavailable'
      );
    }
    if (!requestPresent) {
      if (begun.status === 'retry') {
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
        'not_pending',
        'approval_not_found',
        this.#now()
      );
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The approval request is not pending on the owned native Session.',
        'approval_not_found'
      );
    }
    const ownership = this.#store.getExecution(executionId);
    if (
      !ownership ||
      ownership.nativeInputId !== execution.nativeInputId ||
      ownership.nativeSessionId !== execution.nativeSessionId ||
      isTerminal(ownership.state) ||
      !this.#ownsExecutionClaim(executionId)
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The approval request no longer belongs to the owned execution input.',
        'approval_ownership_changed'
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
    return this.#reconcile(executionId, false);
  }

  /**
   * Strict no-spawn reconcile for a local startup check. It uses only the
   * existing owned process transport and never falls back to a new process,
   * facade, Session or wake. Explicit reconcile/HTTP behavior remains unchanged.
   */
  async reconcileExisting(executionId: Uuid): Promise<ExecutionSnapshot> {
    return this.#reconcile(executionId, true);
  }

  async #reconcile(
    executionId: Uuid,
    existingOnly: boolean
  ): Promise<ExecutionSnapshot> {
    assertUuid(executionId, 'executionId');
    const execution = this.#execution(executionId);
    this.#authorizeExecution('execution.reconcile', execution);
    if (isTerminal(execution.state)) return this.#snapshot(execution);
    if (existingOnly && execution.state !== 'running' && execution.state !== 'waiting') {
      // The startup-only capability is read-only outside the two states it is
      // explicitly for; explicit reconcile keeps its existing transitions.
      return this.#snapshot(execution);
    }

    if (
      existingOnly &&
      execution.interruptStatus === 'requested' &&
      (execution.nativeInputId === undefined || execution.state === 'preparing')
    ) {
      return this.#snapshot(execution);
    }
    if (
      execution.interruptStatus === 'requested' &&
      (execution.nativeInputId === undefined || execution.state === 'preparing')
    ) {
      // A bound execution can be in a cross-facade rebind pre-read/write.
      // Only its dispatcher may settle that claim; reconcile must be a
      // read-only snapshot here. An unbound new-session start has no native
      // Session yet and keeps the existing early-stop behavior.
      if (execution.nativeSessionId !== undefined) {
        return this.#snapshot(execution);
      }
      if (!this.#prompting.has(executionId)) {
        this.#finish(executionId, 'interrupted', 'interrupted_before_dispatch', {
          reason: 'before_dispatch'
        });
        return this.#snapshot(this.#execution(executionId));
      }
    }
    if (
      execution.nativeSessionId === undefined ||
      execution.nativeInputId === undefined ||
      (existingOnly && execution.preparationId === undefined)
    ) {
      if (existingOnly) {
        return this.#markReconcileUnknown(
          executionId,
          execution,
          'reconcile_native_unavailable',
          true
        );
      }
      return this.#snapshot(execution);
    }

    let port: NativeExecutionPort;
    if (existingOnly) {
      if (this.#closing) return this.#snapshot(execution);
      if (this.#ports.openExistingExecutionPort === undefined) {
        return this.#markReconcileUnknown(
          executionId,
          execution,
          'reconcile_existing_unsupported',
          true
        );
      }
      try {
        const existing = await this.#ports.openExistingExecutionPort(
          execution.nativeSessionId,
          execution.preparationId!
        );
        if (existing === undefined || existing.originalProcessAvailable !== true) {
          return this.#markReconcileUnknown(
            executionId,
            execution,
            'reconcile_native_unavailable',
            true
          );
        }
        port = existing;
      } catch {
        return this.#markReconcileUnknown(
          executionId,
          execution,
          'reconcile_native_unavailable',
          true
        );
      }
    } else {
      try {
        port = await this.#existingOrOpenPort(execution);
      } catch {
        return this.#markReconcileUnknown(
          executionId,
          execution,
          'reconcile_native_unavailable',
          false
        );
      }
    }

    if (existingOnly && !this.#reconcileExistingCurrent(executionId, execution, port)) {
      return this.#snapshot(this.#execution(executionId));
    }

    let native: NativeSessionInfo;
    try {
      native = await port.readSession();
    } catch {
      return this.#markReconcileUnknown(
        executionId,
        execution,
        'reconcile_read_failed',
        existingOnly,
        port
      );
    }

    let inputMessage: NativeSessionMessage;
    try {
      inputMessage = await port.getMessage(execution.nativeInputId);
    } catch (error) {
      const notFound = error instanceof OpenCodeApiError && error.status === 404;
      if (notFound) {
        // The installed Native Inbox is a separate persistent queue. A missing
        // message is not proof that the input was never accepted; keep the
        // claim and report pending/unknown until the original Inbox identity is
        // observed or the Session reaches a verified idle outcome.
        let inboxPending = false;
        try {
          const inbox = await port.listInbox();
          inboxPending = inbox.some((item) => item.id === execution.nativeInputId);
        } catch {
          // An unreadable Inbox is itself unverified, not a failure.
        }
        return this.#markReconcileUnknown(
          executionId,
          execution,
          inboxPending ? 'native_input_inbox_pending' : 'native_input_unverified',
          existingOnly,
          port
        );
      }
      return this.#markReconcileUnknown(
        executionId,
        execution,
        'reconcile_read_failed',
        existingOnly,
        port
      );
    }

    let window: InputWindowResult;
    try {
      window = await this.#readInputWindow(port, execution.nativeInputId);
    } catch {
      return this.#markReconcileUnknown(
        executionId,
        execution,
        'reconcile_window_unverified',
        existingOnly,
        port
      );
    }
    if (!window.complete) {
      return this.#markReconcileUnknown(
        executionId,
        execution,
        'reconcile_window_unverified',
        existingOnly,
        port
      );
    }
    if (existingOnly && !this.#reconcileExistingCurrent(executionId, execution, port)) {
      return this.#snapshot(this.#execution(executionId));
    }
    const assistants = window.assistants;

    if (assistants.length > 0) {
      const latestForSnapshot = assistants[assistants.length - 1]!;
      const finalSnapshot = this.#finalAssistantSnapshot(assistants);
      this.#store.appendExecutionEvent({
        executionId,
        kind: 'status',
        data: {
          reconciled: true,
          gap: 'stream_gap',
          ...finalSnapshot
        },
        occurredAt: this.#now(),
        nativeEventId: `local:reconcile-final:${execution.nativeInputId}:${latestForSnapshot.id}`
      });
    }

    const windowRoute = this.#classifyWindowRoutes(execution, assistants);
    if (windowRoute.status === 'mismatch' && windowRoute.mismatch !== undefined) {
      this.#failRouteMismatch(executionId, windowRoute.mismatch);
      return this.#snapshot(this.#execution(executionId));
    }
    if (windowRoute.status === 'unverified') {
      this.#store.updateExecutionState(
        executionId,
        'unknown',
        'route_unverified',
        this.#now()
      );
      return this.#snapshot(this.#execution(executionId));
    }
    this.#recordReportedModel(executionId, windowRoute.matched);

    const latest = assistants[assistants.length - 1];
    const busy = sessionIsBusy(native);
    const inputTime = messageCreated(inputMessage);
    const idleAfterInput =
      native.time.idle !== undefined &&
      (inputTime === undefined || native.time.idle >= inputTime);
    const now = this.#now();
    this.#store.appendExecutionEvent({
      executionId,
      kind: 'status',
      data: {
        reconciled: true,
        assistantMessageId: latest?.id ?? null,
        observedMessages: assistants.length,
        nativeBusy: busy,
        nativeOutcome: window.hasNextUser ? null : (native.outcome ?? null),
        hasNextUser: window.hasNextUser
      },
      occurredAt: now,
      nativeEventId: `local:reconcile:${execution.nativeInputId}:${latest?.id ?? 'none'}:${busy ? 'busy' : 'idle'}`
    });

    // Once a newer user exists, current Session outcome/idle belongs to that
    // turn. Only the already-bounded old window may determine the old result.
    if (window.hasNextUser) {
      if (latest === undefined) {
        this.#store.updateExecutionState(
          executionId,
          'unknown',
          'window_superseded_by_next_user',
          now
        );
        return this.#snapshot(this.#execution(executionId));
      }
      if (latest.finish === 'tool-calls') {
        this.#store.updateExecutionState(
          executionId,
          'unknown',
          'tool_calls_in_progress',
          now
        );
        return this.#snapshot(this.#execution(executionId));
      }
      if (this.#completed(latest)) {
        const failed = this.#failed(latest);
        this.#finish(
          executionId,
          failed ? 'failed' : 'succeeded',
          'reconciled_message_terminal',
          {
            outcome: failed ? 'failed' : 'succeeded',
            assistantMessageId: latest.id
          }
        );
      } else {
        this.#store.updateExecutionState(
          executionId,
          'unknown',
          'window_terminal_unverified',
          now
        );
      }
      return this.#snapshot(this.#execution(executionId));
    }

    if (
      !busy &&
      (native.outcome === 'failed' || native.outcome === 'interrupted') &&
      (latest === undefined || latest.finish === 'tool-calls' || idleAfterInput)
    ) {
      this.#finish(executionId, native.outcome, `reconciled_${native.outcome}`, {
        outcome: native.outcome
      });
      return this.#snapshot(this.#execution(executionId));
    }

    if (latest?.finish === 'tool-calls') {
      if (this.#isActive(executionId) && this.#execution(executionId).state !== 'waiting') {
        this.#store.updateExecutionState(
          executionId,
          'running',
          'tool_calls_in_progress',
          now
        );
      }
      return this.#snapshot(this.#execution(executionId));
    }

    if (latest !== undefined && this.#completed(latest)) {
      if (!busy) {
        const failed = this.#failed(latest);
        this.#finish(executionId, failed ? 'failed' : 'succeeded', 'reconciled_message_terminal', {
          outcome: failed ? 'failed' : 'succeeded',
          assistantMessageId: latest.id
        });
        return this.#snapshot(this.#execution(executionId));
      }
      if (this.#isActive(executionId) && this.#execution(executionId).state !== 'waiting') {
        this.#store.updateExecutionState(executionId, 'running', 'native_busy', now);
      }
      return this.#snapshot(this.#execution(executionId));
    }

    if (
      !busy &&
      native.outcome === 'succeeded' &&
      (latest !== undefined || idleAfterInput)
    ) {
      this.#finish(executionId, 'succeeded', 'reconciled_succeeded', {
        outcome: 'succeeded',
        ...(latest === undefined ? {} : { assistantMessageId: latest.id })
      });
      return this.#snapshot(this.#execution(executionId));
    }

    if (latest !== undefined) {
      if (this.#isActive(executionId) && this.#execution(executionId).state !== 'waiting') {
        this.#store.updateExecutionState(executionId, 'running', undefined, now);
      }
    } else if (!busy) {
      this.#store.updateExecutionState(
        executionId,
        'unknown',
        'native_turn_not_started',
        now
      );
    }
    return this.#snapshot(this.#execution(executionId));
  }

  #reconcileExistingCurrent(
    executionId: string,
    expected: RuntimeExecutionRow,
    port?: NativeExecutionPort
  ): boolean {
    if (this.#closing) return false;
    const current = this.#store.getExecution(executionId);
    if (
      current === undefined ||
      current.state !== expected.state ||
      current.nativeSessionId !== expected.nativeSessionId ||
      current.nativeInputId !== expected.nativeInputId ||
      current.preparationId !== expected.preparationId ||
      current.operationId !== expected.operationId ||
      current.claimActive !== expected.claimActive
    ) {
      return false;
    }
    return port?.originalProcessCurrent === undefined || port.originalProcessCurrent();
  }

  #markReconcileUnknown(
    executionId: string,
    expected: RuntimeExecutionRow,
    reasonCode: string,
    existingOnly: boolean,
    port?: NativeExecutionPort
  ): ExecutionSnapshot {
    if (existingOnly && !this.#reconcileExistingCurrent(executionId, expected, port)) {
      return this.#snapshot(this.#execution(executionId));
    }
    this.#store.updateExecutionState(
      executionId,
      'unknown',
      reasonCode,
      this.#now()
    );
    return this.#snapshot(this.#execution(executionId));
  }

  async recoverExecution(
    executionId: Uuid,
    request: ExecutionRecoveryRequest
  ): Promise<ExecutionRecoveryReceipt> {
    if (this.#closing) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The runtime is closing and does not accept recovery.',
        'runtime_closed'
      );
    }
    let release: () => void = () => undefined;
    const call = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#recoveryCalls.add(call);
    try {
      return await this.#recoverExecution(executionId, request);
    } finally {
      this.#recoveryCalls.delete(call);
      release();
    }
  }

  async #recoverExecution(
    executionId: Uuid,
    request: ExecutionRecoveryRequest
  ): Promise<ExecutionRecoveryReceipt> {
    assertUuid(executionId, 'executionId');
    assertUuid(request.operationId, 'recovery.operationId');
    if (request.intent !== 'cancel') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "Only the 'cancel' recovery intent is supported.",
        'invalid_request'
      );
    }
    const execution = this.#execution(executionId);
    this.#authorizeExecution('execution.recover', execution, request.operationId);
    const requestHash = stableHash({
      executionId,
      nativeSessionId: execution.nativeSessionId ?? null,
      nativeInputId: execution.nativeInputId ?? null,
      intent: 'cancel'
    });
    const existing = this.#store.getRecoveryByOperation(request.operationId);
    if (existing !== undefined) {
      if (
        existing.executionId !== executionId ||
        existing.requestHash !== requestHash ||
        existing.intent !== 'cancel'
      ) {
        return this.#recoveryReceipt(request.operationId, executionId, 'rejected', {
          reasonCode: 'recovery_operation_conflict'
        });
      }
      return this.#storedRecoveryReceipt(existing) ??
        this.#recoveryReceipt(request.operationId, executionId, 'unknown', {
          reasonCode: 'recovery_in_progress'
        });
    }
    const byExecution = this.#store.getRecoveryByExecution(executionId);
    if (byExecution !== undefined) {
      return this.#recoveryReceipt(request.operationId, executionId, 'rejected', {
        reasonCode: 'recovery_operation_conflict'
      });
    }
    if (isTerminal(execution.state)) {
      return this.#recoveryReceipt(request.operationId, executionId, 'resolved', {
        reasonCode: 'already_terminal',
        snapshot: this.#snapshot(execution)
      });
    }
    if (
      execution.state !== 'unknown' ||
      execution.nativeSessionId === undefined ||
      execution.nativeInputId === undefined ||
      execution.preparationId === undefined
    ) {
      return this.#recoveryReceipt(request.operationId, executionId, 'rejected', {
        reasonCode: 'execution_not_recoverable'
      });
    }

    let port: NativeRecoveryPort;
    try {
      await this.#nativeSessions.getSession(execution.nativeSessionId);
      port = await this.#recoveryPort(execution);
    } catch {
      return this.#recoveryReceipt(request.operationId, executionId, 'rejected', {
        reasonCode: 'recovery_native_unavailable'
      });
    }

    const admission = await this.#recoveryAdmission(execution, port);
    if (admission.kind === 'rejected') {
      return this.#recoveryReceipt(request.operationId, executionId, 'rejected', {
        reasonCode: admission.reasonCode
      });
    }
    if (admission.kind === 'resolved') {
      const current = this.#store.getExecution(executionId);
      if (
        this.#closing ||
        !current ||
        current.state !== 'unknown' ||
        !this.#ownsExecutionClaim(executionId)
      ) {
        return this.#recoveryReceipt(request.operationId, executionId, 'unknown', {
          reasonCode: this.#closing ? 'runtime_closed' : 'recovery_ownership_changed'
        });
      }
      const finished = this.#finish(
        executionId,
        admission.state,
        admission.reasonCode,
        {
          outcome: admission.state,
          recovery: true,
          recoveryOperationId: request.operationId,
          ...(admission.assistantMessageId === undefined
            ? {}
            : { assistantMessageId: admission.assistantMessageId })
        }
      );
      const snapshot = finished
        ? this.#snapshot(this.#execution(executionId))
        : this.#snapshot(this.#execution(executionId));
      return this.#recoveryReceipt(request.operationId, executionId, 'resolved', {
        reasonCode: admission.reasonCode,
        snapshot
      });
    }

    if (this.#closing) {
      return this.#recoveryReceipt(request.operationId, executionId, 'rejected', {
        reasonCode: 'runtime_closed'
      });
    }
    const begun = this.#store.tryBeginRecovery({
      operationId: request.operationId,
      executionId,
      runtimeId: execution.runtimeId,
      requestHash,
      intent: 'cancel',
      maxActivePerRuntime: this.#maxActiveExecutions,
      now: this.#now()
    });
    if (begun.status === 'busy') {
      return this.#recoveryReceipt(request.operationId, executionId, 'busy', {
        reasonCode: begun.reasonCode
      });
    }
    if (begun.status === 'operation_exists') {
      return (
        this.#storedRecoveryReceipt(begun.recovery) ??
        this.#recoveryReceipt(request.operationId, executionId, 'unknown', {
          reasonCode: 'recovery_in_progress'
        })
      );
    }
    if (begun.status === 'execution_conflict' || begun.status === 'not_recoverable') {
      return this.#recoveryReceipt(request.operationId, executionId, 'rejected', {
        reasonCode:
          begun.status === 'not_recoverable'
            ? begun.reasonCode
            : 'recovery_operation_conflict'
      });
    }
    const recovery = begun.recovery;
    if (!this.#store.beginRecoveryWake(request.operationId, this.#now())) {
      return (
        this.#storedRecoveryReceipt(recovery) ??
        this.#recoveryReceipt(request.operationId, executionId, 'unknown', {
          reasonCode: 'recovery_wake_fenced'
        })
      );
    }
    if (this.#closing) {
      const receipt = this.#recoveryReceipt(request.operationId, executionId, 'unknown', {
        reasonCode: 'runtime_closed'
      });
      this.#store.setRecoveryReceipt(
        request.operationId,
        'unknown',
        JSON.stringify(receipt),
        this.#now()
      );
      return receipt;
    }
    const controller = new AbortController();
    this.#recoveryControllers.set(executionId, controller);
    const control = this.#performRecovery(
      execution,
      recovery,
      port,
      admission.input,
      admission.inputText,
      controller
    );
    this.#recoveries.set(executionId, control.then(() => undefined));
    let outcome: RecoveryOutcome;
    try {
      outcome = await control;
    } finally {
      this.#recoveryControllers.delete(executionId);
      this.#recoveries.delete(executionId);
    }
    if (
      outcome.kind === 'resolved' &&
      (this.#closing ||
        !this.#ownsActiveRecovery(executionId, recovery.recoveryOperationId))
    ) {
      outcome = {
        kind: 'unknown',
        reasonCode: this.#closing ? 'runtime_closed' : 'recovery_ownership_changed'
      };
    }
    if (outcome.kind === 'unknown') {
      const receipt = this.#recoveryReceipt(request.operationId, executionId, 'unknown', {
        reasonCode: outcome.reasonCode
      });
      this.#store.setRecoveryReceipt(
        request.operationId,
        'unknown',
        JSON.stringify(receipt),
        this.#now()
      );
      return receipt;
    }
    const finished = this.#finish(
      executionId,
      outcome.state,
      outcome.reasonCode,
      {
        outcome: outcome.state,
        recovery: true,
        recoveryOperationId: request.operationId,
        ...(outcome.assistantMessageId === undefined
          ? {}
          : { assistantMessageId: outcome.assistantMessageId }),
        ...(outcome.interruptRequested === undefined
          ? {}
          : { interruptRequested: outcome.interruptRequested }),
        ...(outcome.interruptAcknowledged === undefined
          ? {}
          : { interruptAcknowledged: outcome.interruptAcknowledged }),
        ...(outcome.nativeTerminal === undefined
          ? {}
          : { nativeTerminal: outcome.nativeTerminal }),
        ...(outcome.wakeUsed === undefined ? {} : { wakeUsed: outcome.wakeUsed })
      }
    );
    const snapshot = this.#snapshot(this.#execution(executionId));
    const receipt = this.#recoveryReceipt(request.operationId, executionId, 'resolved', {
      reasonCode: outcome.reasonCode,
      snapshot
    });
    this.#store.setRecoveryReceipt(
      request.operationId,
      'resolved',
      JSON.stringify(receipt),
      this.#now()
    );
    this.#store.releaseRecoveryClaim(execution.nativeSessionId, executionId);
    return (
      this.#storedRecoveryReceipt(recovery) ??
      receipt
    );
  }

  #recoveryReceipt(
    operationId: string,
    executionId: string,
    status: ExecutionRecoveryReceipt['status'],
    extra: {
      readonly snapshot?: ExecutionSnapshot;
      readonly reasonCode?: string;
    } = {}
  ): ExecutionRecoveryReceipt {
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      operationId,
      executionId,
      status,
      ...(extra.snapshot === undefined ? {} : { snapshot: extra.snapshot }),
      ...(extra.reasonCode === undefined ? {} : { reasonCode: extra.reasonCode })
    };
  }

  #storedRecoveryReceipt(row: RuntimeRecoveryRow): ExecutionRecoveryReceipt | undefined {
    if (row.receiptJson === undefined) return undefined;
    try {
      const parsed = JSON.parse(row.receiptJson) as ExecutionRecoveryReceipt;
      return parsed?.operationId === row.recoveryOperationId ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  async #recoveryPort(execution: RuntimeExecutionRow): Promise<NativeRecoveryPort> {
    if (execution.nativeSessionId === undefined || execution.preparationId === undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The execution has no owned native Session.',
        'session_not_bound'
      );
    }
    return this.#ports.openRecoveryPort(
      execution.nativeSessionId,
      execution.preparationId
    );
  }

  async #recoveryAdmission(
    execution: RuntimeExecutionRow,
    port: NativeRecoveryPort
  ):
    Promise<
      | {
          readonly kind: 'ready';
          readonly input: NativeSessionMessage;
          readonly inputText: string;
        }
      | {
          readonly kind: 'resolved';
          readonly state: 'succeeded' | 'failed' | 'interrupted';
          readonly reasonCode: string;
          readonly assistantMessageId?: string;
        }
      | { readonly kind: 'rejected'; readonly reasonCode: string }
    > {
    const sessionId = execution.nativeSessionId!;
    const inputId = execution.nativeInputId!;
    let native: NativeSessionInfo;
    let window: InputWindowResult;
    let inbox: readonly import('./adapters/opencode/protocol.js').NativeInboxItem[];
    let approvals: readonly import('./adapters/opencode/protocol.js').NativePermissionRequest[];
    try {
      native = await port.readSession();
      window = await this.#readInputWindow(port, inputId);
      inbox = await port.listInbox();
      approvals = await port.listPermissionRequests();
    } catch {
      return { kind: 'rejected', reasonCode: 'recovery_input_unverified' };
    }
    if (!window.complete) {
      return { kind: 'rejected', reasonCode: `recovery_${window.reasonCode}` };
    }
    const input = window.input;
    if (native.id !== sessionId) {
      return { kind: 'rejected', reasonCode: 'recovery_session_mismatch' };
    }
    if (port.originalProcessState === 'unknown') {
      return { kind: 'rejected', reasonCode: 'recovery_process_unknown' };
    }
    const preparation = execution.preparationId === undefined
      ? undefined
      : this.#store.getPreparation(execution.preparationId);
    const row = this.#store.getSession(sessionId);
    if (!row || !preparation) {
      return { kind: 'rejected', reasonCode: 'recovery_identity_unverified' };
    }
    if (native.location.directory !== row.directory) {
      return { kind: 'rejected', reasonCode: 'recovery_directory_mismatch' };
    }
    if (
      !nativeModelMatches(
        native.model,
        preparationProviderId(preparation),
        execution.requestedModel
      ) ||
      native.agent !== preparation.agentId
    ) {
      return { kind: 'rejected', reasonCode: 'recovery_route_mismatch' };
    }
    if (input.type !== 'user') {
      return { kind: 'rejected', reasonCode: 'recovery_input_not_user' };
    }
    const inputText = recoveryMessageText(input);
    if (inputText === undefined || inputText.trim() === '') {
      return { kind: 'rejected', reasonCode: 'recovery_input_text_unverified' };
    }
    if (window.hasNextUser) {
      return { kind: 'rejected', reasonCode: 'recovery_newer_input' };
    }
    if (inbox.length > 0) {
      return { kind: 'rejected', reasonCode: 'recovery_inbox_pending' };
    }
    if (approvals.length > 0) {
      return { kind: 'rejected', reasonCode: 'recovery_approval_pending' };
    }

    const busy = native.time.busy;
    const idle = native.time.idle;
    const busyKnown = typeof busy === 'number' && Number.isFinite(busy);
    const idleKnown = typeof idle === 'number' && Number.isFinite(idle);
    if (!busyKnown) {
      return { kind: 'rejected', reasonCode: 'recovery_idle_unverified' };
    }
    if (idleKnown && busy <= idle) {
      const inputTime = messageCreated(window.input);
      if (
        inputTime !== undefined &&
        (!Number.isFinite(inputTime) || idle < inputTime)
      ) {
        return { kind: 'rejected', reasonCode: 'recovery_idle_unverified' };
      }
      const assistants = window.assistants;
      const latest = assistants[assistants.length - 1];
      if (latest?.finish === 'tool-calls') {
        return { kind: 'rejected', reasonCode: 'recovery_native_outcome_unverified' };
      }
      if (latest !== undefined && this.#completed(latest)) {
        const route = this.#classifyWindowRoutes(execution, assistants);
        if (route.status === 'mismatch' && route.mismatch !== undefined) {
          if (execution.nativeSessionId !== undefined) {
            this.#store.updateSessionState(execution.nativeSessionId, 'route_mismatch');
          }
          return {
            kind: 'resolved',
            state: 'failed',
            reasonCode: 'route_mismatch',
            assistantMessageId: route.mismatch.id
          };
        }
        if (route.status === 'unverified') {
          this.#store.updateExecutionState(
            execution.executionId,
            'unknown',
            'route_unverified',
            this.#now()
          );
          return { kind: 'rejected', reasonCode: 'recovery_route_unverified' };
        }
        this.#recordReportedModel(execution.executionId, route.matched);
        const failed = this.#failed(latest);
        return {
          kind: 'resolved',
          state: failed ? 'failed' : 'succeeded',
          reasonCode: failed ? 'recovery_native_failed' : 'recovery_native_succeeded',
          assistantMessageId: latest.id
        };
      }
      return { kind: 'rejected', reasonCode: 'recovery_native_outcome_unverified' };
    }
    return { kind: 'ready', input, inputText };
  }

  async #performRecovery(
    execution: RuntimeExecutionRow,
    recovery: RuntimeRecoveryRow,
    port: NativeRecoveryPort,
    input: NativeSessionMessage,
    inputText: string,
    controller: AbortController
  ): Promise<RecoveryOutcome> {
    const sessionId = execution.nativeSessionId!;
    const originalActor = port.originalProcessAvailable;
    let baseline = this.#store.latestDurableEventForSession(sessionId);
    let boundaryAggregate = baseline?.aggregateId;
    let boundarySeq = baseline?.seq;
    let epochAt: number | undefined;
    let sawStarted = false;
    if (originalActor) {
      // A still-managed original actor already persisted its started boundary
      // before this recovery subscription. Reuse that exact boundary; no new
      // prompt/started is required, but it must be an execution-owned event.
      const saved = this.#store.getExecutionStartedBoundary(execution.executionId);
      if (!saved) {
        return { kind: 'unknown', reasonCode: 'recovery_original_boundary_unavailable' };
      }
      boundaryAggregate = saved.aggregateId;
      boundarySeq = saved.seq;
      const savedAt = Date.parse(saved.occurredAt);
      if (!Number.isFinite(savedAt)) {
        return { kind: 'unknown', reasonCode: 'recovery_original_boundary_unavailable' };
      }
      epochAt = savedAt;
      sawStarted = true;
    }
    let connectedResolve: () => void = () => undefined;
    const connected = new Promise<void>((resolve) => {
      connectedResolve = resolve;
    });
    let interrupted = false;
    let interruptAcknowledged = false;
    let terminal:
      | {
          readonly state: 'succeeded' | 'failed' | 'interrupted';
          readonly event: import('./adapters/opencode/protocol.js').NativeEvent;
        }
      | undefined;
    let wakeAck: { readonly id: string; readonly sessionID: string } | undefined;
    let wakeFailure: string | undefined;

    type LifecycleReason = 'closed' | 'deadline';
    type PumpEnd =
      | { readonly kind: 'eof' }
      | { readonly kind: 'error'; readonly error: unknown }
      | { readonly kind: 'internal'; readonly error: unknown };
    type AwaitResult<T> =
      | { readonly kind: 'value'; readonly value: T }
      | { readonly kind: 'error'; readonly error: unknown }
      | { readonly kind: 'lifecycle'; readonly reason: LifecycleReason }
      | { readonly kind: 'pump'; readonly end: PumpEnd };

    let deadlineExpired = false;
    let cleanupStarted = false;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let abortListener: (() => void) | undefined;
    const lifecycle = new Promise<LifecycleReason>((resolve) => {
      abortListener = () => resolve(deadlineExpired ? 'deadline' : 'closed');
      controller.signal.addEventListener('abort', abortListener, { once: true });
    });
    deadlineTimer = setTimeout(() => {
      if (cleanupStarted) return;
      deadlineExpired = true;
      controller.abort();
    }, this.#recoveryTimeoutMs);

    let terminalResolve: (() => void) | undefined;
    const terminalSeen = new Promise<void>((resolve) => {
      terminalResolve = resolve;
    });
    let pumpEndResolve: ((end: PumpEnd) => void) | undefined;
    const pumpEnd = new Promise<PumpEnd>((resolve) => {
      pumpEndResolve = resolve;
    });
    let pumpEndResult: PumpEnd | undefined;
    let pumpStopped = false;
    const endPump = (end: PumpEnd): void => {
      if (pumpEndResult !== undefined) return;
      pumpEndResult = end;
      pumpEndResolve?.(end);
      pumpEndResolve = undefined;
    };
    const stillOwned = (): boolean =>
      !this.#closing &&
      this.#ownsActiveRecovery(execution.executionId, recovery.recoveryOperationId);
    const live = (): boolean =>
      !cleanupStarted && !controller.signal.aborted && stillOwned();
    const unknown = (reasonCode: string): RecoveryOutcome => ({
      kind: 'unknown',
      reasonCode
    });
    const lifecycleFailure = (): RecoveryOutcome => {
      if (this.#closing) return unknown('runtime_closed');
      if (deadlineExpired) return unknown('recovery_timeout');
      return unknown('recovery_ownership_changed');
    };
    const streamFailure = (end: PumpEnd): RecoveryOutcome =>
      unknown(
        end.kind === 'eof'
          ? 'recovery_stream_ended'
          : end.kind === 'internal'
            ? 'recovery_internal_error'
            : 'recovery_stream_failed'
      );
    const awaitTask = async <T>(task: Promise<T>): Promise<AwaitResult<T>> =>
      Promise.race([
        task.then(
          (value) => ({ kind: 'value', value } as const),
          (error) => ({ kind: 'error', error } as const)
        ),
        lifecycle.then((reason) => ({ kind: 'lifecycle', reason } as const)),
        pumpEnd.then((end) => ({ kind: 'pump', end } as const))
      ]);

    const pump = (async (): Promise<void> => {
      try {
        let iterator: AsyncIterator<import('./adapters/opencode/protocol.js').NativeEvent>;
        try {
          iterator = port
            .subscribe({
              signal: controller.signal,
              onConnected: () => connectedResolve()
            })
            [Symbol.asyncIterator]();
        } catch (error) {
          endPump({ kind: 'error', error });
          return;
        }
        for (;;) {
          let step: IteratorResult<import('./adapters/opencode/protocol.js').NativeEvent>;
          try {
            step = await iterator.next();
          } catch (error) {
            if (!pumpStopped) endPump({ kind: 'error', error });
            return;
          }
          if (step.done) {
            if (!pumpStopped) endPump({ kind: 'eof' });
            return;
          }
          const event = step.value;
          const eventSession = record(event.data)?.sessionID;
          if (eventSession !== sessionId) continue;
          if (event.type === 'session.execution.started') {
            if (
              event.durable?.aggregateID === undefined ||
              event.durable.seq === undefined
            ) {
              continue;
            }
            if (
              boundaryAggregate !== undefined &&
              event.durable.aggregateID !== boundaryAggregate
            ) {
              continue;
            }
            if (boundarySeq !== undefined && event.durable.seq <= boundarySeq) {
              continue;
            }
            if (typeof event.created !== 'number') continue;
            boundarySeq = event.durable.seq;
            boundaryAggregate = event.durable.aggregateID;
            epochAt = event.created;
            terminal = undefined;
            if (!sawStarted) {
              sawStarted = true;
              if (!interrupted) {
                if (!stillOwned()) {
                  controller.abort();
                  return;
                }
                interrupted = true;
                try {
                  const stop = await port.interrupt({ resume: false });
                  interruptAcknowledged = stop.interrupted;
                } catch {
                  interruptAcknowledged = false;
                }
              }
            }
          }
          const terminalState =
            event.type === 'session.execution.succeeded'
              ? 'succeeded'
              : event.type === 'session.execution.failed'
                ? 'failed'
                : event.type === 'session.execution.interrupted'
                  ? 'interrupted'
                  : undefined;
          if (terminalState !== undefined) {
            if (
              !sawStarted ||
              typeof event.created !== 'number' ||
              (epochAt !== undefined && event.created < epochAt) ||
              boundaryAggregate === undefined ||
              event.durable?.aggregateID !== boundaryAggregate ||
              event.durable?.seq === undefined ||
              (boundarySeq !== undefined && event.durable.seq <= boundarySeq)
            ) {
              continue;
            }
            boundarySeq = event.durable.seq;
            terminal = { state: terminalState, event };
            terminalResolve?.();
            terminalResolve = undefined;
          }
        }
      } catch (error) {
        if (!pumpStopped) endPump({ kind: 'internal', error });
      }
    })();
    const pumpObserved = pump.catch((error) => {
      if (!pumpStopped) endPump({ kind: 'internal', error });
    });
    const stopPump = async (): Promise<void> => {
      if (!pumpStopped) {
        pumpStopped = true;
        cleanupStarted = true;
        if (deadlineTimer !== undefined) {
          clearTimeout(deadlineTimer);
          deadlineTimer = undefined;
        }
        if (abortListener !== undefined) {
          controller.signal.removeEventListener('abort', abortListener);
          abortListener = undefined;
        }
        controller.abort();
      }
      await pumpObserved;
    };

    try {
      const connectedOutcome = await Promise.race([
        connected.then(() => ({ kind: 'connected' } as const)),
        lifecycle.then((reason) => ({ kind: 'lifecycle', reason } as const)),
        pumpEnd.then((end) => ({ kind: 'pump', end } as const))
      ]);
      if (connectedOutcome.kind === 'lifecycle') {
        if (this.#closing) return unknown('runtime_closed');
        if (deadlineExpired) return unknown('recovery_stream_unavailable');
        return unknown('recovery_ownership_changed');
      }
      if (connectedOutcome.kind === 'pump') return streamFailure(connectedOutcome.end);
      if (this.#closing) return unknown('runtime_closed');

      const observed = await awaitTask(port.readSession());
      if (observed.kind === 'lifecycle') return lifecycleFailure();
      if (observed.kind === 'pump') return streamFailure(observed.end);
      if (observed.kind === 'error') {
        if (this.#closing) return unknown('runtime_closed');
        if (deadlineExpired) return unknown('recovery_timeout');
        return unknown('recovery_projection_unverified');
      }
      if (!stillOwned()) {
        return unknown(this.#closing ? 'runtime_closed' : 'recovery_ownership_changed');
      }
      const observedIdle = observed.value.time.idle;
      const beforeIdle =
        typeof observedIdle === 'number' && Number.isFinite(observedIdle)
          ? observedIdle
          : undefined;
      this.#store.setRecoveryBaseline(
        recovery.recoveryOperationId,
        boundaryAggregate,
        boundarySeq,
        this.#now()
      );
      this.#store.setRecoveryPhase(
        recovery.recoveryOperationId,
        'waking',
        port.originalProcessAvailable ? 'interrupting_original' : 'waking_native',
        this.#now()
      );
      if (!stillOwned()) {
        return unknown(this.#closing ? 'runtime_closed' : 'recovery_ownership_changed');
      }

      const wakeTask = (async (): Promise<
        | { readonly kind: 'value' }
        | { readonly kind: 'stale' }
        | { readonly kind: 'error'; readonly error: unknown }
      > => {
        try {
          if (port.originalProcessAvailable) {
            interrupted = true;
            const result = await port.interrupt({ resume: false });
            if (!live()) return { kind: 'stale' };
            interruptAcknowledged = result.interrupted;
            this.#store.setRecoveryPhase(
              recovery.recoveryOperationId,
              'awake',
              'original_actor_interrupted',
              this.#now()
            );
            return { kind: 'value' };
          }
          const ack = await port.prompt({
            messageId: input.id,
            text: inputText,
            delivery: 'queue',
            resume: true,
            signal: controller.signal
          });
          if (!live()) return { kind: 'stale' };
          wakeAck = ack;
          this.#store.setRecoveryPhase(
            recovery.recoveryOperationId,
            'awake',
            'native_admitted',
            this.#now()
          );
          return { kind: 'value' };
        } catch (error) {
          if (port.originalProcessAvailable) {
            interruptAcknowledged = false;
          } else {
            wakeFailure = 'recovery_wake_unknown';
          }
          return { kind: 'error', error };
        }
      })();

      const terminalOutcome = await awaitTask(terminalSeen);
      if (terminalOutcome.kind === 'lifecycle') {
        if (this.#closing) return unknown('runtime_closed');
        if (deadlineExpired) return unknown(wakeFailure ?? 'recovery_terminal_not_observed');
        return unknown(wakeFailure ?? 'recovery_ownership_changed');
      }
      if (terminalOutcome.kind === 'pump') return streamFailure(terminalOutcome.end);
      if (terminalOutcome.kind === 'error') return unknown('recovery_internal_error');

      const wakeOutcome = await awaitTask(wakeTask);
      if (wakeOutcome.kind === 'lifecycle') return lifecycleFailure();
      if (wakeOutcome.kind === 'pump') return streamFailure(wakeOutcome.end);
      if (wakeOutcome.kind === 'value' && wakeOutcome.value.kind === 'stale') {
        return lifecycleFailure();
      }
      if (!stillOwned()) {
        return unknown(this.#closing ? 'runtime_closed' : 'recovery_ownership_changed');
      }
      if (wakeAck !== undefined && (wakeAck.id !== input.id || wakeAck.sessionID !== sessionId)) {
        return unknown('recovery_wake_identity_mismatch');
      }
      if (terminal === undefined) {
        return unknown('recovery_epoch_changed');
      }
      const candidate = terminal;
      const candidateEpoch = epochAt;
      if (
        candidate.state === 'interrupted' &&
        record(candidate.event.data)?.reason === 'shutdown'
      ) {
        return unknown('recovery_shutdown_interrupted');
      }

      const projectionOutcome = await awaitTask(port.readSession());
      if (projectionOutcome.kind === 'lifecycle') return lifecycleFailure();
      if (projectionOutcome.kind === 'pump') return streamFailure(projectionOutcome.end);
      if (projectionOutcome.kind === 'error') {
        if (this.#closing) return unknown('runtime_closed');
        if (deadlineExpired) return unknown('recovery_timeout');
        return unknown('recovery_projection_unverified');
      }
      if (!stillOwned()) {
        return unknown(this.#closing ? 'runtime_closed' : 'recovery_ownership_changed');
      }
      if (terminal !== candidate || epochAt !== candidateEpoch) {
        return unknown('recovery_epoch_changed');
      }
      const projected = projectionOutcome.value;
      if (
        epochAt === undefined ||
        !Number.isFinite(epochAt) ||
        typeof projected.time.busy !== 'number' ||
        !Number.isFinite(projected.time.busy) ||
        projected.time.busy !== epochAt
      ) {
        return unknown('recovery_started_unverified');
      }
      if (
        typeof projected.time.idle !== 'number' ||
        !Number.isFinite(projected.time.idle)
      ) {
        return unknown('recovery_idle_not_observed');
      }
      if (sessionIsBusy(projected)) {
        return unknown('recovery_busy');
      }
      if (projected.outcome !== candidate.state) {
        return unknown('recovery_outcome_unverified');
      }
      const terminalCreated = candidate.event.created;
      if (
        typeof terminalCreated !== 'number' ||
        !Number.isFinite(terminalCreated) ||
        projected.time.idle < terminalCreated
      ) {
        return unknown('recovery_idle_not_observed');
      }
      if (beforeIdle !== undefined && projected.time.idle <= beforeIdle) {
        return unknown('recovery_idle_not_advanced');
      }

      const windowOutcome = await awaitTask(this.#readInputWindow(port, input.id));
      if (windowOutcome.kind === 'lifecycle') return lifecycleFailure();
      if (windowOutcome.kind === 'pump') return streamFailure(windowOutcome.end);
      if (windowOutcome.kind === 'error') {
        if (this.#closing) return unknown('runtime_closed');
        if (deadlineExpired) return unknown('recovery_timeout');
        return unknown('recovery_window_unverified');
      }
      if (!stillOwned()) {
        return unknown(this.#closing ? 'runtime_closed' : 'recovery_ownership_changed');
      }
      if (terminal !== candidate || epochAt !== candidateEpoch) {
        return unknown('recovery_epoch_changed');
      }
      const window = windowOutcome.value;
      if (!window.complete) {
        return unknown('recovery_window_unverified');
      }
      if (window.hasNextUser) {
        return unknown('recovery_newer_input');
      }
      const recoveryAssistants = window.assistants;

      await stopPump();
      if (!stillOwned()) {
        return unknown(this.#closing ? 'runtime_closed' : 'recovery_ownership_changed');
      }
      if (terminal !== candidate || epochAt !== candidateEpoch) {
        return unknown('recovery_epoch_changed');
      }
      if (pumpEndResult !== undefined) {
        return streamFailure(pumpEndResult);
      }
      const recoveryRoute = this.#classifyWindowRoutes(execution, recoveryAssistants);
      if (recoveryRoute.status === 'mismatch' && recoveryRoute.mismatch !== undefined) {
        if (execution.nativeSessionId !== undefined) {
          this.#store.updateSessionState(execution.nativeSessionId, 'route_mismatch');
        }
        return {
          kind: 'resolved',
          state: 'failed',
          reasonCode: 'route_mismatch',
          assistantMessageId: recoveryRoute.mismatch.id
        };
      }
      if (recoveryRoute.status === 'unverified') {
        this.#store.updateExecutionState(
          execution.executionId,
          'unknown',
          'route_unverified',
          this.#now()
        );
        return unknown('recovery_route_unverified');
      }
      this.#recordReportedModel(execution.executionId, recoveryRoute.matched);
      if (candidate.state === 'interrupted') {
        const reason = record(candidate.event.data)?.reason;
        if (reason !== 'user' || !interrupted || !interruptAcknowledged) {
          return unknown('recovery_interrupt_unverified');
        }
        return {
          kind: 'resolved',
          state: 'interrupted',
          reasonCode: 'recovery_cancelled',
          interruptRequested: true,
          interruptAcknowledged: true,
          nativeTerminal: 'interrupted',
          wakeUsed: !port.originalProcessAvailable
        };
      }
      const finalAssistant = recoveryAssistants[recoveryAssistants.length - 1];
      const terminalFacts = {
        interruptRequested: interrupted,
        interruptAcknowledged,
        nativeTerminal: candidate.state,
        wakeUsed: !port.originalProcessAvailable,
        ...(finalAssistant === undefined ? {} : { assistantMessageId: finalAssistant.id })
      };
      if (candidate.state === 'succeeded') {
        if (finalAssistant === undefined) {
          return unknown('recovery_terminal_without_assistant');
        }
        if (this.#failed(finalAssistant)) {
          return {
            kind: 'resolved',
            state: 'failed',
            reasonCode: 'recovery_native_aborted',
            ...terminalFacts
          };
        }
        return {
          kind: 'resolved',
          state: 'succeeded',
          reasonCode: 'recovery_native_succeeded',
          ...terminalFacts
        };
      }
      if (candidate.state === 'failed') {
        return {
          kind: 'resolved',
          state: 'failed',
          reasonCode: 'recovery_native_failed',
          ...terminalFacts
        };
      }
      return unknown(wakeFailure ?? 'recovery_terminal_not_observed');
    } finally {
      cleanupStarted = true;
      if (deadlineTimer !== undefined) {
        clearTimeout(deadlineTimer);
        deadlineTimer = undefined;
      }
      if (abortListener !== undefined) {
        controller.signal.removeEventListener('abort', abortListener);
        abortListener = undefined;
      }
      await stopPump();
    }
  }

  async #readInputWindow(
    port: NativeExecutionPort,
    inputId: string
  ): Promise<InputWindowResult> {
    let input: NativeSessionMessage;
    try {
      input = await port.getMessage(inputId);
    } catch {
      return { complete: false, reasonCode: 'window_input_unavailable' };
    }
    if (input.id !== inputId || input.type !== 'user') {
      return { complete: false, reasonCode: 'window_input_unverified' };
    }
    const candidates: NativeSessionMessage[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let found = false;
    let hasNextUser = false;
    let seenMessages = 0;
    for (let pageCount = 0; pageCount < WINDOW_MAX_PAGES; pageCount += 1) {
      let page: import('./adapters/opencode/protocol.js').NativeMessagesPage;
      try {
        page = await port.listMessagesPage({
          order: 'desc',
          limit: 100,
          ...(cursor === undefined ? {} : { cursor })
        });
      } catch {
        return { complete: false, reasonCode: 'window_read_failed' };
      }
      if (page.messages.length === 0) break;
      for (const message of page.messages) {
        seenMessages += 1;
        if (seenMessages > WINDOW_MAX_MESSAGES) {
          return { complete: false, reasonCode: 'window_limit_reached' };
        }
        if (message.id === input.id) {
          found = true;
          break;
        }
        if (message.type === 'user') {
          // A newer user starts the next turn. Drop all candidates seen after
          // it; only assistants between that user and the original input
          // belong to this turn.
          hasNextUser = true;
          candidates.length = 0;
          continue;
        }
        if (message.type === 'assistant') candidates.push(message);
      }
      if (found) break;
      const next = page.cursor.next;
      if (next === undefined || next === null) break;
      if (next === cursor || seenCursors.has(next)) {
        return { complete: false, reasonCode: 'window_cursor_stalled' };
      }
      seenCursors.add(next);
      cursor = next;
    }
    if (!found) return { complete: false, reasonCode: 'window_input_not_found' };
    // candidates were collected newest-to-oldest; restore Native order.
    return {
      complete: true,
      input,
      assistants: candidates.reverse(),
      hasNextUser
    };
  }

  #classifyAssistantRoute(
    execution: RuntimeExecutionRow,
    message: NativeSessionMessage
  ): RouteStatus {
    const preparation =
      execution.preparationId === undefined
        ? undefined
        : this.#store.getPreparation(execution.preparationId);
    const model = message.model;
    if (!preparation || !model) return 'unverified';
    const alias = preparationProviderId(preparation);
    if (model.providerID !== alias || model.id !== execution.requestedModel.modelId) {
      return 'mismatch';
    }
    const adapterKind = this.#store.getInstallation(execution.runtimeId)?.kind;
    const variantOptional = adapterKind === 'claude' || adapterKind === 'pi';
    if (
      execution.requestedModel.variant !== undefined &&
      model.variant === undefined &&
      !variantOptional
    ) {
      return 'unverified';
    }
    if (
      model.variant !== undefined &&
      !nativeVariantMatches(model.variant, execution.requestedModel.variant)
    ) {
      return 'mismatch';
    }
    return 'matched';
  }

  #classifyWindowRoutes(
    execution: RuntimeExecutionRow,
    assistants: readonly NativeSessionMessage[]
  ): {
    readonly status: RouteStatus;
    readonly matched: readonly NativeSessionMessage[];
    readonly mismatch?: NativeSessionMessage;
    readonly unverified: boolean;
  } {
    const matched: NativeSessionMessage[] = [];
    let unverified = false;
    for (const message of assistants) {
      const status = this.#classifyAssistantRoute(execution, message);
      if (status === 'mismatch') {
        return { status: 'mismatch', matched, mismatch: message, unverified };
      }
      if (status === 'unverified') {
        unverified = true;
      } else {
        matched.push(message);
      }
    }
    return {
      status: unverified ? 'unverified' : 'matched',
      matched,
      unverified
    };
  }

  #recordReportedModel(executionId: string, matched: readonly NativeSessionMessage[]): void {
    const execution = this.#store.getExecution(executionId);
    if (!execution || execution.reportedModel !== undefined) return;
    const message = matched[0];
    if (!message?.model || message.modelSource === 'configured') return;
    this.#store.updateExecutionReportedModel(
      executionId,
      {
        providerId: execution.requestedModel.providerId,
        modelId: message.model.id,
        ...(message.model.variant === undefined
          ? {}
          : { variant: message.model.variant })
      },
      this.#now()
    );
  }

  #failRouteMismatch(executionId: string, message: NativeSessionMessage): void {
    const execution = this.#store.getExecution(executionId);
    const preparation =
      execution?.preparationId === undefined
        ? undefined
        : this.#store.getPreparation(execution.preparationId);
    const alias = preparation === undefined
      ? undefined
      : preparationProviderId(preparation);
    if (execution?.nativeSessionId !== undefined) {
      this.#store.updateSessionState(execution.nativeSessionId, 'route_mismatch');
    }
    this.#finish(executionId, 'failed', 'route_mismatch', {
      outcome: 'failed',
      reason: 'route_mismatch',
      assistantMessageId: message.id,
      observedModel: {
        providerMatched:
          alias === undefined || message.model === undefined
            ? null
            : message.model.providerID === alias,
        modelId: message.model?.id ?? null,
        ...(message.model?.variant === undefined
          ? {}
          : { variant: message.model.variant })
      }
    });
  }

  async moveSession(
    reference: NativeSessionRef,
    directory: string
  ): Promise<NativeSessionMoveResult> {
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
    return {
      runtimeId: moved.runtimeId,
      sessionId: moved.nativeSessionId,
      directory: moved.directory
    };
  }

  async moveSessionForAttempt(
    reference: NativeSessionRef,
    directory: string,
    attemptId: string
  ): Promise<RuntimeSessionMoveSubmission> {
    assertUuid(reference.runtimeId, 'nativeSessionRef.runtimeId');
    assertUuid(attemptId, 'attemptId');
    if (typeof reference.sessionId !== 'string' || reference.sessionId.trim() === '') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'nativeSessionRef.sessionId' must be a non-empty string.",
        'invalid_request'
      );
    }
    const row = this.#store.getSession(reference.sessionId);
    if (!row || row.runtimeId !== reference.runtimeId) {
      return { status: 'refused', reasonCode: 'session_not_found' };
    }
    let target: string;
    try {
      target = accessibleWorkspace(directory);
    } catch {
      return { status: 'refused', reasonCode: 'target_unavailable' };
    }
    const active = this.#store.getActiveExecutionBySession(reference.sessionId);
    try {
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
    } catch (error) {
      return {
        status: 'refused',
        reasonCode:
          error instanceof RuntimeModuleError
            ? error.reasonCode ?? 'execution_move_denied'
            : 'execution_move_denied'
      };
    }
    if (active !== undefined) {
      return { status: 'refused', reasonCode: 'session_busy' };
    }
    if (this.#nativeSessions.moveSessionForAttempt === undefined) {
      return { status: 'refused', reasonCode: 'session_move_unsupported' };
    }
    try {
      return await this.#nativeSessions.moveSessionForAttempt(
        reference.sessionId,
        target,
        attemptId
      );
    } catch (error) {
      if (error instanceof RuntimeModuleError) {
        return {
          status: 'refused',
          reasonCode: error.reasonCode ?? 'session_move_failed'
        };
      }
      return { status: 'unresolved', reasonCode: 'session_move_unknown' };
    }
  }

  async verifySessionMove(
    request: RuntimeSessionMoveVerificationRequest
  ): Promise<RuntimeSessionMoveVerification> {
    const reference = request.reference;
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
    if (this.#nativeSessions.verifyMove === undefined) {
      return { status: 'rejected', reasonCode: 'session_move_unsupported' };
    }
    return this.#nativeSessions.verifyMove(request);
  }

  #recordReceipt(
    operationId: string,
    executionId: string,
    status: 'accepted' | 'busy' | 'rejected' | 'unknown',
    reasonCode?: string,
    nativeSessionId?: string
  ): ExecutionStartReceipt {
    const execution = this.#execution(executionId);
    const receipt = this.#receipt(operationId, status, {
      executionId,
      ...(reasonCode === undefined ? {} : { reasonCode }),
      ...(nativeSessionId === undefined
        ? {}
        : {
            nativeSessionRef: {
              runtimeId: execution.runtimeId,
              sessionId: nativeSessionId
            }
          })
    });
    this.#store.setOperationReceipt(
      operationId,
      status,
      JSON.stringify(receipt),
      this.#now()
    );
    this.#store.setOperationStatus(
      operationId,
      isTerminal(execution.state) ? execution.state : status,
      this.#now()
    );
    return receipt;
  }

  async #dispatch(
    executionId: string,
    request: RuntimeExecutionRequest,
    text: string
  ): Promise<void> {
    if (request.input.images !== undefined && request.input.images.length > 0) {
      const kind = this.#store.getInstallation(request.runtimeId)?.kind;
      if (kind !== 'pi') {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The selected runtime does not support image input.',
          'image_input_unsupported'
        );
      }
    }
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
      this.#recordReceipt(request.operationId, executionId, 'rejected', 'runtime_closed');
      this.#store.releaseExecutionClaim(executionId, this.#now());
      return;
    }
    if (isTerminal(execution.state) || execution.interruptStatus === 'requested') {
      this.#finishIfActive(executionId, 'interrupted', 'interrupted_before_dispatch');
      this.#recordReceipt(
        request.operationId,
        executionId,
        'rejected',
        'interrupted_before_dispatch'
      );
      this.#store.releaseExecutionClaim(executionId, this.#now());
      return;
    }

    const existingSessionId = request.nativeSessionRef?.sessionId;
    let session: RuntimeNativeSession;
    if (existingSessionId !== undefined) {
      const rebind = await this.#rebindOwnedSession(
        executionId,
        preparation,
        request,
        workspaceDirectory
      );
      if (rebind.kind === 'interrupted') {
        this.#finishIfActive(executionId, 'interrupted', 'interrupted_before_dispatch');
        this.#recordReceipt(
          request.operationId,
          executionId,
          'rejected',
          'interrupted_before_dispatch'
        );
        this.#store.releaseExecutionClaim(executionId, this.#now());
        return;
      }
      session = rebind.session;
    } else {
      session = await this.#nativeSessions.createSession({
        preparationId: preparation.preparationId,
        title: `workbench-${scopeId.slice(0, 8)}`
      });
    }

    execution = this.#execution(executionId);
    if (this.#closing) {
      this.#recordReceipt(
        request.operationId,
        executionId,
        'rejected',
        'runtime_closed',
        session.nativeSessionId
      );
      this.#store.releaseExecutionClaim(executionId, this.#now());
      return;
    }
    if (isTerminal(execution.state) || execution.interruptStatus === 'requested') {
      this.#finishIfActive(executionId, 'interrupted', 'interrupted_before_dispatch');
      this.#recordReceipt(
        request.operationId,
        executionId,
        'rejected',
        'interrupted_before_dispatch',
        session.nativeSessionId
      );
      this.#store.releaseExecutionClaim(executionId, this.#now());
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
    const firstPage = await port.listMessagesPage({ order: 'desc', limit: 1 });
    const baselineMessageId = firstPage.messages[0]?.id;
    const now = this.#now();
    const priorBoundary = this.#store.latestDurableEventForSession(session.nativeSessionId);
    this.#store.setExecutionBaseline(
      executionId,
      baselineMessageId,
      priorBoundary?.aggregateId,
      priorBoundary?.seq,
      now
    );
    const nativeInputId = `msg_${ascendingId()}`;
    this.#store.updateExecutionInput(executionId, nativeInputId, baselineMessageId, now);

    let settleResolve: (receipt: ExecutionStartReceipt) => void = () => undefined;
    const accepted = new Promise<ExecutionStartReceipt>((resolve) => {
      settleResolve = resolve;
    });
    let settled = false;
    const settle = (receipt: ExecutionStartReceipt): void => {
      if (settled) return;
      settled = true;
      settleResolve(receipt);
    };
    const turn = this.#run(
      executionId,
      request.operationId,
      port,
      text,
      request.input.images ?? [],
      nativeInputId,
      Date.parse(now),
      settle
    );
    this.#turns.set(executionId, turn);
    void turn
      .catch(() => {
        if (!settled) {
          this.#store.updateExecutionState(
            executionId,
            'unknown',
            'event_stream_failed',
            this.#now()
          );
          settle(
            this.#recordReceipt(
              request.operationId,
              executionId,
              'unknown',
              'event_stream_failed',
              port.nativeSessionId
            )
          );
        }
      })
      .finally(() => {
        if (this.#turns.get(executionId) === turn) this.#turns.delete(executionId);
      });
    await accepted;
  }

  async #rebindOwnedSession(
    executionId: string,
    preparation: RuntimePreparation,
    request: RuntimeExecutionRequest,
    workspaceDirectory: string
  ): Promise<
    | { readonly kind: 'session'; readonly session: RuntimeNativeSession }
    | { readonly kind: 'interrupted' }
  > {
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
    if (this.#dispatchInterrupted(executionId)) return { kind: 'interrupted' };
    let native: NativeSessionInfo;
    try {
      native = await port.readSession();
    } catch (error) {
      const status =
        error instanceof OpenCodeApiError
          ? error.status
          : typeof (error as { readonly status?: unknown }).status === 'number'
            ? (error as { readonly status: number }).status
            : undefined;
      let canSettle = false;
      if (isExactSessionNotFound(error, sessionId)) {
        try {
          canSettle = await this.#canSettleSessionResumeNotFound({
            executionId,
            request,
            preparation,
            owned,
            workspaceDirectory,
            port
          });
        } catch {
          canSettle = false;
        }
      }
      if (
        canSettle &&
        (this.#closing ||
          this.#dispatchInterrupted(executionId) ||
          port.originalProcessCurrent?.() !== true)
      ) {
        canSettle = false;
      }
      if (canSettle) {
        const receipt = this.#receipt(request.operationId, 'rejected', {
          executionId,
          reasonCode: 'session_resume_not_found',
          nativeSessionRef: { runtimeId: owned.runtimeId, sessionId }
        });
        let settled = false;
        try {
          settled = this.#store.settlePrePromptSessionMissing({
            executionId,
            operationId: request.operationId,
            runtimeId: owned.runtimeId,
            scopeId: owned.scopeId,
            nativeSessionId: sessionId,
            workspaceDirectory,
            expectedSessionPreparationId: owned.preparationId,
            expectedSessionSnapshotHash: owned.snapshotHash,
            expectedSessionAuthSource: owned.authSource,
            receipt: receipt as unknown as Readonly<Record<string, unknown>>,
            now: this.#now()
          });
        } catch {
          settled = false;
        }
        if (settled) {
          throw new SessionResumeNotFoundSettled({
            runtimeId: owned.runtimeId,
            sessionId
          });
        }
      }
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The owned native Session identity could not be read.',
        status === 404 ? 'session_reconcile_not_found' : 'session_reconcile_failed'
      );
    }
    if (this.#dispatchInterrupted(executionId)) return { kind: 'interrupted' };
    const metadata = native.metadata ?? {};
    if (
      metadata.owner !== 'workbench' ||
      metadata.scopeId !== owned.scopeId ||
      metadata.preparationId !== owned.preparationId ||
      metadata.snapshotHash !== owned.snapshotHash ||
      native.location.directory !== workspaceDirectory ||
      native.title !== owned.title ||
      native.agent !== owned.agentId ||
      native.model?.providerID !==
        (owned.authSource === 'native_current'
          ? owned.model.providerId
          : providerAliasFor(owned.snapshotHash)) ||
      native.model?.id !== owned.model.modelId ||
      !nativeVariantMatches(native.model?.variant, owned.model.variant)
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session did not match its recorded owner, scope, directory and route.',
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
    if (owned.state !== 'ready') this.#store.updateSessionState(sessionId, 'ready');
    const needsRebind =
      owned.snapshotHash !== preparation.snapshotHash ||
      owned.model.providerId !== preparation.model.providerId ||
      owned.model.modelId !== preparation.model.modelId ||
      owned.model.variant !== preparation.model.variant ||
      owned.agentId !== preparation.agentId;
    if (needsRebind) {
      if (this.#dispatchInterrupted(executionId)) return { kind: 'interrupted' };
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
      const alias = preparationProviderId(preparation);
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
      kind: 'session',
      session: {
        nativeSessionId: owned.nativeSessionId,
        authSource:
          preparation.authSource === 'native_current'
            ? 'native_current'
            : 'workbench_credential',
        runtimeId: owned.runtimeId,
        scopeId: owned.scopeId,
        snapshotHash: preparation.snapshotHash,
        directory: workspaceDirectory,
        model: preparation.model,
        agentId: preparation.agentId,
        title: owned.title,
        createdAt: owned.createdAt,
        status: 'ready'
      }
    };
  }

  async #canSettleSessionResumeNotFound(input: {
    readonly executionId: string;
    readonly request: RuntimeExecutionRequest;
    readonly preparation: RuntimePreparation;
    readonly owned: RuntimeSessionRow;
    readonly workspaceDirectory: string;
    readonly port: NativeExecutionPort;
  }): Promise<boolean> {
    if (this.#closing || this.#dispatchInterrupted(input.executionId)) return false;
    if (input.port.info === undefined) return false;
    let info: { readonly version: string; readonly pid: number };
    try {
      info = await input.port.info();
    } catch {
      return false;
    }
    if (info.version.replace(/^v/, '') !== '2.2.7') return false;
    if (this.#closing || this.#dispatchInterrupted(input.executionId)) return false;
    if (input.port.originalProcessCurrent?.() !== true) return false;
    const installation = this.#store.getInstallation(input.request.runtimeId);
    if (installation?.kind !== 'opencode') return false;
    if (
      input.owned.authSource === undefined ||
      input.preparation.runtimeId !== input.request.runtimeId ||
      input.preparation.scopeId !== input.owned.scopeId ||
      input.preparation.workspaceDirectory !== input.workspaceDirectory
    ) {
      return false;
    }
    const oldPreparation = this.#store.getPreparation(input.owned.preparationId);
    const newPreparation = this.#store.getPreparation(input.preparation.preparationId);
    if (oldPreparation === undefined || newPreparation === undefined) return false;
    if (
      oldPreparation.authSource !== input.owned.authSource ||
      newPreparation.authSource !== input.owned.authSource ||
      oldPreparation.runtimeId !== input.owned.runtimeId ||
      oldPreparation.scopeId !== input.owned.scopeId ||
      newPreparation.runtimeId !== input.request.runtimeId ||
      newPreparation.scopeId !== input.owned.scopeId
    ) {
      return false;
    }
    const oldProcess = this.#store.getProcess(oldPreparation.processId);
    const newProcess = this.#store.getProcess(newPreparation.processId);
    if (oldProcess === undefined || newProcess === undefined) return false;
    return (
      oldProcess.runtimeId === input.owned.runtimeId &&
      oldProcess.scopeId === input.owned.scopeId &&
      newProcess.runtimeId === input.request.runtimeId &&
      newProcess.scopeId === input.owned.scopeId &&
      oldProcess.dataDir === newProcess.dataDir
    );
  }

  #dispatchInterrupted(executionId: string): boolean {
    const current = this.#store.getExecution(executionId);
    return (
      current === undefined ||
      isTerminal(current.state) ||
      current.interruptStatus === 'requested'
    );
  }

  async #run(
    executionId: string,
    operationId: string,
    port: NativeExecutionPort,
    text: string,
    images: readonly { readonly mimeType: 'image/png'; readonly data: Uint8Array }[],
    nativeInputId: string,
    baselineMs: number,
    settle: (receipt: ExecutionStartReceipt) => void
  ): Promise<void> {
    const controller = new AbortController();
    this.#controllers.set(executionId, controller);
    this.#activePorts.set(executionId, port);
    const run: RunState = {
      streamEnded: false,
      validatedAssistantIds: new Set(),
      toolNames: new Map(),
      toolStarted: new Set()
    };
    let settled = false;
    const settleOnce = (receipt: ExecutionStartReceipt): void => {
      if (settled) return;
      settled = true;
      settle(receipt);
    };
    const rejectOrUnknown = (
      status: 'rejected' | 'unknown',
      reasonCode: string
    ): ExecutionStartReceipt => {
      const receipt = this.#recordReceipt(
        operationId,
        executionId,
        status,
        reasonCode,
        port.nativeSessionId
      );
      if (status === 'rejected') {
        this.#store.releaseExecutionClaim(executionId, this.#now());
      }
      settleOnce(receipt);
      return receipt;
    };

    try {
      let execution = this.#execution(executionId);
      if (this.#closing) {
        rejectOrUnknown('rejected', 'runtime_closed');
        return;
      }
      if (isTerminal(execution.state) || execution.interruptStatus === 'requested') {
        this.#finishIfActive(executionId, 'interrupted', 'interrupted_before_dispatch');
        rejectOrUnknown('rejected', 'interrupted_before_dispatch');
        return;
      }

      let connectedResolve: () => void = () => undefined;
      const connected = new Promise<void>((resolve) => {
        connectedResolve = resolve;
      });
      const iterator = port.subscribe({
        signal: controller.signal,
        onConnected: connectedResolve
      });
      const pump = this.#pump(executionId, port, iterator, baselineMs, run, controller);
      const readiness = await Promise.race([
        connected.then(() => 'connected' as const),
        pump.then(() => 'ended' as const),
        new Promise<'timeout'>((resolve) => {
          setTimeout(() => resolve('timeout'), this.#streamReadyTimeoutMs);
        })
      ]);
      if (readiness !== 'connected') {
        if (!isTerminal(this.#execution(executionId).state)) {
          this.#store.updateExecutionState(
            executionId,
            'unknown',
            readiness === 'timeout' ? 'event_stream_not_ready' : 'event_stream_unavailable',
            this.#now()
          );
        }
        rejectOrUnknown(
          'unknown',
          readiness === 'timeout' ? 'event_stream_not_ready' : 'event_stream_unavailable'
        );
        controller.abort();
        await pump.catch(() => undefined);
        return;
      }

      execution = this.#execution(executionId);
      if (this.#closing) {
        rejectOrUnknown('rejected', 'runtime_closed');
        controller.abort();
        await pump.catch(() => undefined);
        return;
      }
      if (run.streamEnded) {
        rejectOrUnknown('unknown', 'event_stream_ended');
        controller.abort();
        await pump.catch(() => undefined);
        return;
      }
      if (isTerminal(execution.state) || execution.interruptStatus === 'requested') {
        this.#finishIfActive(executionId, 'interrupted', 'interrupted_before_dispatch');
        rejectOrUnknown('rejected', 'interrupted_before_dispatch');
        controller.abort();
        await pump.catch(() => undefined);
        return;
      }

      this.#store.appendExecutionEvent({
        executionId,
        kind: 'status',
        data: {
          phase: 'connected',
          inputMessageId: nativeInputId,
          sessionID: port.nativeSessionId
        },
        occurredAt: this.#now(),
        nativeEventId: `local:connected:${nativeInputId}`
      });
      const sessionBoundary = this.#store.latestDurableEventForSession(port.nativeSessionId);
      this.#store.setExecutionBaseline(
        executionId,
        this.#execution(executionId).baselineMessageId,
        sessionBoundary?.aggregateId,
        sessionBoundary?.seq,
        this.#now()
      );

      this.#prompting.add(executionId);
      let promptStatus: 'accepted' | 'rejected' | 'unknown' = 'unknown';
      try {
        const result = await port.prompt({
          messageId: nativeInputId,
          text,
          ...(images.length === 0 ? {} : { images }),
          delivery: 'queue',
          signal: controller.signal
        });
        if (this.#closing) {
          rejectOrUnknown('rejected', 'runtime_closed');
          controller.abort();
          await pump.catch(() => undefined);
          return;
        }
        if (result.id !== nativeInputId || result.sessionID !== port.nativeSessionId) {
          this.#store.updateExecutionState(
            executionId,
            'unknown',
            'prompt_identity_mismatch',
            this.#now()
          );
          rejectOrUnknown('unknown', 'prompt_identity_mismatch');
          controller.abort();
          await pump.catch(() => undefined);
          return;
        }
        const current = this.#execution(executionId);
        if (this.#isActive(executionId) && current.state !== 'running') {
          this.#store.updateExecutionState(
            executionId,
            'waiting',
            'native_inbox_accepted',
            this.#now()
          );
        }
        if (this.#isActive(executionId)) {
          this.#store.appendExecutionEvent({
            executionId,
            kind: 'status',
            data: {
              phase: 'prompt.accepted',
              inputMessageId: nativeInputId,
              sessionID: port.nativeSessionId,
              delivery: 'queue'
            },
            occurredAt: this.#now(),
            nativeEventId: `local:prompt-accepted:${nativeInputId}`
          });
        }
        const receipt = this.#recordReceipt(
          operationId,
          executionId,
          'accepted',
          undefined,
          port.nativeSessionId
        );
        promptStatus = 'accepted';
        settleOnce(receipt);
      } catch (error) {
        const current = this.#execution(executionId);
        const nativeReason =
          error instanceof RuntimeModuleError ? error.reasonCode : undefined;
        const definiteRejection =
          (error instanceof OpenCodeApiError &&
            error.status >= 400 &&
            error.status < 500) ||
          nativeReason === 'pi_image_unsupported';
        if (current.interruptStatus === 'requested' && definiteRejection) {
          this.#finishIfActive(executionId, 'interrupted', 'interrupted_before_dispatch');
          promptStatus = 'rejected';
          rejectOrUnknown('rejected', 'interrupted_before_dispatch');
        } else if (definiteRejection) {
          const reasonCode =
            nativeReason ??
            (error instanceof OpenCodeApiError
              ? `prompt_rejected_${error.status}`
              : 'prompt_rejected');
          this.#finishIfActive(executionId, 'failed', reasonCode, {
            outcome: 'failed',
            reason: reasonCode
          });
          promptStatus = 'rejected';
          rejectOrUnknown('rejected', reasonCode);
        } else {
          this.#store.updateExecutionState(
            executionId,
            'unknown',
            'prompt_dispatch_unknown',
            this.#now()
          );
          promptStatus = 'unknown';
          rejectOrUnknown('unknown', 'prompt_dispatch_unknown');
        }
        controller.abort();
        await pump.catch(() => undefined);
        return;
      } finally {
        this.#prompting.delete(executionId);
      }

      if (promptStatus === 'accepted') {
        const current = this.#execution(executionId);
        const ownsCurrentInput =
          current.nativeInputId === nativeInputId &&
          (this.#isActive(executionId) || current.state === 'unknown') &&
          current.claimActive === true;
        if (current.interruptStatus === 'requested' && ownsCurrentInput) {
          await this.#issueInterrupt(executionId, port);
        }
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
      rejectOrUnknown('unknown', 'event_stream_failed');
    } finally {
      controller.abort();
      this.#prompting.delete(executionId);
      this.#controllers.delete(executionId);
      if (this.#activePorts.get(executionId) === port) {
        this.#activePorts.delete(executionId);
      }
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
        const terminal = await this.#handleEvent(
          executionId,
          port,
          event,
          baselineMs,
          run
        );
        if (terminal) break;
      }
      if (!controller.signal.aborted) {
        run.streamEnded = true;
        const current = this.#execution(executionId);
        if (
          !isTerminal(current.state) &&
          !(current.state === 'unknown' && current.reasonCode === 'route_unverified')
        ) {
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

  #startedBoundaryValid(
    executionId: string,
    event: import('./adapters/opencode/protocol.js').NativeEvent
  ): boolean {
    const durable = event.durable;
    if (
      durable === undefined ||
      typeof durable.aggregateID !== 'string' ||
      typeof durable.seq !== 'number'
    ) {
      return false;
    }
    const execution = this.#execution(executionId);
    if (
      execution.baselineDurableAggregateId !== undefined &&
      execution.baselineDurableAggregateId !== durable.aggregateID
    ) {
      return false;
    }
    if (
      execution.baselineDurableSeq !== undefined &&
      durable.seq <= execution.baselineDurableSeq
    ) {
      return false;
    }
    const latest = this.#store.latestDurableEvent(executionId);
    return !(
      latest !== undefined &&
      latest.aggregateId === durable.aggregateID &&
      durable.seq <= latest.seq
    );
  }

  #terminalBoundaryValid(
    executionId: string,
    event: import('./adapters/opencode/protocol.js').NativeEvent
  ): boolean {
    const durable = event.durable;
    if (
      durable === undefined ||
      typeof durable.aggregateID !== 'string' ||
      typeof durable.seq !== 'number'
    ) {
      return false;
    }
    const execution = this.#execution(executionId);
    // A terminal is valid only after this turn's own durable started event.
    // The dispatch baseline alone can belong to an older turn.
    return (
      execution.startedDurableAggregateId !== undefined &&
      execution.startedDurableSeq !== undefined &&
      execution.startedDurableAggregateId === durable.aggregateID &&
      durable.seq > execution.startedDurableSeq
    );
  }

  async #handleEvent(
    executionId: string,
    port: NativeExecutionPort,
    event: import('./adapters/opencode/protocol.js').NativeEvent,
    baselineMs: number,
    run: RunState
  ): Promise<boolean> {
    const type = event.type;
    if (type === 'server.connected' || type === 'server.heartbeat') return false;
    let data = event.data ?? {};
    const sessionID = data.sessionID;
    if (type.startsWith('session.') || type.startsWith('permission.')) {
      if (typeof sessionID !== 'string' || sessionID !== port.nativeSessionId) return false;
    }
    const created = typeof event.created === 'number' ? event.created : Date.now();
    if (Number.isFinite(baselineMs) && created < baselineMs) return false;
    if (isTerminal(this.#execution(executionId).state)) return true;
    const now = new Date(created).toISOString();

    if (type === 'session.execution.succeeded') {
      if (!this.#terminalBoundaryValid(executionId, event)) return false;
      if (!(await this.#finalRouteCheck(executionId, port))) return true;
      const safe = projectValue({ outcome: 'succeeded' });
      this.#finish(
        executionId,
        'succeeded',
        'native_succeeded',
        record(safe) ?? { outcome: 'succeeded' },
        event
      );
      return true;
    }
    if (type === 'session.execution.failed') {
      if (!this.#terminalBoundaryValid(executionId, event)) return false;
      if (!(await this.#finalRouteCheck(executionId, port))) return true;
      const safe = projectValue({
        outcome: 'failed',
        ...(data.error === undefined ? {} : { error: data.error })
      });
      this.#finish(
        executionId,
        'failed',
        'native_failed',
        record(safe) ?? { outcome: 'failed' },
        event
      );
      return true;
    }
    if (type === 'session.execution.interrupted') {
      if (!this.#terminalBoundaryValid(executionId, event)) return false;
      if (data.reason === 'shutdown') {
        this.#store.updateExecutionState(
          executionId,
          'unknown',
          'native_shutdown_interrupted',
          this.#now()
        );
        return true;
      }
      if (!(await this.#finalRouteCheck(executionId, port))) return true;
      const safe = projectValue({
        outcome: 'interrupted',
        ...(typeof data.reason === 'string' ? { reason: data.reason } : {})
      });
      this.#finish(
        executionId,
        'interrupted',
        'native_interrupted',
        record(safe) ?? { outcome: 'interrupted' },
        event
      );
      return true;
    }

    if (type === 'session.execution.started') {
      if (!this.#startedBoundaryValid(executionId, event)) return false;
      if (
        event.durable?.aggregateID !== undefined &&
        event.durable?.seq !== undefined
      ) {
        this.#store.setExecutionStarted(
          executionId,
          event.durable.aggregateID,
          event.durable.seq,
          this.#now()
        );
      }
      const appended = this.#store.appendExecutionEvent({
        executionId,
        kind: 'status',
        data: { phase: 'running' },
        occurredAt: now,
        ...(event.id === undefined ? {} : { nativeEventId: event.id }),
        ...(event.durable?.aggregateID === undefined
          ? {}
          : { durableAggregateId: event.durable.aggregateID }),
        ...(event.durable?.seq === undefined ? {} : { durableSeq: event.durable.seq })
      });
      if (appended !== undefined && this.#isActive(executionId)) {
        this.#store.updateExecutionState(executionId, 'running', undefined, now);
      }
      return false;
    }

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

    const assistantMessageId = nonEmptyString(data.assistantMessageID);
    const toolCallIdForName = nonEmptyString(data.id);
    if (type === 'session.tool.input.started' && toolCallIdForName !== undefined) {
      const name = nonEmptyString(data.name);
      if (name !== undefined) run.toolNames.set(toolCallIdForName, name);
      run.toolStarted.add(toolCallIdForName);
    } else if (type === 'session.tool.called' && toolCallIdForName !== undefined) {
      const knownName = run.toolNames.get(toolCallIdForName);
      if (nonEmptyString(data.name) === undefined && knownName !== undefined) {
        data = { ...data, name: knownName };
      }
    }
    if (
      assistantMessageId !== undefined &&
      (type === 'session.text.started' ||
        type === 'session.text.delta' ||
        type === 'session.text.ended' ||
        type === 'session.reasoning.started' ||
        type === 'session.reasoning.delta' ||
        type === 'session.reasoning.ended' ||
        type.startsWith('session.tool.'))
    ) {
      const route = await this.#validateAssistantRoute(
        executionId,
        port,
        assistantMessageId,
        run
      );
      if (route === 'mismatch') return true;
    }

    const mapped = this.#mapEvent(type, data, run);
    this.#store.appendExecutionEvent({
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
    return false;
  }

  #mapEvent(
    type: string,
    data: Readonly<Record<string, unknown>>,
    run: RunState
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
            ...(typeof data.delta === 'string' ? { delta: projectText(data.delta) } : {})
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
            ...(typeof data.delta === 'string' ? { delta: projectText(data.delta) } : {})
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
      case 'session.tool.input.started':
        return {
          kind: 'tool.start',
          data: {
            ...(assistantMessageId === undefined ? {} : { assistantMessageId }),
            ...(nonEmptyString(data.id) === undefined ? {} : { toolCallId: nonEmptyString(data.id) }),
            ...(typeof data.name === 'string' ? { name: projectText(data.name) } : {})
          }
        };
      case 'session.tool.called':
        return {
          kind:
            nonEmptyString(data.id) !== undefined && run.toolStarted.has(nonEmptyString(data.id)!)
              ? 'tool.update'
              : 'tool.start',
          data: {
            ...(assistantMessageId === undefined ? {} : { assistantMessageId }),
            ...(nonEmptyString(data.id) === undefined ? {} : { toolCallId: nonEmptyString(data.id) }),
            ...(typeof data.name === 'string' ? { name: projectText(data.name) } : {}),
            ...(data.input === undefined ? {} : { input: projectValue(data.input) }),
            ...(typeof data.executed === 'boolean' ? { executed: data.executed } : {})
          }
        };
      case 'session.tool.progress':
        return {
          kind: 'tool.update',
          data: {
            ...(assistantMessageId === undefined ? {} : { assistantMessageId }),
            ...(nonEmptyString(data.id) === undefined ? {} : { toolCallId: nonEmptyString(data.id) }),
            ...(data.metadata === undefined ? {} : { metadata: projectValue(data.metadata) })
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
            ...(data.content === undefined ? {} : { content: projectValue(data.content) }),
            ...(data.error === undefined ? {} : { error: projectValue(data.error) })
          }
        };
      case 'permission.asked':
        return {
          kind: 'approval',
          data: {
            ...(permissionRequestId === undefined ? {} : { requestId: permissionRequestId }),
            ...(typeof data.action === 'string' ? { action: projectText(data.action) } : {}),
            ...(projectStringList(data.resources) === undefined
              ? {}
              : { resources: projectStringList(data.resources) }),
            ...(typeof data.message === 'string' ? { message: projectText(data.message) } : {}),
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
      case 'session.execution.succeeded':
        return { kind: 'status', data: { phase: 'succeeded' } };
      case 'session.execution.failed':
        return { kind: 'status', data: { phase: 'failed' } };
      case 'session.execution.interrupted':
        return { kind: 'status', data: { phase: 'interrupted' } };
      default:
        return { kind: 'unknown', data: { type } };
    }
  }

  #finalAssistantSnapshot(
    messages: readonly NativeSessionMessage[]
  ): Readonly<Record<string, unknown>> {
    const last = messages[messages.length - 1];
    const tools: Array<Readonly<Record<string, unknown>>> = [];
    let costObserved = false;
    let totalCost = 0;
    const observedTokens = new Set<string>();
    const totalTokens: Record<string, number> = {};
    const observedCache = new Set<string>();
    const totalCache: Record<string, number> = {};
    for (const message of messages) {
      const content = Array.isArray(message.content) ? message.content : [];
      for (const item of content) {
        const value = record(item);
        if (value?.type !== 'tool') continue;
        const state = record(value.state);
        if (tools.length < 64) {
          tools.push({
            id: typeof value.id === 'string' ? value.id : null,
            name: typeof value.name === 'string' ? value.name : null,
            executed: typeof value.executed === 'boolean' ? value.executed : null,
            state: state === undefined ? null : projectValue(state)
          });
        }
      }
      if (typeof message.cost === 'number' && Number.isFinite(message.cost)) {
        costObserved = true;
        totalCost += message.cost;
      }
      const tokens = record(message.tokens);
      if (tokens !== undefined) {
        for (const key of ['input', 'output', 'reasoning'] as const) {
          const value = tokens[key];
          if (typeof value === 'number' && Number.isFinite(value)) {
            observedTokens.add(key);
            totalTokens[key] = (totalTokens[key] ?? 0) + value;
          }
        }
        const cache = record(tokens.cache);
        if (cache !== undefined) {
          for (const key of ['read', 'write'] as const) {
            const value = cache[key];
            if (typeof value === 'number' && Number.isFinite(value)) {
              observedCache.add(key);
              totalCache[key] = (totalCache[key] ?? 0) + value;
            }
          }
        }
      }
    }
    const lastContent = last !== undefined && Array.isArray(last.content) ? last.content : [];
    const text = lastContent
      .filter((item) => record(item)?.type === 'text' && typeof record(item)?.text === 'string')
      .map((item) => String(record(item)!.text))
      .join('');
    const tokens = observedTokens.size === 0 && observedCache.size === 0
      ? undefined
      : {
          ...(observedTokens.has('input') ? { input: totalTokens.input } : {}),
          ...(observedTokens.has('output') ? { output: totalTokens.output } : {}),
          ...(observedTokens.has('reasoning') ? { reasoning: totalTokens.reasoning } : {}),
          ...(observedCache.has('read') ? { cacheRead: totalCache.read } : {}),
          ...(observedCache.has('write') ? { cacheWrite: totalCache.write } : {})
        };
    return {
      assistantMessageId: last?.id ?? null,
      assistantMessageIds: projectValue(messages.map((message) => message.id)),
      finalText: projectText(text),
      toolCalls: projectValue(tools),
      usage: projectValue({
        ...(tokens === undefined ? {} : { tokens }),
        ...(costObserved ? { cost: totalCost } : {}),
        time: last?.time ?? null
      })
    };
  }

  async #finalRouteCheck(executionId: string, port: NativeExecutionPort): Promise<boolean> {
    const execution = this.#store.getExecution(executionId);
    if (!execution || execution.nativeInputId === undefined) return true;
    const unknown = (reasonCode: string): false => {
      if (!isTerminal(this.#execution(executionId).state)) {
        this.#store.updateExecutionState(
          executionId,
          'unknown',
          reasonCode,
          this.#now()
        );
      }
      return false;
    };
    let window: InputWindowResult;
    try {
      window = await this.#readInputWindow(port, execution.nativeInputId);
    } catch {
      return unknown('window_unverified');
    }
    if (!window.complete) return unknown('window_unverified');
    if (window.hasNextUser && window.assistants.length === 0) {
      return unknown('window_superseded_by_next_user');
    }
    const route = this.#classifyWindowRoutes(execution, window.assistants);
    if (route.status === 'mismatch' && route.mismatch !== undefined) {
      this.#failRouteMismatch(executionId, route.mismatch);
      return false;
    }
    if (route.status === 'unverified') return unknown('route_unverified');
    this.#recordReportedModel(executionId, route.matched);
    return true;
  }

  async #validateAssistantRoute(
    executionId: string,
    port: NativeExecutionPort,
    messageOrId: NativeSessionMessage | string,
    run?: RunState
  ): Promise<'matched' | 'unverified' | 'mismatch'> {
    let message: NativeSessionMessage;
    if (typeof messageOrId === 'string') {
      if (run?.validatedAssistantIds.has(messageOrId) === true) return 'matched';
      try {
        message = await port.getMessage(messageOrId);
      } catch {
        return 'unverified';
      }
    } else {
      message = messageOrId;
    }
    const execution = this.#store.getExecution(executionId);
    if (!execution) return 'unverified';
    const status = this.#classifyAssistantRoute(execution, message);
    if (status === 'mismatch') {
      this.#failRouteMismatch(executionId, message);
      return 'mismatch';
    }
    if (status === 'unverified') return 'unverified';
    run?.validatedAssistantIds.add(message.id);
    this.#recordReportedModel(executionId, [message]);
    return 'matched';
  }

  async #issueInterrupt(executionId: string, port: NativeExecutionPort): Promise<void> {
    const execution = this.#execution(executionId);
    if (isTerminal(execution.state) || execution.interruptOperationId === undefined) return;
    if (!this.#ownsExecutionClaim(executionId)) return;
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
    data: Readonly<Record<string, unknown>>,
    nativeEvent?: { readonly id?: string; readonly durable?: { readonly aggregateID?: string; readonly seq?: number } }
  ): boolean {
    const now = this.#now();
    const changed = this.#store.finishExecution(executionId, state, reasonCode, now);
    if (!changed) return false;
    const projected = record(projectValue(data)) ?? { outcome: state };
    this.#store.appendExecutionEvent({
      executionId,
      kind: 'terminal',
      data: projected,
      occurredAt: now,
      ...(nativeEvent?.id === undefined ? {} : { nativeEventId: nativeEvent.id }),
      ...(nativeEvent?.durable?.aggregateID === undefined
        ? {}
        : { durableAggregateId: nativeEvent.durable.aggregateID }),
      ...(nativeEvent?.durable?.seq === undefined
        ? {}
        : { durableSeq: nativeEvent.durable.seq })
    });
    const execution = this.#store.getExecution(executionId);
    if (execution !== undefined) {
      this.#store.setOperationStatus(execution.operationId, state, now);
    }
    this.#controllers.get(executionId)?.abort();
    this.#ownedExecutions.delete(executionId);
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

  #turnSnapshotOwnershipCurrent(
    execution: RuntimeExecutionRow,
    preparationId: string,
    nativeSessionId: string,
    nativeInputId: string,
    workspaceDirectory: string
  ): boolean {
    if (this.#closing) return false;
    const current = this.#store.getExecution(execution.executionId);
    const session = this.#store.getSession(nativeSessionId);
    const preparation = this.#store.getPreparation(preparationId);
    return (
      current !== undefined &&
      current.state === execution.state &&
      current.nativeSessionId === nativeSessionId &&
      current.nativeInputId === nativeInputId &&
      current.preparationId === preparationId &&
      TERMINAL_STATES.has(current.state) &&
      session?.runtimeId === execution.runtimeId &&
      session?.scopeId === execution.scopeId &&
      session?.preparationId === preparationId &&
      session?.snapshotHash === preparation?.snapshotHash &&
      session?.directory === workspaceDirectory &&
      preparation?.workspaceDirectory === workspaceDirectory &&
      this.#store.getPendingMove(nativeSessionId)?.state !== 'pending' &&
      this.#store.getSessionClaim(nativeSessionId) === undefined
    );
  }

  async #port(execution: RuntimeExecutionRow): Promise<NativeExecutionPort> {
    const active = this.#activePorts.get(execution.executionId);
    if (active !== undefined) return active;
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

  async #existingOrOpenPort(execution: RuntimeExecutionRow): Promise<NativeExecutionPort> {
    const active = this.#activePorts.get(execution.executionId);
    if (active !== undefined) return active;
    if (execution.nativeSessionId === undefined || execution.preparationId === undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The execution has no owned native Session yet.',
        'session_not_bound'
      );
    }
    if (this.#ports.openExistingExecutionPort !== undefined) {
      const existing = await this.#ports.openExistingExecutionPort(
        execution.nativeSessionId,
        execution.preparationId
      );
      if (existing !== undefined && existing.originalProcessAvailable !== false) {
        return existing;
      }
    }
    return this.#ports.openExecutionPort(
      execution.nativeSessionId,
      execution.preparationId
    );
  }

  #ownsExecutionClaim(executionId: string): boolean {
    const execution = this.#store.getExecution(executionId);
    if (
      !execution ||
      execution.claimActive !== true ||
      execution.nativeSessionId === undefined
    ) {
      return false;
    }
    const claim = this.#store.getSessionClaim(execution.nativeSessionId);
    return claim?.claimId === executionId && claim.kind === 'execution';
  }

  #ownsActiveRecovery(executionId: string, operationId: string): boolean {
    const execution = this.#store.getExecution(executionId);
    if (
      !execution ||
      execution.state !== 'unknown' ||
      execution.claimActive !== true ||
      execution.nativeSessionId === undefined
    ) {
      return false;
    }
    const claim = this.#store.getSessionClaim(execution.nativeSessionId);
    if (
      claim?.claimId !== executionId ||
      (claim.kind !== 'execution' && claim.kind !== 'recovery')
    ) {
      return false;
    }
    const recovery = this.#store.getRecoveryByOperation(operationId);
    return (
      recovery !== undefined &&
      recovery.executionId === executionId &&
      (recovery.status === 'preparing' ||
        recovery.status === 'waking' ||
        recovery.status === 'awake')
    );
  }

  #authorizeExecution(
    action:
      | 'execution.get'
      | 'execution.events'
      | 'execution.interrupt'
      | 'execution.approval'
      | 'execution.reconcile'
      | 'execution.recover'
      | 'execution.turn-snapshot',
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
      ...(execution.preparationId === undefined
        ? {}
        : (() => {
            const preparation = this.#store.getPreparation(execution.preparationId!);
            return preparation?.authSource === undefined
              ? {}
              : {
                  authSource:
                    preparation.authSource === 'native_current'
                      ? ('native_current' as const)
                      : ('workbench_credential' as const)
                };
          })()),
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
    // A local input intent is not Native Inbox acceptance. Without the
    // persisted receipt the only honest answer is unknown, even when a native
    // input id was generated before the prompt request returned.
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
