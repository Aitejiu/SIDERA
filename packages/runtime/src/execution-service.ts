import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  eventsOf,
  type Event,
  type InputImage,
  type RawEvent as OarRecord,
  type TokenTotals
} from '@botiverse/oar';

import {
  WORKBENCH_CONTRACT_VERSION,
  type ApprovalReply,
  type ExecutionEvent,
  type ExecutionEventKind,
  type ExecutionEventPage,
  type ExecutionRecoveryReceipt,
  type ExecutionRecoveryRequest,
  type ExecutionSnapshot,
  type ExecutionStartReceipt,
  type ExecutionState,
  type ExecutionTurnSnapshot,
  type ModelSelection,
  type NativeSessionMoveResult,
  type NativeSessionRef,
  type RuntimeAuthSource,
  type RuntimeAuthorizer,
  type RuntimeExecutionRequest,
  type RuntimeInputImage,
  type RuntimeNativeSessionService,
  type RuntimeSessionMoveSubmission,
  type RuntimeSessionMoveVerification,
  type RuntimeSessionMoveVerificationRequest,
  type StopReceipt,
  type Uuid
} from './contracts.js';
import type { RuntimeExecutionGateway } from './module.js';
import { RuntimeModuleError } from './errors.js';
import { projectText, projectValue, redactText } from './event-projection.js';
import type { OarExecutionPortProvider } from './execution-port.js';
import { getOarRuntimeCatalogEntry } from './oar/catalog.js';
import { normalizeOarModelIdentity } from './oar/native-status-service.js';
import {
  accessibleWorkspace,
  stableHash,
  type OarLiveSessionHandle
} from './oar/session-service.js';
import type {
  RuntimeExecutionEventRow,
  RuntimeExecutionRow,
  RuntimeOperationRow,
  RuntimeStore
} from './store.js';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_INPUT_IMAGES = 16;
const MAX_INPUT_IMAGE_TOTAL_BYTES = 8 * 1024 * 1024;
const TERMINAL_STATES = new Set<ExecutionState>(['succeeded', 'failed', 'interrupted']);
const DEFAULT_DISPOSE_TIMEOUT_MS = 15_000;

function assertUuid(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `'${field}' must be a UUID.`,
      'invalid_request'
    );
  }
}

function isTerminal(state: string): boolean {
  return TERMINAL_STATES.has(state as ExecutionState);
}

function validateInputImages(images: readonly RuntimeInputImage[] | undefined): readonly {
  readonly mimeType: 'image/png';
  readonly bytes: number;
  readonly sha256: string;
}[] {
  if (images === undefined || images.length === 0) return [];
  if (images.length > MAX_INPUT_IMAGES) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `At most ${MAX_INPUT_IMAGES} input images are supported per turn.`,
      'invalid_image'
    );
  }
  let totalBytes = 0;
  const descriptors: Array<{
    readonly mimeType: 'image/png';
    readonly bytes: number;
    readonly sha256: string;
  }> = [];
  for (const image of images) {
    if (image.mimeType !== 'image/png' || !(image.data instanceof Uint8Array)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Only image/png Uint8Array input images are supported.',
        'invalid_image'
      );
    }
    if (image.data.byteLength < PNG_MAGIC.byteLength) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Input image does not contain a valid PNG signature.',
        'invalid_image'
      );
    }
    for (let index = 0; index < PNG_MAGIC.byteLength; index += 1) {
      if (image.data[index] !== PNG_MAGIC[index]) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'Input image does not contain a valid PNG signature.',
          'invalid_image'
        );
      }
    }
    totalBytes += image.data.byteLength;
    if (totalBytes > MAX_INPUT_IMAGE_TOTAL_BYTES) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Input images exceed the 8 MiB per-turn size limit.',
        'image_too_large'
      );
    }
    descriptors.push({
      mimeType: image.mimeType,
      bytes: image.data.length,
      sha256: createHash('sha256').update(image.data).digest('hex')
    });
  }
  return descriptors;
}

interface TurnTokenDelta {
  readonly input: number;
  readonly output: number;
  readonly reasoning?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}

function computeTokenDelta(
  current: TokenTotals | null | undefined,
  baseline: TokenTotals | null | undefined
): TurnTokenDelta | undefined {
  if (current === null || current === undefined) return undefined;
  const deltaInput = Math.max(0, current.input - (baseline?.input ?? 0));
  const deltaOutput = Math.max(0, current.output - (baseline?.output ?? 0));
  const deltaReasoning =
    current.reasoning === undefined
      ? undefined
      : Math.max(0, current.reasoning - (baseline?.reasoning ?? 0));
  const deltaCacheRead =
    current.cacheRead === undefined
      ? undefined
      : Math.max(0, current.cacheRead - (baseline?.cacheRead ?? 0));
  const deltaCacheWrite =
    current.cacheWrite === undefined
      ? undefined
      : Math.max(0, current.cacheWrite - (baseline?.cacheWrite ?? 0));
  if (
    deltaInput === 0 &&
    deltaOutput === 0 &&
    (deltaReasoning ?? 0) === 0 &&
    (deltaCacheRead ?? 0) === 0 &&
    (deltaCacheWrite ?? 0) === 0
  ) {
    return undefined;
  }
  return {
    input: deltaInput,
    output: deltaOutput,
    ...(deltaReasoning === undefined ? {} : { reasoning: deltaReasoning }),
    ...(deltaCacheRead === undefined ? {} : { cacheRead: deltaCacheRead }),
    ...(deltaCacheWrite === undefined ? {} : { cacheWrite: deltaCacheWrite })
  };
}

function usageDeltaKey(delta: TurnTokenDelta): string {
  return JSON.stringify([
    delta.input,
    delta.output,
    delta.reasoning ?? null,
    delta.cacheRead ?? null,
    delta.cacheWrite ?? null
  ]);
}

function formatUsageEventData(delta: TurnTokenDelta): Record<string, unknown> {
  const tokens: Record<string, number> = {
    input: delta.input,
    output: delta.output,
    ...(delta.reasoning === undefined ? {} : { reasoning: delta.reasoning }),
    ...(delta.cacheRead === undefined ? {} : { cacheRead: delta.cacheRead }),
    ...(delta.cacheWrite === undefined ? {} : { cacheWrite: delta.cacheWrite })
  };
  return {
    usage: { tokens },
    ...tokens
  };
}

class SessionResumeNotFoundSettled extends Error {
  constructor() {
    super('pre-prompt missing session settled');
    this.name = 'SessionResumeNotFoundSettled';
  }
}

class PreDispatchInterruptedSettled extends Error {
  readonly receipt: ExecutionStartReceipt;
  constructor(receipt: ExecutionStartReceipt) {
    super('interrupted before dispatch');
    this.name = 'PreDispatchInterruptedSettled';
    this.receipt = receipt;
  }
}

class DispatchOutcomeUnknownSettled extends Error {
  readonly receipt: ExecutionStartReceipt;
  constructor(receipt: ExecutionStartReceipt) {
    super('dispatch outcome unknown');
    this.name = 'DispatchOutcomeUnknownSettled';
    this.receipt = receipt;
  }
}

interface ExecutionHandleBinding {
  readonly handleId: string;
  readonly nativeSessionId: string;
  readonly nativeInputId: string;
  readonly afterSeq: number;
  readonly preparationId: string;
  readonly startedWhileSessionRunning: boolean;
}

interface ActiveExecutionRun {
  readonly executionId: string;
  readonly operationId: string;
  readonly runtimeId: string;
  readonly nativeSessionId: string;
  readonly nativeInputId: string;
  readonly delivery: 'prompt' | 'steer' | 'queue';
  readonly startedWhileSessionRunning: boolean;
  readonly live: OarLiveSessionHandle;
  readonly baselineUsage: TokenTotals | null;
  readonly unsubscribe: () => void;
  readonly cleanupImages: () => Promise<void>;
  readonly settledPromise: Promise<void>;
  readonly resolveSettled: () => void;
  settled: boolean;
  pendingInterrupt: boolean;
  observedOwnTurnActive: boolean;
  observedPriorTurnEnded: boolean;
  accumulatedText: string;
  eventCounter: number;
  lastUsageKey: string | undefined;
  reportedModel: ModelSelection | undefined;
  reportedVariant: string | undefined;
}

function eventInputIdsOf(event: {
  readonly inputId?: string;
  readonly inputIds?: readonly string[];
}): readonly string[] | undefined {
  if (Array.isArray(event.inputIds) && event.inputIds.length > 0) {
    return event.inputIds;
  }
  if (typeof event.inputId === 'string' && event.inputId !== '') {
    return [event.inputId];
  }
  return undefined;
}

function findTerminalOutcomeInRecords(
  records: readonly OarRecord[],
  binding: ExecutionHandleBinding
):
  | {
      readonly state: 'succeeded' | 'failed' | 'interrupted';
      readonly reasonCode: string;
      readonly data: Readonly<Record<string, unknown>>;
    }
  | undefined {
  let observedOwnActive = false;
  let observedPriorEnd = false;
  for (const rec of records) {
    if (rec.seq <= binding.afterSeq) continue;
    if (rec.sessionId !== binding.nativeSessionId || rec.agentPath.length > 0) continue;
    for (const body of eventsOf(rec)) {
      if (body.kind === 'turn_active') {
        const ids = eventInputIdsOf(body);
        if (ids?.includes(binding.nativeInputId)) {
          observedOwnActive = true;
        }
        continue;
      }
      if (body.kind === 'turn_ended') {
        const ids = eventInputIdsOf(body);
        if (ids !== undefined) {
          if (!ids.includes(binding.nativeInputId)) {
            if (binding.startedWhileSessionRunning) observedPriorEnd = true;
            continue;
          }
        } else if (
          binding.startedWhileSessionRunning &&
          !observedOwnActive &&
          !observedPriorEnd
        ) {
          observedPriorEnd = true;
          continue;
        }
        if (body.outcome.kind === 'completed') {
          return { state: 'succeeded', reasonCode: 'completed', data: { outcome: 'succeeded' } };
        }
        if (body.outcome.kind === 'aborted') {
          return { state: 'interrupted', reasonCode: 'interrupted', data: { outcome: 'interrupted' } };
        }
        return {
          state: 'failed',
          reasonCode: body.outcome.failure,
          data: {
            outcome: 'failed',
            failure: body.outcome.failure,
            reasonCode: body.outcome.failure,
            message: redactText(body.outcome.reason)
          }
        };
      }
      if (body.kind === 'input_dropped') {
        const ids = eventInputIdsOf(body);
        if (ids !== undefined && !ids.includes(binding.nativeInputId)) continue;
        if (ids === undefined && binding.startedWhileSessionRunning && !observedPriorEnd) continue;
        if (body.reason === 'turn_interrupted') {
          return {
            state: 'interrupted',
            reasonCode: 'turn_interrupted',
            data: { outcome: 'interrupted', reasonCode: 'turn_interrupted' }
          };
        }
        const reasonCode = body.failure ?? 'runtime_refused';
        return {
          state: 'failed',
          reasonCode,
          data: {
            outcome: 'failed',
            reasonCode,
            ...(body.message === undefined ? {} : { message: redactText(body.message) })
          }
        };
      }
    }
  }
  return undefined;
}

export interface ExecutionServiceOptions {
  readonly store: RuntimeStore;
  readonly nativeSessions: RuntimeNativeSessionService;
  readonly ports: OarExecutionPortProvider;
  readonly dataRoot: string;
  readonly authorizer: RuntimeAuthorizer;
  readonly now?: () => string;
  readonly idFactory?: () => string;
  readonly maxActiveExecutions?: number;
  readonly recoveryTimeoutMs?: number;
  readonly terminationTimeoutMs?: number;
}

/**
 * Durable `RuntimeExecutionGateway` backed directly by `@botiverse/oar`
 * sessions (`Session.prompt` / `steer` / `queue` / `abort` / `events` / `usage`)
 * while preserving `RuntimeStore` durability, `operationId` idempotency,
 * concurrent session claim isolation, W13-C1 missing-session settlement,
 * input-attributed settlement, handle-bound reconcile/recovery, and bounded
 * `dispose()`.
 */
export class RuntimeExecutionService implements RuntimeExecutionGateway {
  readonly #store: RuntimeStore;
  readonly #nativeSessions: RuntimeNativeSessionService;
  readonly #ports: OarExecutionPortProvider;
  readonly #dataRoot: string;
  readonly #authorizer: RuntimeAuthorizer;
  readonly #now: () => string;
  readonly #idFactory: () => string;
  readonly #maxActiveExecutions: number;
  readonly #recoveryTimeoutMs: number;
  readonly #terminationTimeoutMs: number;
  readonly #activeRuns = new Map<string, ActiveExecutionRun>();
  readonly #executionHandles = new Map<string, ExecutionHandleBinding>();
  readonly #prompting = new Set<string>();
  readonly #pendingPreDispatchInterrupts = new Set<string>();
  readonly #ownedExecutions = new Set<string>();
  readonly #inFlightDispatches = new Set<{
    readonly promise: Promise<void>;
    readonly resolve: () => void;
  }>();
  readonly #closeController = new AbortController();
  #closing = false;

  constructor(options: ExecutionServiceOptions) {
    this.#store = options.store;
    this.#nativeSessions = options.nativeSessions;
    this.#ports = options.ports;
    this.#dataRoot = options.dataRoot;
    this.#authorizer = options.authorizer;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#idFactory = options.idFactory ?? randomUUID;
    this.#maxActiveExecutions = Math.max(1, options.maxActiveExecutions ?? 8);
    this.#recoveryTimeoutMs = Math.max(100, options.recoveryTimeoutMs ?? 15_000);
    this.#terminationTimeoutMs = Math.max(
      50,
      options.terminationTimeoutMs ?? DEFAULT_DISPOSE_TIMEOUT_MS
    );
  }

  #assertOpen(): void {
    if (this.#closing) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The runtime execution gateway is closing.',
        'runtime_closed'
      );
    }
  }

  async #trackDispatch<T>(fn: () => Promise<T>): Promise<T> {
    this.#assertOpen();
    let resolve!: () => void;
    const promise = new Promise<void>((res) => {
      resolve = res;
    });
    const entry = { promise, resolve };
    this.#inFlightDispatches.add(entry);
    try {
      return await fn();
    } finally {
      this.#inFlightDispatches.delete(entry);
      resolve();
    }
  }

  async start(request: RuntimeExecutionRequest): Promise<ExecutionStartReceipt> {
    return this.#trackDispatch(() => this.#start(request));
  }

  async #start(request: RuntimeExecutionRequest): Promise<ExecutionStartReceipt> {
    this.#assertOpen();
    assertUuid(request.operationId, 'operationId');
    assertUuid(request.runtimeId, 'runtimeId');
    if (request.settings.scopeId === undefined || !UUID_PATTERN.test(request.settings.scopeId)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Resolved execution settings must include a UUID scopeId.',
        'missing_scope'
      );
    }
    if (request.settings.model === undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'An explicit model is required before execution.',
        'missing_model'
      );
    }
    if (typeof request.input?.text !== 'string') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'input.text' must be a string.",
        'invalid_input'
      );
    }
    const imageDescriptors = validateInputImages(request.input.images);
    if (request.input.text.trim() === '' && imageDescriptors.length === 0) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Execution input requires non-empty text or at least one image.',
        'empty_input'
      );
    }
    const delivery = request.input.delivery ?? 'prompt';
    if (delivery !== 'prompt' && delivery !== 'steer' && delivery !== 'queue') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Unsupported delivery mode '${String(delivery)}'.`,
        'invalid_input'
      );
    }
    if (request.nativeSessionRef !== undefined) {
      if (request.nativeSessionRef.runtimeId !== request.runtimeId) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The nativeSessionRef belongs to a different runtime installation.',
          'session_runtime_mismatch'
        );
      }
      if (
        typeof request.nativeSessionRef.sessionId !== 'string' ||
        request.nativeSessionRef.sessionId.trim() === ''
      ) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          "'nativeSessionRef.sessionId' must be a non-empty string.",
          'invalid_request'
        );
      }
    }

    const workspaceDirectory = accessibleWorkspace(request.workspaceDirectory);
    this.#authorizer.authorize('execution.start', {
      actor: 'local-owner',
      scopeId: request.settings.scopeId,
      runtimeId: request.runtimeId,
      workspaceDirectory,
      operationId: request.operationId,
      roleRevision: request.settings.roleRevision,
      ...(request.nativeSessionRef === undefined
        ? {}
        : {
            nativeSessionId: request.nativeSessionRef.sessionId,
            nativeSessionRef: request.nativeSessionRef
          })
    });

    const text = request.input.text;
    const images = request.input.images ?? [];
    const canonicalRequest: RuntimeExecutionRequest = {
      ...request,
      workspaceDirectory
    };
    // R1-11: Exact OAR-1 baseline requestHash compatibility for persisted SQLite
    // `runtime_operations` rows (default `prompt` omits `delivery`).
    const requestHash = stableHash({
      ...request,
      workspaceDirectory,
      input: {
        text,
        ...(request.input.delivery === undefined || request.input.delivery === 'prompt'
          ? {}
          : { delivery: request.input.delivery }),
        ...(imageDescriptors.length === 0 ? {} : { images: imageDescriptors })
      }
    });

    const requestedModel: ModelSelection = {
      providerId: request.settings.model.providerId,
      modelId: request.settings.model.modelId,
      ...(request.settings.thinking?.variant ?? request.settings.model.variant
        ? { variant: request.settings.thinking?.variant ?? request.settings.model.variant }
        : {})
    };
    const executionId = this.#idFactory();
    const now = this.#now();

    const claim = this.#store.tryClaimExecution({
      operationId: request.operationId,
      requestHash,
      executionId,
      runtimeId: request.runtimeId,
      scopeId: request.settings.scopeId,
      ...(request.nativeSessionRef === undefined
        ? {}
        : { nativeSessionId: request.nativeSessionRef.sessionId }),
      requestedModel,
      maxActivePerRuntime: this.#maxActiveExecutions,
      now
    });

    if (claim.status === 'operation_exists') {
      if (claim.operation.requestHash !== requestHash) {
        return this.#receipt(request.operationId, 'rejected', {
          reasonCode: 'operation_conflict'
        });
      }
      if (claim.operation.receiptJson === undefined) {
        const existingExec = this.#store.getExecutionByOperation(request.operationId);
        return this.#receipt(request.operationId, 'unknown', {
          reasonCode: 'operation_in_progress',
          ...(existingExec === undefined ? {} : { executionId: existingExec.executionId })
        });
      }
      const stored = this.#storedReceipt(claim.operation);
      if (stored.status === 'busy' && stored.executionId !== undefined) {
        const provisional = this.#receipt(request.operationId, 'unknown', {
          executionId: stored.executionId,
          reasonCode: 'operation_retry_pending'
        });
        const reopened = this.#store.tryReopenExecution({
          executionId: stored.executionId,
          runtimeId: request.runtimeId,
          ...(request.nativeSessionRef === undefined
            ? {}
            : { nativeSessionId: request.nativeSessionRef.sessionId }),
          maxActivePerRuntime: this.#maxActiveExecutions,
          now: this.#now(),
          operationId: request.operationId,
          requestHash,
          expectedOperationReceiptJson: claim.operation.receiptJson,
          provisionalReceipt: provisional as unknown as Readonly<Record<string, unknown>>
        });
        if (reopened.status === 'reopened') {
          this.#ownedExecutions.add(stored.executionId);
          return this.#dispatchClaimed(stored.executionId, canonicalRequest);
        }
        if (reopened.status === 'move_in_progress') {
          return this.#receipt(request.operationId, 'busy', {
            reasonCode: 'session_move_in_progress'
          });
        }
        if (reopened.status === 'session_busy') {
          return this.#receipt(request.operationId, 'busy', { reasonCode: 'session_busy' });
        }
        if (reopened.status === 'runtime_busy') {
          return this.#receipt(request.operationId, 'busy', { reasonCode: 'runtime_capacity' });
        }
        const latest = reopened.operation ?? this.#store.getOperation(request.operationId);
        if (latest?.receiptJson !== undefined) return this.#storedReceipt(latest);
      }
      return stored;
    }

    if (claim.status === 'move_in_progress') {
      return this.#receipt(request.operationId, 'busy', {
        reasonCode: 'session_move_in_progress'
      });
    }
    if (claim.status === 'session_busy') {
      return this.#receipt(request.operationId, 'busy', { reasonCode: 'session_busy' });
    }
    if (claim.status === 'runtime_busy') {
      return this.#receipt(request.operationId, 'busy', { reasonCode: 'runtime_capacity' });
    }

    this.#ownedExecutions.add(executionId);
    return this.#dispatchClaimed(executionId, canonicalRequest);
  }

  async #dispatchClaimed(
    executionId: string,
    request: RuntimeExecutionRequest
  ): Promise<ExecutionStartReceipt> {
    try {
      return await this.#dispatch(executionId, request);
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
      if (error instanceof PreDispatchInterruptedSettled) {
        this.#ownedExecutions.delete(executionId);
        this.#pendingPreDispatchInterrupts.delete(executionId);
        return error.receipt;
      }
      if (error instanceof DispatchOutcomeUnknownSettled) {
        this.#ownedExecutions.delete(executionId);
        return error.receipt;
      }
      const rawReasonCode =
        error instanceof RuntimeModuleError
          ? (error.reasonCode ?? 'execution_preparation_failed')
          : 'execution_preparation_failed';
      const reasonCode =
        rawReasonCode === 'session_resume_not_found'
          ? 'execution_preparation_failed'
          : rawReasonCode;
      const execution = this.#store.getExecution(executionId);
      const busy = reasonCode === 'session_busy' || reasonCode === 'session_move_in_progress';
      const closed = reasonCode === 'runtime_closed';
      const ref =
        (error instanceof RuntimeModuleError ? error.nativeSessionRef : undefined) ??
        (execution?.nativeSessionId === undefined
          ? undefined
          : { runtimeId: execution.runtimeId, sessionId: execution.nativeSessionId });
      const status = busy ? 'busy' : closed ? 'unknown' : 'rejected';
      const receipt = this.#receipt(request.operationId, status, {
        reasonCode,
        ...(execution === undefined ? {} : { executionId }),
        ...(ref === undefined ? {} : { nativeSessionRef: ref })
      });
      const settled = this.#store.commitDispatchFailure({
        executionId,
        operationId: request.operationId,
        operationStatus: busy ? 'busy' : closed ? 'unknown' : 'failed',
        executionState: closed ? 'unknown' : 'failed',
        reasonCode,
        releaseClaim: !closed,
        receipt: receipt as unknown as Readonly<Record<string, unknown>>,
        now: this.#now()
      });
      this.#ownedExecutions.delete(executionId);
      if (settled.status === 'winner') {
        return this.#storedReceipt(settled.operation);
      }
      return receipt;
    }
  }

  /**
   * R1-09 & R1-14: Pre-dispatch gate checked after every await prior to calling
   * `prompt`/`steer`/`queue`. If the execution was already interrupted (either
   * marked terminal or with a pending interrupt intent) or module is closing,
   * cleans up any unused resources and aborts dispatch without ever sending input.
   */
  async #assertNotInterruptedBeforeDispatch(
    executionId: string,
    request: RuntimeExecutionRequest,
    cleanup: () => Promise<void>
  ): Promise<void> {
    if (this.#closing) {
      await cleanup();
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The runtime execution gateway is closing.',
        'runtime_closed'
      );
    }
    const row = this.#store.getExecution(executionId);
    const interrupted =
      this.#pendingPreDispatchInterrupts.has(executionId) ||
      row === undefined ||
      isTerminal(row.state) ||
      row.interruptStatus !== undefined;
    if (!interrupted) return;

    await cleanup();
    const now = this.#now();
    this.#pendingPreDispatchInterrupts.delete(executionId);
    if (row !== undefined && !isTerminal(row.state)) {
      const won = this.#store.finishExecution(
        executionId,
        'interrupted',
        'interrupted_before_dispatch',
        now
      );
      if (won) {
        this.#store.appendExecutionEvent({
          executionId,
          kind: 'terminal',
          data: { outcome: 'interrupted', reason: 'before_dispatch' },
          occurredAt: now,
          nativeEventId: `local:interrupted-before-dispatch:${executionId}`
        });
      }
      if (row.interruptOperationId !== undefined) {
        this.#store.setInterruptIntent(executionId, row.interruptOperationId, 'stopped', now);
      }
    }
    const ref =
      row?.nativeSessionId === undefined
        ? request.nativeSessionRef
        : { runtimeId: row.runtimeId, sessionId: row.nativeSessionId };
    const receipt = this.#receipt(request.operationId, 'rejected', {
      executionId,
      reasonCode: 'interrupted_before_dispatch',
      ...(ref === undefined ? {} : { nativeSessionRef: ref })
    });
    const settled = this.#store.commitDispatchFailure({
      executionId,
      operationId: request.operationId,
      operationStatus: 'failed',
      executionState: 'failed',
      reasonCode: 'interrupted_before_dispatch',
      releaseClaim: true,
      receipt: receipt as unknown as Readonly<Record<string, unknown>>,
      now
    });
    if (settled.status === 'winner') {
      throw new PreDispatchInterruptedSettled(this.#storedReceipt(settled.operation));
    }
    throw new PreDispatchInterruptedSettled(receipt);
  }

  async #dispatch(
    executionId: string,
    request: RuntimeExecutionRequest
  ): Promise<ExecutionStartReceipt> {
    const scopeId = request.settings.scopeId!;
    const resumeRef = request.nativeSessionRef;
    const resumeSessionSnapshot =
      resumeRef === undefined ? undefined : this.#store.getSession(resumeRef.sessionId);

    if (resumeRef !== undefined) {
      if (resumeSessionSnapshot === undefined) {
        throw new RuntimeModuleError(
          'runtime_not_found',
          'The owned native Session was not found.',
          'session_not_found'
        );
      }
      if (resumeSessionSnapshot.runtimeId !== request.runtimeId) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The owned native Session belongs to a different runtime installation.',
          'session_runtime_mismatch'
        );
      }
      if (resumeSessionSnapshot.scopeId !== scopeId) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The owned native Session belongs to a different scope.',
          'session_scope_mismatch'
        );
      }
      if (resumeSessionSnapshot.directory !== request.workspaceDirectory) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The owned native Session is bound to a different workspace directory.',
          'session_directory_mismatch'
        );
      }
    }

    await this.#assertNotInterruptedBeforeDispatch(executionId, request, async () => undefined);

    const preparation = await this.#nativeSessions.prepare({
      runtimeId: request.runtimeId,
      scopeId,
      workspaceDirectory: request.workspaceDirectory,
      settings: request.settings
    });
    await this.#assertNotInterruptedBeforeDispatch(executionId, request, async () => undefined);

    let live: OarLiveSessionHandle;
    let createdNewSessionHandle = false;
    if (resumeRef === undefined) {
      const created = await this.#nativeSessions.createSession({
        preparationId: preparation.preparationId
      });
      const existing = this.#ports.getExistingLiveSession(created.nativeSessionId);
      if (existing === undefined) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The created OAR session is no longer active.',
          'oar_session_unavailable'
        );
      }
      live = existing;
      createdNewSessionHandle = true;
      await this.#assertNotInterruptedBeforeDispatch(executionId, request, async () => {
        await live.dispose().catch(() => undefined);
      });
      const bound = this.#store.bindExecutionSession(
        executionId,
        created.nativeSessionId,
        preparation.preparationId,
        this.#now()
      );
      if (!bound) {
        await live.dispose().catch(() => undefined);
        const pendingMove = this.#store.getPendingMove(created.nativeSessionId);
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The execution could not claim the created native Session.',
          pendingMove?.state === 'pending' ? 'session_move_in_progress' : 'session_busy'
        );
      }
    } else {
      const originalPrep =
        resumeSessionSnapshot === undefined
          ? undefined
          : this.#store.getPreparation(resumeSessionSnapshot.preparationId);
      const currentPrep = this.#store.getPreparation(preparation.preparationId);
      const sameAuthAndStore =
        originalPrep !== undefined &&
        currentPrep !== undefined &&
        resumeSessionSnapshot?.authSource === currentPrep.authSource &&
        originalPrep.authSource === currentPrep.authSource &&
        originalPrep.configPath !== '' &&
        originalPrep.configPath === currentPrep.configPath;

      try {
        live = await this.#ports.openLiveSession(resumeRef.sessionId, preparation.preparationId, {
          signal: this.#closeController.signal
        });
      } catch (error) {
        // R1-08: Only settle W13-C1 permanent missing when runtime, scope, cwd,
        // authSource, native store location fingerprint, AND sessionId ALL match.
        if (
          error instanceof RuntimeModuleError &&
          error.reasonCode === 'session_resume_not_found' &&
          resumeSessionSnapshot !== undefined &&
          sameAuthAndStore &&
          !this.#closing &&
          !this.#pendingPreDispatchInterrupts.has(executionId)
        ) {
          const receipt = this.#receipt(request.operationId, 'rejected', {
            executionId,
            nativeSessionRef: resumeRef,
            reasonCode: 'session_resume_not_found'
          });
          const settled = this.#store.settlePrePromptSessionMissing({
            executionId,
            operationId: request.operationId,
            runtimeId: request.runtimeId,
            scopeId,
            nativeSessionId: resumeRef.sessionId,
            workspaceDirectory: request.workspaceDirectory,
            expectedSessionPreparationId: resumeSessionSnapshot.preparationId,
            expectedSessionSnapshotHash: resumeSessionSnapshot.snapshotHash,
            ...(resumeSessionSnapshot.authSource === undefined
              ? {}
              : { expectedSessionAuthSource: resumeSessionSnapshot.authSource }),
            receipt: receipt as unknown as Readonly<Record<string, unknown>>,
            now: this.#now()
          });
          if (settled) {
            throw new SessionResumeNotFoundSettled();
          }
        }
        throw error;
      }

      await this.#assertNotInterruptedBeforeDispatch(executionId, request, async () => undefined);
      const bound = this.#store.bindExecutionSession(
        executionId,
        live.nativeSessionId,
        preparation.preparationId,
        this.#now()
      );
      if (!bound) {
        const pendingMove = this.#store.getPendingMove(live.nativeSessionId);
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The execution lost ownership of the resumed native Session.',
          pendingMove?.state === 'pending' ? 'session_move_in_progress' : 'session_busy'
        );
      }
    }

    const images = request.input.images ?? [];
    let oarImages: InputImage[] = [];
    let tempImageDir: string | undefined;
    const cleanupImages = async (): Promise<void> => {
      const dir = tempImageDir;
      tempImageDir = undefined;
      if (dir !== undefined) {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    };

    const cleanupPrePrompt = async (): Promise<void> => {
      await cleanupImages();
      if (createdNewSessionHandle) {
        await live.dispose().catch(() => undefined);
      }
    };

    await this.#assertNotInterruptedBeforeDispatch(executionId, request, cleanupPrePrompt);

    if (images.length > 0) {
      if (live.session.capabilities.images !== true) {
        await cleanupPrePrompt();
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The selected runtime session does not support image inputs.',
          'image_input_unsupported'
        );
      }
      const dir = path.join(this.#dataRoot, 'input-images', executionId);
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      tempImageDir = dir;
      try {
        oarImages = [];
        for (let index = 0; index < images.length; index += 1) {
          if (this.#closing) {
            throw new RuntimeModuleError(
              'runtime_unavailable',
              'The runtime execution gateway is closing.',
              'runtime_closed'
            );
          }
          const filePath = path.join(dir, `image-${index}.png`);
          await fs.writeFile(filePath, images[index]!.data, { mode: 0o600 });
          oarImages.push({ path: filePath, mediaType: 'image/png' });
        }
      } catch (error) {
        await cleanupImages();
        throw error;
      }
    }

    await this.#assertNotInterruptedBeforeDispatch(executionId, request, cleanupPrePrompt);

    const delivery = request.input.delivery ?? 'prompt';
    if (delivery === 'steer' && live.session.steer === undefined) {
      await cleanupImages();
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The selected runtime session does not support mid-turn steer.',
        'steer_unsupported'
      );
    }

    const nativeInputId = this.#idFactory();
    const recordsBefore = live.session.records();
    const afterSeq =
      recordsBefore.length > 0 ? recordsBefore[recordsBefore.length - 1]!.seq : -1;
    const baselineUsage = live.session.usage().value.total;
    const startedWhileSessionRunning = live.session.status().value.kind === 'running';

    // R1-10 (R03): Persist nativeInputId intent BEFORE invoking prompt/steer/queue!
    this.#store.updateExecutionInput(executionId, nativeInputId, undefined, this.#now());

    // R1-13: Bind this execution strictly to this handleId & afterSeq.
    this.#executionHandles.set(executionId, {
      handleId: live.handleId,
      nativeSessionId: live.nativeSessionId,
      nativeInputId,
      afterSeq,
      preparationId: preparation.preparationId,
      startedWhileSessionRunning
    });

    let resolveSettled!: () => void;
    const settledPromise = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });

    const activeRun: ActiveExecutionRun = {
      executionId,
      operationId: request.operationId,
      runtimeId: request.runtimeId,
      nativeSessionId: live.nativeSessionId,
      nativeInputId,
      delivery,
      startedWhileSessionRunning,
      live,
      baselineUsage,
      unsubscribe: () => undefined,
      cleanupImages,
      settledPromise,
      resolveSettled,
      settled: false,
      pendingInterrupt: this.#pendingPreDispatchInterrupts.delete(executionId),
      observedOwnTurnActive: false,
      observedPriorTurnEnded: false,
      accumulatedText: '',
      eventCounter: 0,
      lastUsageKey: undefined,
      reportedModel: undefined,
      reportedVariant: undefined
    };

    // Record any model/effort already reported by the session at open time.
    this.#recordModelObservation(activeRun, live.session.model().value, live.session.effort().value);

    const unsubscribe = live.session.events(
      (event) => this.#onOarEvent(activeRun, event),
      { cursor: { sessionId: live.nativeSessionId, afterSeq } }
    );
    (activeRun as { unsubscribe: () => void }).unsubscribe = unsubscribe;
    this.#activeRuns.set(executionId, activeRun);

    const inputOptions = {
      inputId: nativeInputId,
      ...(oarImages.length === 0 ? {} : { images: oarImages })
    };

    this.#prompting.add(executionId);
    let outcome;
    try {
      if (delivery === 'steer') {
        outcome = await live.session.steer!(request.input.text, inputOptions);
      } else if (delivery === 'queue') {
        outcome = await live.session.queue(request.input.text, inputOptions);
      } else {
        outcome = await live.session.prompt(request.input.text, inputOptions);
      }
    } catch {
      // R1-10: Unclassified transport/exception after persisting nativeInputId cannot prove
      // the runtime did NOT receive the input -> preserve nativeInputId & session claim as unknown!
      this.#prompting.delete(executionId);
      activeRun.settled = true;
      activeRun.unsubscribe();
      this.#activeRuns.delete(executionId);
      await activeRun.cleanupImages();
      activeRun.resolveSettled();

      const reasonCode = this.#closing ? 'runtime_closed' : 'dispatch_outcome_unknown';
      const now = this.#now();
      const receipt = this.#receipt(request.operationId, 'unknown', {
        executionId,
        nativeSessionRef: { runtimeId: request.runtimeId, sessionId: live.nativeSessionId },
        reasonCode
      });
      const settled = this.#store.commitDispatchFailure({
        executionId,
        operationId: request.operationId,
        operationStatus: 'unknown',
        executionState: 'unknown',
        reasonCode,
        releaseClaim: false,
        receipt: receipt as unknown as Readonly<Record<string, unknown>>,
        now
      });
      if (settled.status === 'winner') {
        throw new DispatchOutcomeUnknownSettled(this.#storedReceipt(settled.operation));
      }
      throw new DispatchOutcomeUnknownSettled(receipt);
    }
    this.#prompting.delete(executionId);

    if (outcome.kind === 'rejected') {
      activeRun.settled = true;
      activeRun.unsubscribe();
      this.#activeRuns.delete(executionId);
      this.#executionHandles.delete(executionId);
      await activeRun.cleanupImages();
      activeRun.resolveSettled();
      const reasonCode =
        outcome.code === 'busy'
          ? 'session_busy'
          : outcome.code === 'unsupported' && oarImages.length > 0
            ? 'image_input_unsupported'
            : outcome.code === 'session_not_found'
              ? 'session_resume_not_found'
              : (outcome.failure ?? outcome.code);
      throw new RuntimeModuleError(
        'runtime_unavailable',
        redactText(outcome.reason),
        reasonCode
      );
    }

    // R1-14: If close() started while prompt/steer/queue was in-flight, settle as
    // unknown/runtime_closed (keeping claim) and NEVER write accepted after close!
    if (this.#closing) {
      activeRun.settled = true;
      activeRun.unsubscribe();
      this.#activeRuns.delete(executionId);
      await activeRun.cleanupImages();
      activeRun.resolveSettled();
      const now = this.#now();
      const receipt = this.#receipt(request.operationId, 'unknown', {
        executionId,
        nativeSessionRef: { runtimeId: request.runtimeId, sessionId: live.nativeSessionId },
        reasonCode: 'runtime_closed'
      });
      const settled = this.#store.commitDispatchFailure({
        executionId,
        operationId: request.operationId,
        operationStatus: 'unknown',
        executionState: 'unknown',
        reasonCode: 'runtime_closed',
        releaseClaim: false,
        receipt: receipt as unknown as Readonly<Record<string, unknown>>,
        now
      });
      if (settled.status === 'winner') {
        throw new DispatchOutcomeUnknownSettled(this.#storedReceipt(settled.operation));
      }
      throw new DispatchOutcomeUnknownSettled(receipt);
    }

    const acceptedNow = this.#now();
    const current = this.#store.getExecution(executionId);
    if (current !== undefined && current.state === 'preparing') {
      this.#store.updateExecutionState(executionId, 'running', undefined, acceptedNow);
    }
    const receipt = this.#receipt(request.operationId, 'accepted', {
      executionId,
      nativeSessionRef: { runtimeId: request.runtimeId, sessionId: live.nativeSessionId }
    });
    this.#store.setOperationReceipt(
      request.operationId,
      'accepted',
      JSON.stringify(receipt),
      acceptedNow
    );

    if (activeRun.pendingInterrupt && !activeRun.settled) {
      void live.session.abort().catch(() => undefined);
    }

    return receipt;
  }

  #recordModelObservation(
    run: ActiveExecutionRun,
    rawModel: string | null | undefined,
    rawEffort: string | null | undefined
  ): void {
    let changed = false;
    if (typeof rawModel === 'string' && rawModel.trim() !== '') {
      const defaultProviderId =
        getOarRuntimeCatalogEntry(run.live.kind)?.defaultProviderId ?? run.live.kind;
      const normalized = normalizeOarModelIdentity({ id: rawModel.trim() }, defaultProviderId);
      const nextModel: ModelSelection = {
        providerId: normalized.providerId,
        modelId: normalized.modelId,
        ...(run.reportedVariant === undefined ? {} : { variant: run.reportedVariant })
      };
      if (
        run.reportedModel === undefined ||
        run.reportedModel.providerId !== nextModel.providerId ||
        run.reportedModel.modelId !== nextModel.modelId ||
        run.reportedModel.variant !== nextModel.variant
      ) {
        run.reportedModel = nextModel;
        changed = true;
      }
    }
    if (typeof rawEffort === 'string' && rawEffort.trim() !== '') {
      const effort = rawEffort.trim();
      if (run.reportedVariant !== effort) {
        run.reportedVariant = effort;
        if (run.reportedModel !== undefined) {
          run.reportedModel = { ...run.reportedModel, variant: effort };
          changed = true;
        }
      }
    }
    if (changed && run.reportedModel !== undefined) {
      this.#store.updateExecutionReportedModel(run.executionId, run.reportedModel, this.#now());
    }
  }

  #emitUsageIfChanged(run: ActiveExecutionRun, explicitTotals?: TokenTotals): void {
    const totals = run.live.session.usage().value.total ?? explicitTotals;
    const delta = computeTokenDelta(totals, run.baselineUsage);
    if (delta === undefined) return;
    const key = usageDeltaKey(delta);
    if (run.lastUsageKey === key) return;
    run.lastUsageKey = key;
    this.#store.appendExecutionEvent({
      executionId: run.executionId,
      kind: 'usage',
      data: formatUsageEventData(delta),
      occurredAt: this.#now(),
      nativeEventId: `oar:${run.executionId}:usage:${key}`
    });
  }

  #onOarEvent(run: ActiveExecutionRun, event: Event): void {
    if (run.settled || this.#closing) return;
    const isRoot =
      event.sessionId === run.nativeSessionId && event.agentPath.length === 0;
    const now = this.#now();

    run.eventCounter += 1;
    const eventTag = `${event.seq}:${run.eventCounter}`;
    switch (event.kind) {
      case 'turn_started':
      case 'turn_active': {
        if (!isRoot) return;
        const ids = event.kind === 'turn_active' ? eventInputIdsOf(event) : undefined;
        if (ids !== undefined) {
          if (!ids.includes(run.nativeInputId)) return;
          run.observedOwnTurnActive = true;
        } else if (!run.startedWhileSessionRunning || run.observedPriorTurnEnded) {
          run.observedOwnTurnActive = true;
        }
        this.#store.updateExecutionState(run.executionId, 'running', undefined, now);
        this.#store.appendExecutionEvent({
          executionId: run.executionId,
          kind: 'status',
          data: { phase: 'running' },
          occurredAt: now,
          nativeEventId: `oar:${run.executionId}:${eventTag}:${event.kind}`
        });
        return;
      }
      case 'model': {
        if (!isRoot) return;
        this.#recordModelObservation(run, event.model, undefined);
        return;
      }
      case 'effort': {
        if (!isRoot) return;
        this.#recordModelObservation(run, undefined, event.effort);
        return;
      }
      case 'text_delta': {
        if (!isRoot) return;
        if (run.startedWhileSessionRunning && !run.observedOwnTurnActive && !run.observedPriorTurnEnded) {
          return;
        }
        const text = redactText(event.text);
        run.accumulatedText += text;
        this.#store.appendExecutionEvent({
          executionId: run.executionId,
          kind: 'reply.delta',
          data: {
            delta: text,
            ...(event.messageId === undefined ? {} : { assistantMessageId: event.messageId })
          },
          occurredAt: now,
          nativeEventId: `oar:${run.executionId}:${eventTag}:text`
        });
        return;
      }
      case 'reasoning': {
        if (!isRoot) return;
        if (run.startedWhileSessionRunning && !run.observedOwnTurnActive && !run.observedPriorTurnEnded) {
          return;
        }
        if (event.content.kind === 'empty') return;
        const data: Record<string, unknown> =
          event.content.kind === 'redacted'
            ? {
                redacted: true,
                ...(event.messageId === undefined ? {} : { assistantMessageId: event.messageId })
              }
            : {
                delta: redactText(event.content.text),
                ...(event.messageId === undefined ? {} : { assistantMessageId: event.messageId })
              };
        this.#store.appendExecutionEvent({
          executionId: run.executionId,
          kind: 'reasoning.delta',
          data,
          occurredAt: now,
          nativeEventId: `oar:${run.executionId}:${eventTag}:reasoning`
        });
        return;
      }
      case 'tool_call_started': {
        if (run.startedWhileSessionRunning && !run.observedOwnTurnActive && !run.observedPriorTurnEnded) {
          return;
        }
        const displayName = event.toolName ?? event.tool;
        this.#store.appendExecutionEvent({
          executionId: run.executionId,
          kind: 'tool.start',
          data: {
            toolCallId: event.callId,
            name: displayName,
            tool: event.tool,
            ...(event.server === undefined ? {} : { server: event.server }),
            ...(event.input === undefined ? {} : { input: projectText(event.input) })
          },
          occurredAt: now,
          nativeEventId: `oar:${run.executionId}:${eventTag}:tool_start:${event.callId}`
        });
        return;
      }
      case 'tool_call_input': {
        if (run.startedWhileSessionRunning && !run.observedOwnTurnActive && !run.observedPriorTurnEnded) {
          return;
        }
        this.#store.appendExecutionEvent({
          executionId: run.executionId,
          kind: 'tool.update',
          data: {
            toolCallId: event.callId,
            input: projectText(event.input)
          },
          occurredAt: now,
          nativeEventId: `oar:${run.executionId}:${eventTag}:tool_input:${event.callId}`
        });
        return;
      }
      case 'tool_call_input_delta': {
        if (run.startedWhileSessionRunning && !run.observedOwnTurnActive && !run.observedPriorTurnEnded) {
          return;
        }
        this.#store.appendExecutionEvent({
          executionId: run.executionId,
          kind: 'tool.update',
          data: {
            toolCallId: event.callId,
            inputDelta: projectText(event.delta)
          },
          occurredAt: now,
          nativeEventId: `oar:${run.executionId}:${eventTag}:tool_input_delta:${event.callId}`
        });
        return;
      }
      case 'tool_call_progress': {
        if (run.startedWhileSessionRunning && !run.observedOwnTurnActive && !run.observedPriorTurnEnded) {
          return;
        }
        this.#store.appendExecutionEvent({
          executionId: run.executionId,
          kind: 'tool.update',
          data: {
            toolCallId: event.callId,
            ...(event.output === undefined ? {} : { output: projectText(event.output) }),
            ...(event.outputDelta === undefined
              ? {}
              : { outputDelta: projectText(event.outputDelta) })
          },
          occurredAt: now,
          nativeEventId: `oar:${run.executionId}:${eventTag}:tool_progress:${event.callId}`
        });
        return;
      }
      case 'tool_call_ended': {
        if (run.startedWhileSessionRunning && !run.observedOwnTurnActive && !run.observedPriorTurnEnded) {
          return;
        }
        const ok = event.result === 'ok' ? true : event.result === 'failed' ? false : null;
        const projectedContent =
          event.content === undefined ? undefined : projectValue(event.content);
        this.#store.appendExecutionEvent({
          executionId: run.executionId,
          kind: 'tool.result',
          data: {
            toolCallId: event.callId,
            ok,
            ...(projectedContent === undefined ? {} : { content: projectedContent }),
            ...(event.result === 'failed' && projectedContent !== undefined
              ? { error: projectedContent }
              : {}),
            ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }),
            ...(event.fileChanges === undefined
              ? {}
              : { fileChanges: projectValue(event.fileChanges) })
          },
          occurredAt: now,
          nativeEventId: `oar:${run.executionId}:${eventTag}:tool_end:${event.callId}`
        });
        return;
      }
      case 'usage': {
        if (run.startedWhileSessionRunning && !run.observedOwnTurnActive && !run.observedPriorTurnEnded) {
          return;
        }
        this.#emitUsageIfChanged(run, event.usage.total ?? event.usage.tokens);
        return;
      }
      case 'turn_ended': {
        if (!isRoot) return;
        // R1-12: Strict input attribution prevents a prior turn's completion from
        // prematurely settling a queued execution or deleting its pending images.
        const ids = eventInputIdsOf(event);
        if (ids !== undefined) {
          if (!ids.includes(run.nativeInputId)) {
            if (run.startedWhileSessionRunning) {
              run.observedPriorTurnEnded = true;
            }
            return;
          }
        } else if (
          run.startedWhileSessionRunning &&
          !run.observedOwnTurnActive &&
          !run.observedPriorTurnEnded
        ) {
          run.observedPriorTurnEnded = true;
          return;
        }

        this.#recordModelObservation(
          run,
          run.live.session.model().value,
          run.live.session.effort().value
        );
        this.#emitUsageIfChanged(run);
        if (event.outcome.kind === 'completed') {
          this.#settleRun(run, 'succeeded', 'completed', {
            outcome: 'succeeded',
            ...(run.accumulatedText === '' ? {} : { text: run.accumulatedText })
          });
        } else if (event.outcome.kind === 'aborted') {
          this.#settleRun(run, 'interrupted', 'interrupted', {
            outcome: 'interrupted'
          });
        } else {
          this.#settleRun(run, 'failed', event.outcome.failure, {
            outcome: 'failed',
            failure: event.outcome.failure,
            reasonCode: event.outcome.failure,
            message: redactText(event.outcome.reason)
          });
        }
        return;
      }
      case 'input_dropped': {
        if (!isRoot) return;
        const ids = eventInputIdsOf(event);
        if (ids !== undefined && !ids.includes(run.nativeInputId)) return;
        if (
          ids === undefined &&
          run.startedWhileSessionRunning &&
          !run.observedOwnTurnActive &&
          !run.observedPriorTurnEnded
        ) {
          return;
        }
        if (event.reason === 'turn_interrupted') {
          this.#settleRun(run, 'interrupted', 'turn_interrupted', {
            outcome: 'interrupted',
            reasonCode: 'turn_interrupted'
          });
        } else {
          const reasonCode = event.failure ?? 'runtime_refused';
          this.#settleRun(run, 'failed', reasonCode, {
            outcome: 'failed',
            reasonCode,
            ...(event.message === undefined ? {} : { message: redactText(event.message) })
          });
        }
        return;
      }
      case 'exited': {
        if (!isRoot) return;
        run.live.exited = true;
        this.#settleRun(run, 'failed', 'runtime_exited', {
          outcome: 'failed',
          reasonCode: 'runtime_exited',
          ...(event.code === null ? {} : { exitCode: event.code }),
          ...(event.reason === undefined ? {} : { message: redactText(event.reason) })
        });
        return;
      }
      default:
        return;
    }
  }

  #settleRun(
    run: ActiveExecutionRun,
    state: 'succeeded' | 'failed' | 'interrupted',
    reasonCode: string,
    terminalData: Readonly<Record<string, unknown>>
  ): void {
    if (run.settled) return;
    run.settled = true;
    run.unsubscribe();
    this.#activeRuns.delete(run.executionId);
    this.#ownedExecutions.delete(run.executionId);
    const now = this.#now();
    const won = this.#store.finishExecution(run.executionId, state, reasonCode, now);
    if (won) {
      this.#store.appendExecutionEvent({
        executionId: run.executionId,
        kind: 'terminal',
        data: terminalData,
        occurredAt: now,
        nativeEventId: `oar:${run.executionId}:terminal:${state}`
      });
    }
    void run.cleanupImages().finally(() => {
      run.resolveSettled();
    });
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
    if (execution !== undefined) {
      this.#authorizer.authorize('execution.get', {
        actor: 'local-owner',
        scopeId: execution.scopeId,
        runtimeId: execution.runtimeId,
        executionId: execution.executionId,
        operationId
      });
    }
    if (operation.receiptJson === undefined) {
      return this.#receipt(operationId, 'unknown', {
        reasonCode: 'operation_in_progress',
        ...(execution === undefined ? {} : { executionId: execution.executionId })
      });
    }
    return this.#storedReceipt(operation);
  }

  async observe(executionId: Uuid): Promise<ExecutionSnapshot> {
    assertUuid(executionId, 'executionId');
    const execution = this.#execution(executionId);
    this.#authorizer.authorize('execution.get', {
      actor: 'local-owner',
      scopeId: execution.scopeId,
      runtimeId: execution.runtimeId,
      executionId: execution.executionId
    });
    return this.#snapshot(execution);
  }

  async events(
    executionId: Uuid,
    afterSequence: number,
    limit = 200
  ): Promise<ExecutionEventPage> {
    assertUuid(executionId, 'executionId');
    if (!Number.isInteger(afterSequence) || afterSequence < 0) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'afterSequence' must be a non-negative integer.",
        'invalid_sequence'
      );
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'limit' must be an integer between 1 and 1000.",
        'invalid_request'
      );
    }
    const execution = this.#execution(executionId);
    this.#authorizer.authorize('execution.events', {
      actor: 'local-owner',
      scopeId: execution.scopeId,
      runtimeId: execution.runtimeId,
      executionId: execution.executionId
    });
    const rows = this.#store.listExecutionEvents(executionId, afterSequence, limit + 1);
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const nativeSessionRef =
      execution.nativeSessionId === undefined
        ? undefined
        : { runtimeId: execution.runtimeId, sessionId: execution.nativeSessionId };
    const events: ExecutionEvent[] = pageRows.map((row) =>
      this.#publicEvent(row, execution.operationId, nativeSessionRef)
    );
    const nextSequence =
      events.length > 0 ? events[events.length - 1]!.sequence : afterSequence;
    return { events, nextSequence, hasMore };
  }

  async interrupt(executionId: Uuid, operationId: Uuid): Promise<StopReceipt> {
    assertUuid(executionId, 'executionId');
    assertUuid(operationId, 'operationId');
    const execution = this.#execution(executionId);
    this.#authorizer.authorize('execution.interrupt', {
      actor: 'local-owner',
      scopeId: execution.scopeId,
      runtimeId: execution.runtimeId,
      executionId: execution.executionId,
      operationId
    });

    // R1-09: Persist interrupt operation receipt for idempotent replay and
    // cross-execution conflict detection without issuing duplicate aborts.
    const now = this.#now();
    const opClaim = this.#store.tryBeginInterruptOperation({ operationId, executionId, now });
    if (opClaim.status === 'conflict') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Interrupt operation '${operationId}' conflicts with another operation.`,
        'operation_conflict'
      );
    }
    if (opClaim.status === 'exists') {
      if (opClaim.operation.receiptJson !== undefined) {
        return JSON.parse(opClaim.operation.receiptJson) as StopReceipt;
      }
      return { operationId, status: 'accepted', reasonCode: 'interrupt_in_progress' };
    }

    const persistStop = (receipt: StopReceipt): StopReceipt => {
      this.#store.completeInterruptOperation(
        operationId,
        receipt.status,
        JSON.stringify(receipt),
        this.#now()
      );
      return receipt;
    };

    if (isTerminal(execution.state)) {
      return persistStop({ operationId, status: 'stopped' });
    }
    this.#store.setInterruptIntent(executionId, operationId, 'requested', now);

    if (execution.nativeInputId === undefined) {
      this.#pendingPreDispatchInterrupts.add(executionId);
      if (this.#prompting.has(executionId)) {
        const activeRun = this.#activeRuns.get(executionId);
        if (activeRun !== undefined) activeRun.pendingInterrupt = true;
        return persistStop({
          operationId,
          status: 'accepted',
          reasonCode: 'interrupt_pending_dispatch'
        });
      }
      const won = this.#store.finishExecution(
        executionId,
        'interrupted',
        'interrupted_before_dispatch',
        now
      );
      if (won) {
        this.#store.appendExecutionEvent({
          executionId,
          kind: 'terminal',
          data: { outcome: 'interrupted', reason: 'before_dispatch' },
          occurredAt: now,
          nativeEventId: `local:interrupted-before-dispatch:${operationId}`
        });
      }
      this.#store.setInterruptIntent(executionId, operationId, 'stopped', now);
      return persistStop({ operationId, status: 'stopped' });
    }

    // Always prefer the still-live in-process handle bound strictly to THIS execution
    // (never blocked by installation capability degradation — preserves OAR1-R3-01,
    // and never falls back to another turn's handle — R1-13).
    const activeRun = this.#activeRuns.get(executionId);
    const binding = this.#executionHandles.get(executionId);
    const live =
      activeRun?.live ??
      (binding === undefined ? undefined : this.#ports.getLiveSessionByHandleId(binding.handleId));
    if (live === undefined || live.disposed || live.exited) {
      this.#store.setInterruptIntent(executionId, operationId, 'unknown', now);
      return persistStop({
        operationId,
        status: 'unknown',
        reasonCode: 'interrupt_native_unavailable'
      });
    }

    try {
      const outcome = await live.session.abort();
      if (outcome.kind === 'accepted') {
        this.#store.setInterruptIntent(executionId, operationId, 'accepted', this.#now());
        this.#store.appendExecutionEvent({
          executionId,
          kind: 'status',
          data: { interrupt: 'accepted' },
          occurredAt: this.#now(),
          nativeEventId: `local:interrupt-accepted:${operationId}`
        });
        return persistStop({ operationId, status: 'accepted' });
      }
      const current = this.#store.getExecution(executionId);
      if (current !== undefined && isTerminal(current.state)) {
        this.#store.setInterruptIntent(executionId, operationId, 'stopped', this.#now());
        return persistStop({ operationId, status: 'stopped' });
      }
      this.#store.setInterruptIntent(executionId, operationId, 'unknown', this.#now());
      return persistStop({
        operationId,
        status: 'unknown',
        reasonCode: 'interrupt_not_acknowledged'
      });
    } catch {
      this.#store.setInterruptIntent(executionId, operationId, 'unknown', this.#now());
      return persistStop({
        operationId,
        status: 'unknown',
        reasonCode: 'interrupt_request_unknown'
      });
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
        "'approval.decision' must be once, always or reject.",
        'invalid_request'
      );
    }
    const execution = this.#execution(executionId);
    this.#authorizer.authorize('execution.approval', {
      actor: 'local-owner',
      scopeId: execution.scopeId,
      runtimeId: execution.runtimeId,
      executionId: execution.executionId,
      operationId: reply.operationId
    });
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'Interactive permission approvals are not supported under non-interactive OAR execution.',
      'oar_noninteractive_permissions'
    );
  }

  async reconcile(executionId: Uuid): Promise<ExecutionSnapshot> {
    return this.#reconcile(executionId, false);
  }

  async reconcileExisting(executionId: Uuid): Promise<ExecutionSnapshot> {
    return this.#reconcile(executionId, true);
  }

  #hasOtherActiveRunOnHandle(handleId: string, executionId: string): boolean {
    for (const run of this.#activeRuns.values()) {
      if (run.executionId !== executionId && run.live.handleId === handleId && !run.settled) {
        return true;
      }
    }
    return false;
  }

  async #reconcile(executionId: Uuid, existingOnly: boolean): Promise<ExecutionSnapshot> {
    assertUuid(executionId, 'executionId');
    const execution = this.#execution(executionId);
    this.#authorizer.authorize('execution.reconcile', {
      actor: 'local-owner',
      scopeId: execution.scopeId,
      runtimeId: execution.runtimeId,
      executionId: execution.executionId
    });
    if (isTerminal(execution.state)) {
      return this.#snapshot(execution);
    }
    if (existingOnly && execution.state !== 'running' && execution.state !== 'waiting') {
      return this.#snapshot(execution);
    }
    if (this.#closing) {
      return this.#snapshot(execution);
    }

    // R1-13: Strictly resolve ONLY the original handle bound to THIS execution.
    const activeRun = this.#activeRuns.get(executionId);
    const binding = this.#executionHandles.get(executionId);
    const live =
      activeRun?.live ??
      (binding === undefined ? undefined : this.#ports.getLiveSessionByHandleId(binding.handleId));

    if (live !== undefined && !live.disposed && !live.exited && binding !== undefined) {
      // Scan live.session.records() after this execution's afterSeq for terminal evidence.
      const recordOutcome = findTerminalOutcomeInRecords(live.session.records(), binding);
      if (recordOutcome !== undefined) {
        const now = this.#now();
        if (activeRun !== undefined) {
          this.#settleRun(activeRun, recordOutcome.state, recordOutcome.reasonCode, recordOutcome.data);
        } else {
          const won = this.#store.finishExecution(
            executionId,
            recordOutcome.state,
            recordOutcome.reasonCode,
            now
          );
          if (won) {
            this.#store.appendExecutionEvent({
              executionId,
              kind: 'terminal',
              data: recordOutcome.data,
              occurredAt: now,
              nativeEventId: `oar:${executionId}:reconcile-terminal:${recordOutcome.state}`
            });
          }
        }
        return this.#snapshot(this.#execution(executionId));
      }

      const status = live.session.status().value;
      if (
        status.kind === 'running' &&
        !this.#hasOtherActiveRunOnHandle(live.handleId, executionId)
      ) {
        return this.#snapshot(this.#execution(executionId));
      }

      const latest = this.#execution(executionId);
      if (isTerminal(latest.state)) {
        return this.#snapshot(latest);
      }
    }

    const now = this.#now();
    this.#store.updateExecutionState(executionId, 'unknown', 'reconcile_native_unavailable', now);
    this.#store.appendExecutionEvent({
      executionId,
      kind: 'status',
      data: {
        state: 'unknown',
        reasonCode: 'reconcile_native_unavailable',
        reconciled: true
      },
      occurredAt: now
    });
    return this.#snapshot(this.#execution(executionId));
  }

  async recoverExecution(
    executionId: Uuid,
    request: ExecutionRecoveryRequest
  ): Promise<ExecutionRecoveryReceipt> {
    assertUuid(executionId, 'executionId');
    assertUuid(request.operationId, 'operationId');
    if (request.intent !== 'cancel') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "Execution recovery only supports intent 'cancel'.",
        'invalid_request'
      );
    }
    const execution = this.#execution(executionId);
    this.#authorizer.authorize('execution.recover', {
      actor: 'local-owner',
      scopeId: execution.scopeId,
      runtimeId: execution.runtimeId,
      executionId: execution.executionId,
      operationId: request.operationId
    });

    const requestHash = stableHash({ executionId, intent: request.intent });
    const existingByOp = this.#store.getRecoveryByOperation(request.operationId);
    if (existingByOp !== undefined) {
      if (existingByOp.executionId !== executionId || existingByOp.requestHash !== requestHash) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Recovery operation '${request.operationId}' conflicts with an earlier request.`,
          'operation_conflict'
        );
      }
      if (existingByOp.receiptJson !== undefined) {
        return JSON.parse(existingByOp.receiptJson) as ExecutionRecoveryReceipt;
      }
    }

    if (isTerminal(execution.state)) {
      return {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        operationId: request.operationId,
        executionId,
        status: 'resolved',
        snapshot: this.#snapshot(execution)
      };
    }

    const begun = this.#store.tryBeginRecovery({
      operationId: request.operationId,
      executionId,
      runtimeId: execution.runtimeId,
      requestHash,
      intent: request.intent,
      maxActivePerRuntime: this.#maxActiveExecutions,
      now: this.#now()
    });
    if (begun.status === 'operation_exists') {
      if (begun.recovery.receiptJson !== undefined) {
        return JSON.parse(begun.recovery.receiptJson) as ExecutionRecoveryReceipt;
      }
      return {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        operationId: request.operationId,
        executionId,
        status: 'unknown',
        reasonCode: 'recovery_in_progress'
      };
    }
    if (begun.status === 'execution_conflict') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'A different recovery operation is already recorded for this execution.',
        'operation_conflict'
      );
    }
    if (begun.status === 'busy') {
      return {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        operationId: request.operationId,
        executionId,
        status: 'busy',
        reasonCode: begun.reasonCode
      };
    }
    if (begun.status === 'not_recoverable') {
      return {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        operationId: request.operationId,
        executionId,
        status: 'rejected',
        reasonCode: begun.reasonCode
      };
    }

    // R1-13: Strictly resolve ONLY the original handle bound to THIS execution.
    // Never fall back to a newer handle or abort another execution's active turn.
    const activeRun = this.#activeRuns.get(executionId);
    const binding = this.#executionHandles.get(executionId);
    const live =
      activeRun?.live ??
      (binding === undefined ? undefined : this.#ports.getLiveSessionByHandleId(binding.handleId));

    const cannotProveOwnership =
      live === undefined ||
      live.disposed ||
      live.exited ||
      binding === undefined ||
      this.#hasOtherActiveRunOnHandle(live.handleId, executionId);

    if (cannotProveOwnership) {
      const receipt: ExecutionRecoveryReceipt = {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        operationId: request.operationId,
        executionId,
        status: 'rejected',
        reasonCode: 'recovery_native_unavailable'
      };
      this.#store.setRecoveryReceipt(
        request.operationId,
        'rejected',
        JSON.stringify(receipt),
        this.#now()
      );
      if (execution.nativeSessionId !== undefined) {
        this.#store.releaseRecoveryClaim(execution.nativeSessionId, executionId);
      }
      return receipt;
    }

    // Check if records() already contain a terminal outcome before sending abort().
    const alreadySettled = findTerminalOutcomeInRecords(live.session.records(), binding);
    if (alreadySettled !== undefined) {
      const now = this.#now();
      if (activeRun !== undefined) {
        this.#settleRun(activeRun, alreadySettled.state, alreadySettled.reasonCode, alreadySettled.data);
      } else {
        const won = this.#store.finishExecution(
          executionId,
          alreadySettled.state,
          alreadySettled.reasonCode,
          now
        );
        if (won) {
          this.#store.appendExecutionEvent({
            executionId,
            kind: 'terminal',
            data: alreadySettled.data,
            occurredAt: now,
            nativeEventId: `oar:${executionId}:recovery-terminal:${alreadySettled.state}`
          });
        }
      }
      const receipt: ExecutionRecoveryReceipt = {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        operationId: request.operationId,
        executionId,
        status: 'resolved',
        snapshot: this.#snapshot(this.#execution(executionId))
      };
      this.#store.setRecoveryReceipt(
        request.operationId,
        'resolved',
        JSON.stringify(receipt),
        this.#now()
      );
      return receipt;
    }

    if (live.session.status().value.kind !== 'running') {
      const receipt: ExecutionRecoveryReceipt = {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        operationId: request.operationId,
        executionId,
        status: 'rejected',
        reasonCode: 'recovery_native_unavailable'
      };
      this.#store.setRecoveryReceipt(
        request.operationId,
        'rejected',
        JSON.stringify(receipt),
        this.#now()
      );
      if (execution.nativeSessionId !== undefined) {
        this.#store.releaseRecoveryClaim(execution.nativeSessionId, executionId);
      }
      return receipt;
    }

    try {
      await live.session.abort();
      if (activeRun !== undefined) {
        await Promise.race([
          activeRun.settledPromise,
          new Promise<void>((resolve) => setTimeout(resolve, this.#recoveryTimeoutMs))
        ]);
      }
      const after = this.#execution(executionId);
      if (isTerminal(after.state)) {
        const receipt: ExecutionRecoveryReceipt = {
          contractVersion: WORKBENCH_CONTRACT_VERSION,
          operationId: request.operationId,
          executionId,
          status: 'resolved',
          snapshot: this.#snapshot(after)
        };
        this.#store.setRecoveryReceipt(
          request.operationId,
          'resolved',
          JSON.stringify(receipt),
          this.#now()
        );
        return receipt;
      }
      const receipt: ExecutionRecoveryReceipt = {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        operationId: request.operationId,
        executionId,
        status: 'unknown',
        reasonCode: 'recovery_timeout'
      };
      this.#store.setRecoveryReceipt(
        request.operationId,
        'unknown',
        JSON.stringify(receipt),
        this.#now()
      );
      return receipt;
    } catch {
      const receipt: ExecutionRecoveryReceipt = {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        operationId: request.operationId,
        executionId,
        status: 'unknown',
        reasonCode: 'recovery_failed'
      };
      this.#store.setRecoveryReceipt(
        request.operationId,
        'unknown',
        JSON.stringify(receipt),
        this.#now()
      );
      return receipt;
    }
  }

  async moveSession(
    reference: NativeSessionRef,
    directory: string
  ): Promise<NativeSessionMoveResult> {
    this.#assertOpen();
    assertUuid(reference.runtimeId, 'runtimeId');
    const row = this.#store.getSession(reference.sessionId);
    if (!row || row.runtimeId !== reference.runtimeId) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The owned native Session was not found.',
        'session_not_found'
      );
    }
    this.#authorizer.authorize('execution.move', {
      actor: 'local-owner',
      scopeId: row.scopeId,
      runtimeId: row.runtimeId,
      nativeSessionId: row.nativeSessionId,
      nativeSessionRef: reference,
      workspaceDirectory: row.directory,
      targetDirectory: directory
    });
    const moved = await this.#nativeSessions.moveSession(reference.sessionId, directory);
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
    this.#assertOpen();
    assertUuid(reference.runtimeId, 'runtimeId');
    const row = this.#store.getSession(reference.sessionId);
    if (!row || row.runtimeId !== reference.runtimeId) {
      return { status: 'refused', reasonCode: 'session_not_found' };
    }
    this.#authorizer.authorize('execution.move', {
      actor: 'local-owner',
      scopeId: row.scopeId,
      runtimeId: row.runtimeId,
      nativeSessionId: row.nativeSessionId,
      nativeSessionRef: reference,
      workspaceDirectory: row.directory,
      targetDirectory: directory
    });
    if (this.#nativeSessions.moveSessionForAttempt === undefined) {
      return { status: 'refused', reasonCode: 'oar_resume_cwd_unsupported' };
    }
    return this.#nativeSessions.moveSessionForAttempt(reference.sessionId, directory, attemptId);
  }

  async verifySessionMove(
    request: RuntimeSessionMoveVerificationRequest
  ): Promise<RuntimeSessionMoveVerification> {
    this.#assertOpen();
    assertUuid(request.reference.runtimeId, 'runtimeId');
    if (this.#nativeSessions.verifyMove === undefined) {
      return { status: 'rejected', reasonCode: 'session_move_unsupported' };
    }
    return this.#nativeSessions.verifyMove(request);
  }

  async executionTurnSnapshot(executionId: Uuid): Promise<ExecutionTurnSnapshot> {
    assertUuid(executionId, 'executionId');
    const execution = this.#execution(executionId);
    this.#authorizer.authorize('execution.turn-snapshot', {
      actor: 'local-owner',
      scopeId: execution.scopeId,
      runtimeId: execution.runtimeId,
      executionId: execution.executionId
    });
    return {
      executionId,
      source: 'native-turn-snapshot',
      status: 'unsupported',
      reasonCode: 'native_adapter_unsupported'
    };
  }

  async dispose(): Promise<void> {
    this.#closing = true;
    this.#closeController.abort();

    const runs = [...this.#activeRuns.values()];
    this.#activeRuns.clear();
    const now = this.#now();
    await Promise.allSettled(
      runs.map(async (run) => {
        if (!run.settled) {
          run.settled = true;
          run.unsubscribe();
          this.#store.updateExecutionState(run.executionId, 'unknown', 'runtime_closed', now);
          this.#store.appendExecutionEvent({
            executionId: run.executionId,
            kind: 'status',
            data: { state: 'unknown', reasonCode: 'runtime_closed' },
            occurredAt: now
          });
        }
        await run.cleanupImages();
        run.resolveSettled();
      })
    );

    // R1-14: Wait boundedly for any in-flight start() calls (prepare/image-write/dispatch)
    // to observe #closing and finish cleanup before disposing native sessions.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...this.#inFlightDispatches].map((item) => item.promise)),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.#terminationTimeoutMs);
          timer.unref?.();
        })
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    // Best-effort sweep of any temp input-images left by aborted in-flight writes.
    await fs
      .rm(path.join(this.#dataRoot, 'input-images'), { recursive: true, force: true })
      .catch(() => undefined);

    this.#executionHandles.clear();
    this.#ownedExecutions.clear();
    this.#prompting.clear();
    this.#pendingPreDispatchInterrupts.clear();
  }

  #execution(executionId: string): RuntimeExecutionRow {
    const row = this.#store.getExecution(executionId);
    if (!row) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        `Execution '${executionId}' was not found.`,
        'execution_not_found'
      );
    }
    return row;
  }

  #receipt(
    operationId: Uuid,
    status: ExecutionStartReceipt['status'],
    extra: Partial<Omit<ExecutionStartReceipt, 'contractVersion' | 'operationId' | 'status'>> = {}
  ): ExecutionStartReceipt {
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      operationId,
      status,
      ...extra
    };
  }

  #storedReceipt(operation: RuntimeOperationRow): ExecutionStartReceipt {
    return JSON.parse(operation.receiptJson!) as ExecutionStartReceipt;
  }

  #snapshot(row: RuntimeExecutionRow): ExecutionSnapshot {
    const preparation =
      row.preparationId === undefined ? undefined : this.#store.getPreparation(row.preparationId);
    const authSource: RuntimeAuthSource | undefined =
      preparation === undefined
        ? undefined
        : preparation.authSource === 'native_current'
          ? 'native_current'
          : 'workbench_credential';
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      executionId: row.executionId,
      runtimeId: row.runtimeId,
      state: row.state as ExecutionState,
      requestedModel: row.requestedModel,
      ...(authSource === undefined ? {} : { authSource }),
      ...(row.reportedModel === undefined ? {} : { reportedModel: row.reportedModel }),
      ...(row.nativeSessionId === undefined
        ? {}
        : {
            nativeSessionRef: {
              runtimeId: row.runtimeId,
              sessionId: row.nativeSessionId
            }
          }),
      lastEventSequence: row.lastEventSequence,
      ...(row.reasonCode === undefined ? {} : { reasonCode: row.reasonCode })
    };
  }

  #publicEvent(
    row: RuntimeExecutionEventRow,
    operationId: string,
    nativeSessionRef?: NativeSessionRef
  ): ExecutionEvent {
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      executionId: row.executionId,
      sequence: row.sequence,
      kind: row.kind as ExecutionEventKind,
      occurredAt: row.occurredAt,
      operationId,
      ...(nativeSessionRef === undefined ? {} : { nativeSessionRef }),
      data: row.data
    };
  }
}
