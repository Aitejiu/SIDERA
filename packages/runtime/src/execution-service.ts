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
  SIDERA_CONTRACT_VERSION,
  isReadableContractVersion,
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
  type RuntimeCompactionReceipt,
  type RuntimeCompactionRequest,
  type RuntimeExecutionRequest,
  type RuntimeHandoffTurn,
  type RuntimeInputImage,
  type RuntimeKindUsageSummaryRequest,
  type RuntimeNativeHistoricalUsageOptions,
  type RuntimeNativeSessionService,
  type RuntimeSessionMoveSubmission,
  type RuntimeSessionMoveVerification,
  type RuntimeSessionMoveVerificationRequest,
  type RuntimeUsageSummary,
  type RuntimeUsageSummaryRequest,
  type StopReceipt,
  type Uuid
} from './contracts.js';
import type { RuntimeExecutionGateway } from './module.js';
import { RuntimeModuleError } from './errors.js';
import {
  projectText as baseProjectText,
  projectValue,
  redactSecrets as baseRedactSecrets,
  redactText as baseRedactText
} from './event-projection.js';
import {
  extractProxySensitiveValues,
  redactProtocolValueWithSecrets,
  redactProxyUrlUserinfo,
  redactSensitiveStrings
} from './oar/fifo-mcp-handoff.js';
import type { OarExecutionPortProvider } from './execution-port.js';
import {
  readSessionContextUsage,
  resolvePreferredRuntimeInstallation
} from './installations.js';
import {
  prepareTurnSnapshot,
  snapshotFromCollectedFileChanges,
  type ObservedToolFileChange,
  type TurnSnapshotSession
} from './turn-snapshot-git.js';
import { getOarRuntimeCatalogEntry, isOarRuntimeKind } from './oar/catalog.js';
import { runWithSessionOpenSignal } from './oar/adapter.js';
import {
  DEFAULT_NATIVE_USAGE_CACHE_WINDOW_DAYS,
  NativeHistoricalUsageCache,
  readNativeHistoricalUsage,
  type NativeHistoricalUsageReadResult
} from './oar/native-usage-reader.js';
import { normalizeOarModelIdentity } from './oar/native-status-service.js';
import {
  accessibleWorkspace,
  stableHash,
  type OarLiveSessionHandle
} from './oar/session-service.js';
import {
  parseStrictIsoTimestamp,
  resolveUsageCacheHorizonStartMs,
  resolveUsageWindow,
  type RuntimeExecutionEventRow,
  type RuntimeExecutionRow,
  type RuntimeOperationRow,
  type RuntimeStore
} from './store.js';

function redactSecrets(value: string, secrets: readonly string[] = []): string {
  const withoutCaller =
    secrets.length > 0 ? redactSensitiveStrings(value, secrets) : value;
  return baseRedactSecrets(redactProxyUrlUserinfo(withoutCaller));
}

function redactText(value: string, secrets: readonly string[] = []): string {
  const withoutCaller =
    secrets.length > 0 ? redactSensitiveStrings(value, secrets) : value;
  return baseRedactText(redactProxyUrlUserinfo(withoutCaller));
}

const GENERIC_TOOL_NAMES: ReadonlySet<string> = new Set(['execute', 'other', 'tool', 'fetch']);
const TOOL_PROGRESS_PREFIX = /^(running|executing|processing|working|loading)\s*:\s*/i;

export interface AcpToolRename {
  readonly toolCallId: string;
  readonly name: string;
}

function acpToolCallIdOf(record: unknown): string | undefined {
  if (typeof record !== 'object' || record === null) return undefined;
  const raw = record as { readonly body?: { readonly native?: unknown } };
  const native = raw.body?.native;
  if (typeof native !== 'object' || native === null) return undefined;
  const params = (native as { readonly params?: unknown }).params;
  if (typeof params !== 'object' || params === null) return undefined;
  const update = (params as { readonly update?: unknown }).update;
  if (typeof update !== 'object' || update === null) return undefined;
  const id = (update as { readonly toolCallId?: unknown }).toolCallId;
  return typeof id === 'string' && id !== '' ? id : undefined;
}

/** Extracts a concrete ACP tool title from a raw frame when the first name was generic. */
export function acpToolRename(
  record: unknown,
  initialName: string,
  secrets: readonly string[] = []
): AcpToolRename | undefined {
  if (!GENERIC_TOOL_NAMES.has(initialName.toLowerCase())) return undefined;
  if (typeof record !== 'object' || record === null) return undefined;
  const raw = record as {
    readonly kind?: unknown;
    readonly body?: { readonly native?: unknown };
  };
  if (raw.kind !== 'frame') return undefined;
  const native = raw.body?.native;
  if (typeof native !== 'object' || native === null) return undefined;
  const params = (native as { readonly params?: unknown }).params;
  if (typeof params !== 'object' || params === null) return undefined;
  const update = (params as { readonly update?: unknown }).update;
  if (typeof update !== 'object' || update === null) return undefined;
  const fields = update as {
    readonly sessionUpdate?: unknown;
    readonly toolCallId?: unknown;
    readonly title?: unknown;
  };
  if (fields.sessionUpdate !== 'tool_call' && fields.sessionUpdate !== 'tool_call_update') {
    return undefined;
  }
  if (typeof fields.toolCallId !== 'string' || fields.toolCallId === '') return undefined;
  if (typeof fields.title !== 'string') return undefined;
  let title = fields.title.trim();
  while (TOOL_PROGRESS_PREFIX.test(title)) {
    title = title.replace(TOOL_PROGRESS_PREFIX, '').trim();
  }
  title = redactText(title, secrets).trim();
  if (title === '' || GENERIC_TOOL_NAMES.has(title.toLowerCase())) return undefined;
  return { toolCallId: fields.toolCallId, name: title };
}

function projectText(value: unknown, secrets: readonly string[] = []): string | undefined {
  const withoutCaller =
    typeof value === 'string' && secrets.length > 0
      ? redactSensitiveStrings(value, secrets)
      : value;
  return typeof withoutCaller === 'string'
    ? baseProjectText(redactProxyUrlUserinfo(withoutCaller))
    : baseProjectText(withoutCaller);
}

function projectValueWithSecrets(value: unknown, secrets: readonly string[] = []): unknown {
  const withoutCaller =
    secrets.length > 0 ? redactProtocolValueWithSecrets(value, secrets) : value;
  return projectValue(withoutCaller);
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_INPUT_IMAGES = 16;
const MAX_INPUT_IMAGE_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_HANDOFF_TURNS = 500;
const MAX_HANDOFF_TEXT_CHARS = 1_000_000;
const TERMINAL_STATES = new Set<ExecutionState>(['succeeded', 'failed', 'interrupted']);
const DEFAULT_DISPOSE_TIMEOUT_MS = 15_000;
const GLOBAL_USAGE_SCOPE_ID = '00000000-0000-4000-8000-000000000000';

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
}[] {  if (images === undefined || images.length === 0) return [];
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

function validateHandoffHistory(
  turns: readonly RuntimeHandoffTurn[] | undefined
): readonly RuntimeHandoffTurn[] | undefined {
  if (turns === undefined) return undefined;
  if (!Array.isArray(turns)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      "'handoffHistory' must be an array.",
      'invalid_request'
    );
  }
  if (turns.length > MAX_HANDOFF_TURNS) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `At most ${MAX_HANDOFF_TURNS} handoff turns are supported.`,
      'invalid_request'
    );
  }
  return turns.map((turn) => {
    if (
      typeof turn !== 'object' ||
      turn === null ||
      !Number.isInteger(turn.turnNumber) ||
      turn.turnNumber < 1 ||
      typeof turn.inputId !== 'string' ||
      !UUID_PATTERN.test(turn.inputId) ||
      typeof turn.userText !== 'string' ||
      turn.userText.length > MAX_HANDOFF_TEXT_CHARS ||
      typeof turn.assistantText !== 'string' ||
      turn.assistantText.length > MAX_HANDOFF_TEXT_CHARS ||
      (turn.fileChangesSummary !== undefined &&
        typeof turn.fileChangesSummary !== 'string') ||
      typeof turn.createdAt !== 'string'
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'A handoff turn is malformed.',
        'invalid_request'
      );
    }
    return {
      turnNumber: turn.turnNumber,
      inputId: turn.inputId,
      userText: turn.userText,
      assistantText: turn.assistantText,
      ...(turn.fileChangesSummary === undefined
        ? {}
        : { fileChangesSummary: turn.fileChangesSummary }),
      createdAt: turn.createdAt
    };
  });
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

function usageDeltaKey(
  delta: TurnTokenDelta,
  contextUsage?: { readonly contextTokens?: number; readonly contextWindow?: number }
): string {
  return JSON.stringify([
    delta.input,
    delta.output,
    delta.reasoning ?? null,
    delta.cacheRead ?? null,
    delta.cacheWrite ?? null,
    contextUsage?.contextTokens ?? null,
    contextUsage?.contextWindow ?? null
  ]);
}

function usageContextOnlyKey(contextUsage: {
  readonly contextTokens?: number;
  readonly contextWindow?: number;
}): string {
  return JSON.stringify(['context', contextUsage.contextTokens ?? null, contextUsage.contextWindow ?? null]);
}

function formatUsageEventData(
  delta: TurnTokenDelta,
  contextUsage?: { readonly contextTokens?: number; readonly contextWindow?: number }
): Record<string, unknown> {
  const tokens: Record<string, number> = {
    input: delta.input,
    output: delta.output,
    ...(delta.reasoning === undefined ? {} : { reasoning: delta.reasoning }),
    ...(delta.cacheRead === undefined ? {} : { cacheRead: delta.cacheRead }),
    ...(delta.cacheWrite === undefined ? {} : { cacheWrite: delta.cacheWrite })
  };
  return {
    usage: { tokens },
    ...tokens,
    ...(contextUsage?.contextTokens === undefined
      ? {}
      : { contextTokens: contextUsage.contextTokens }),
    ...(contextUsage?.contextWindow === undefined
      ? {}
      : { contextWindow: contextUsage.contextWindow })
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

const MAX_DISPATCH_ERROR_MESSAGE_CHARS = 1_000;

function extractSanitizedErrorMessage(
  error: unknown,
  callerSecrets: readonly string[]
): string | undefined {
  const raw =
    error instanceof Error ? error.message : typeof error === 'string' ? error : undefined;
  if (raw === undefined) return undefined;
  const normalized = redactText(raw, callerSecrets).replace(/\s+/g, ' ').trim();
  if (normalized === '') return undefined;
  return normalized.length <= MAX_DISPATCH_ERROR_MESSAGE_CHARS
    ? normalized
    : `${normalized.slice(0, MAX_DISPATCH_ERROR_MESSAGE_CHARS - 1)}…`;
}

function combineAbortSignals(first: AbortSignal, second: AbortSignal): AbortSignal {
  return first === second ? first : AbortSignal.any([first, second]);
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  onLateResolve?: (value: T) => void | Promise<void>
): Promise<T> {
  const makeAbortError = (): RuntimeModuleError =>
    new RuntimeModuleError(
      'runtime_unavailable',
      'Execution was interrupted before dispatch.',
      'interrupted_before_dispatch'
    );
  const attachLateCleanup = (): void => {
    promise.then(
      (value) => {
        if (onLateResolve !== undefined) {
          Promise.resolve(onLateResolve(value)).catch(() => undefined);
        }
      },
      () => undefined
    );
  };
  if (signal.aborted) {
    attachLateCleanup();
    return Promise.reject(makeAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      reject(makeAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        if (settled) {
          if (onLateResolve !== undefined) {
            Promise.resolve(onLateResolve(value)).catch(() => undefined);
          }
          return;
        }
        settled = true;
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        reject(error);
      }
    );
  });
}

class DefiniteDispatchRejected extends Error {
  readonly reasonCode: string;
  readonly busy: boolean;
  constructor(reasonCode: string, message: string, busy: boolean) {
    super(message);
    this.name = 'DefiniteDispatchRejected';
    this.reasonCode = reasonCode;
    this.busy = busy;
  }
}

const DEFINITE_NON_DELIVERY_REJECTION_CODES = new Set<string>([
  'aborted',
  'busy',
  'no_active_turn',
  'not_queued',
  'unsupported',
  'runtime_refused',
  'session_not_found'
]);

interface ExecutionHandleBinding {
  readonly handleId: string;
  readonly nativeSessionId: string;
  readonly nativeInputId: string;
  readonly delivery: 'prompt' | 'steer' | 'queue';
  readonly afterSeq: number;
  readonly preparationId: string;
  readonly startedWhileSessionRunning: boolean;
  readonly callerSecrets?: readonly string[];
}

interface InFlightDispatchEntry {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  claimInfo?: {
    readonly executionId: string;
    readonly operationId: string;
    readonly runtimeId: string;
    nativeSessionId?: string;
  };
}

interface InFlightCompactionEntry {
  readonly operationId: string;
  readonly runtimeId: string;
  readonly nativeSessionId: string;
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

interface ActiveExecutionRun {
  readonly executionId: string;
  readonly operationId: string;
  readonly runtimeId: string;
  readonly workspaceDirectory: string;
  readonly nativeSessionId: string;
  readonly nativeInputId: string;
  readonly delivery: 'prompt' | 'steer' | 'queue';
  readonly startedWhileSessionRunning: boolean;
  readonly live: OarLiveSessionHandle;
  readonly baselineUsage: TokenTotals | null;
  readonly unsubscribe: () => void;
  readonly cleanupImages: () => Promise<void>;
  readonly snapshotSession: TurnSnapshotSession;
  readonly collectedFileChanges: ObservedToolFileChange[];
  readonly settledPromise: Promise<void>;
  readonly resolveSettled: () => void;
  settled: boolean;
  dispatchAccepted: boolean;
  exitedBeforeAcceptance?: { readonly code: number | null; readonly reason?: string };
  observedOwnTurnActive: boolean;
  observedPriorTurnEnded: boolean;
  accumulatedText: string;
  eventCounter: number;
  lastUsageKey: string | undefined;
  lastContextUsageKey: string | undefined;
  usageEmitSeq: number;
  emittedUsage: boolean;
  reportedModel: ModelSelection | undefined;
  reportedVariant: string | undefined;
  readonly toolNames: Map<string, string>;
  readonly toolRenames: Set<string>;
  readonly callerSecrets: readonly string[];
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
            message: redactText(body.outcome.reason, binding.callerSecrets)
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
            ...(body.message === undefined
              ? {}
              : { message: redactText(body.message, binding.callerSecrets) })
          }
        };
      }
    }
  }
  return undefined;
}

/**
 * R2-08 / R3-03: Proves from `session.records()` after `binding.afterSeq` whether the
 * target execution's `nativeInputId` has actually become active (and has not yet
 * reached a terminal outcome) on its bound handle. When `startedWhileSessionRunning`
 * or `delivery === 'queue'`, ONLY an explicit `inputIds` match on `turn_active`
 * proves ownership — unattributed `turn_active` (as emitted by Codex) NEVER counts.
 */
function isTargetInputActiveInRecords(
  records: readonly OarRecord[],
  binding: ExecutionHandleBinding
): boolean {
  const mustWaitForOwnAttribution =
    binding.startedWhileSessionRunning || binding.delivery === 'queue';
  let targetActive = false;
  let targetEnded = false;
  for (const rec of records) {
    if (rec.seq <= binding.afterSeq) continue;
    if (rec.sessionId !== binding.nativeSessionId || rec.agentPath.length > 0) continue;
    for (const body of eventsOf(rec)) {
      if (body.kind === 'turn_active') {
        const ids = eventInputIdsOf(body);
        if (ids !== undefined) {
          if (ids.includes(binding.nativeInputId)) {
            targetActive = true;
            targetEnded = false;
          }
        } else if (!mustWaitForOwnAttribution) {
          targetActive = true;
          targetEnded = false;
        }
        continue;
      }
      if (body.kind === 'turn_ended' || body.kind === 'input_dropped') {
        const ids = eventInputIdsOf(body);
        if (ids !== undefined) {
          if (ids.includes(binding.nativeInputId)) {
            targetActive = false;
            targetEnded = true;
          }
        } else if (!mustWaitForOwnAttribution && targetActive) {
          targetActive = false;
          targetEnded = true;
        }
      }
    }
  }
  return targetActive && !targetEnded;
}

export interface ExecutionServiceOptions {
  readonly store: RuntimeStore;
  readonly nativeSessions: RuntimeNativeSessionService;
  readonly ports: OarExecutionPortProvider;
  readonly dataRoot: string;
  readonly authorizer: RuntimeAuthorizer;
  readonly nativeHistoricalUsage?: RuntimeNativeHistoricalUsageOptions;
  readonly nativeDataDirectory?: string;
  readonly codexHomeDirectory?: string;
  readonly codexEnvironment?: Readonly<Record<string, string>>;
  readonly claudeConfigDirectory?: string;
  readonly claudeEnvironment?: Readonly<Record<string, string>>;
  readonly piAgentDirectory?: string;
  readonly piEnvironment?: Readonly<Record<string, string>>;
  readonly runtimeEnvironmentOverrides?: Readonly<Record<string, Readonly<Record<string, string>>>>;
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
  readonly #nativeHistoricalUsage: RuntimeNativeHistoricalUsageOptions;
  readonly #nativeUsageOverrides: {
    readonly nativeDataDirectory?: string;
    readonly codexHomeDirectory?: string;
    readonly codexEnvironment?: Readonly<Record<string, string>>;
    readonly claudeConfigDirectory?: string;
    readonly claudeEnvironment?: Readonly<Record<string, string>>;
    readonly piAgentDirectory?: string;
    readonly piEnvironment?: Readonly<Record<string, string>>;
    readonly runtimeEnvironmentOverrides?: Readonly<
      Record<string, Readonly<Record<string, string>>>
    >;
  };
  readonly #now: () => string;
  readonly #idFactory: () => string;
  readonly #maxActiveExecutions: number;
  readonly #recoveryTimeoutMs: number;
  readonly #terminationTimeoutMs: number;
  readonly #activeRuns = new Map<string, ActiveExecutionRun>();
  readonly #executionHandles = new Map<string, ExecutionHandleBinding>();
  readonly #pendingPreDispatchInterrupts = new Set<string>();
  readonly #inFlightDispatchAborts = new Map<string, AbortController>();
  readonly #ownedExecutions = new Set<string>();
  readonly #inFlightDispatches = new Set<InFlightDispatchEntry>();
  readonly #inFlightSettlements = new Set<Promise<void>>();
  readonly #inFlightUsageSummaries = new Set<Promise<unknown>>();
  readonly #inFlightCompactions = new Set<InFlightCompactionEntry>();
  readonly #nativeUsageCache = new NativeHistoricalUsageCache();
  readonly #closeController = new AbortController();
  #closing = false;
  #disposed = false;

  constructor(options: ExecutionServiceOptions) {
    this.#store = options.store;
    this.#nativeSessions = options.nativeSessions;
    this.#ports = options.ports;
    this.#dataRoot = options.dataRoot;
    this.#authorizer = options.authorizer;
    this.#nativeHistoricalUsage = options.nativeHistoricalUsage ?? { enabled: false };
    this.#nativeUsageOverrides = {
      ...(options.nativeDataDirectory === undefined
        ? {}
        : { nativeDataDirectory: options.nativeDataDirectory }),
      ...(options.codexHomeDirectory === undefined
        ? {}
        : { codexHomeDirectory: options.codexHomeDirectory }),
      ...(options.codexEnvironment === undefined
        ? {}
        : { codexEnvironment: options.codexEnvironment }),
      ...(options.claudeConfigDirectory === undefined
        ? {}
        : { claudeConfigDirectory: options.claudeConfigDirectory }),
      ...(options.claudeEnvironment === undefined
        ? {}
        : { claudeEnvironment: options.claudeEnvironment }),
      ...(options.piAgentDirectory === undefined
        ? {}
        : { piAgentDirectory: options.piAgentDirectory }),
      ...(options.piEnvironment === undefined ? {} : { piEnvironment: options.piEnvironment }),
      ...(options.runtimeEnvironmentOverrides === undefined
        ? {}
        : { runtimeEnvironmentOverrides: options.runtimeEnvironmentOverrides })
    };
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#idFactory = options.idFactory ?? randomUUID;
    this.#maxActiveExecutions = Math.max(1, options.maxActiveExecutions ?? 8);
    this.#recoveryTimeoutMs = Math.max(100, options.recoveryTimeoutMs ?? 15_000);
    this.#terminationTimeoutMs = Math.max(
      50,
      options.terminationTimeoutMs ?? DEFAULT_DISPOSE_TIMEOUT_MS
    );
    this.#store.recoverInterruptedCompactions(this.#now());
  }

  #assertOpen(): void {
    if (this.#closing || this.#disposed) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The runtime execution gateway is closing.',
        'runtime_closed'
      );
    }
  }

  async #trackDispatch<T>(fn: (entry: InFlightDispatchEntry) => Promise<T>): Promise<T> {
    this.#assertOpen();
    let resolve!: () => void;
    const promise = new Promise<void>((res) => {
      resolve = res;
    });
    const entry: InFlightDispatchEntry = { promise, resolve };
    this.#inFlightDispatches.add(entry);
    try {
      return await fn(entry);
    } finally {
      this.#inFlightDispatches.delete(entry);
      resolve();
    }
  }

  async start(request: RuntimeExecutionRequest): Promise<ExecutionStartReceipt> {
    return this.#trackDispatch((entry) => this.#start(request, entry));
  }

  async #start(
    request: RuntimeExecutionRequest,
    inFlightEntry: InFlightDispatchEntry
  ): Promise<ExecutionStartReceipt> {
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

    if (
      request.sessionEnvironment !== undefined &&
      (typeof request.sessionEnvironment !== 'object' ||
        request.sessionEnvironment === null ||
        Array.isArray(request.sessionEnvironment))
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'sessionEnvironment' must be a plain object.",
        'invalid_request'
      );
    }
    if (request.prependPath !== undefined && !Array.isArray(request.prependPath)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'prependPath' must be an array of strings.",
        'invalid_request'
      );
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
    const handoffHistory = validateHandoffHistory(request.handoffHistory);
    const canonicalRequest: RuntimeExecutionRequest = {
      ...request,
      workspaceDirectory,
      ...(handoffHistory === undefined ? {} : { handoffHistory })
    };
    const {
      sessionEnvironment: _omittedSessionEnv,
      prependPath: _omittedPrependPath,
      ...hashableCanonicalRequest
    } = canonicalRequest;
    // R1-11: Exact OAR-1 baseline requestHash compatibility for persisted SQLite
    // `runtime_operations` rows (default `prompt` omits `delivery`), excluding
    // ephemeral per-turn caller environment / PATH injection.
    const requestHash = stableHash({
      ...hashableCanonicalRequest,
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
          inFlightEntry.claimInfo = {
            executionId: stored.executionId,
            operationId: request.operationId,
            runtimeId: request.runtimeId,
            ...(request.nativeSessionRef === undefined
              ? {}
              : { nativeSessionId: request.nativeSessionRef.sessionId })
          };
          return this.#dispatchClaimed(stored.executionId, canonicalRequest, inFlightEntry);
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

    if (claim.status === 'operation_conflict') {
      return this.#receipt(request.operationId, 'rejected', {
        reasonCode: 'operation_conflict'
      });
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
    inFlightEntry.claimInfo = {
      executionId,
      operationId: request.operationId,
      runtimeId: request.runtimeId,
      ...(request.nativeSessionRef === undefined
        ? {}
        : { nativeSessionId: request.nativeSessionRef.sessionId })
    };
    return this.#dispatchClaimed(executionId, canonicalRequest, inFlightEntry);
  }

  async #dispatchClaimed(
    executionId: string,
    request: RuntimeExecutionRequest,
    inFlightEntry: InFlightDispatchEntry
  ): Promise<ExecutionStartReceipt> {
    const dispatchAbort = new AbortController();
    this.#inFlightDispatchAborts.set(executionId, dispatchAbort);
    if (this.#pendingPreDispatchInterrupts.has(executionId)) {
      dispatchAbort.abort('interrupted_before_dispatch');
    }
    const callerSecrets = extractProxySensitiveValues(
      request.settings.permissionProfile === 'builder_readonly'
        ? undefined
        : request.sessionEnvironment
    );
    try {
      return await this.#dispatch(executionId, request, inFlightEntry, dispatchAbort);
    } catch (error) {
      if (this.#disposed) {
        this.#ownedExecutions.delete(executionId);
        this.#executionHandles.delete(executionId);
        return this.#receipt(request.operationId, 'unknown', {
          executionId,
          reasonCode: 'runtime_closed',
          ...(inFlightEntry.claimInfo?.nativeSessionId === undefined
            ? {}
            : {
                nativeSessionRef: {
                  runtimeId: request.runtimeId,
                  sessionId: inFlightEntry.claimInfo.nativeSessionId
                }
              })
        });
      }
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
        this.#executionHandles.delete(executionId);
        return this.#storedReceipt(operation);
      }
      if (error instanceof PreDispatchInterruptedSettled) {
        this.#ownedExecutions.delete(executionId);
        this.#executionHandles.delete(executionId);
        this.#pendingPreDispatchInterrupts.delete(executionId);
        return error.receipt;
      }
      if (error instanceof DispatchOutcomeUnknownSettled) {
        this.#ownedExecutions.delete(executionId);
        return error.receipt;
      }
      if (
        !this.#closing &&
        !this.#disposed &&
        this.#pendingPreDispatchInterrupts.has(executionId)
      ) {
        try {
          await this.#assertNotInterruptedBeforeDispatch(
            executionId,
            request,
            async () => undefined
          );
        } catch (settledError) {
          if (settledError instanceof PreDispatchInterruptedSettled) {
            this.#ownedExecutions.delete(executionId);
            this.#executionHandles.delete(executionId);
            this.#pendingPreDispatchInterrupts.delete(executionId);
            return settledError.receipt;
          }
          throw settledError;
        }
      }
      if (error instanceof DefiniteDispatchRejected) {
        const execution = this.#store.getExecution(executionId);
        const ref =
          execution?.nativeSessionId === undefined
            ? request.nativeSessionRef
            : { runtimeId: execution.runtimeId, sessionId: execution.nativeSessionId };
        const receipt = this.#receipt(
          request.operationId,
          error.busy ? 'busy' : 'rejected',
          {
            reasonCode: error.reasonCode,
            ...(execution === undefined ? {} : { executionId }),
            ...(ref === undefined ? {} : { nativeSessionRef: ref })
          }
        );
        const now = this.#now();
        const settled = this.#store.commitDispatchFailure({
          executionId,
          operationId: request.operationId,
          operationStatus: error.busy ? 'busy' : 'failed',
          executionState: 'failed',
          reasonCode: error.reasonCode,
          releaseClaim: true,
          clearInputIntent: true,
          receipt: receipt as unknown as Readonly<Record<string, unknown>>,
          now
        });
        if (
          !error.busy &&
          settled.status === 'written' &&
          execution !== undefined &&
          !isTerminal(execution.state)
        ) {
          const errorMessage = extractSanitizedErrorMessage(error, callerSecrets);
          this.#store.appendExecutionEvent({
            executionId,
            kind: 'terminal',
            data: {
              outcome: 'failed',
              reasonCode: error.reasonCode,
              ...(errorMessage === undefined ? {} : { message: errorMessage, errorMessage })
            },
            occurredAt: now,
            nativeEventId: `local:dispatch-failed:${executionId}`
          });
        }
        this.#ownedExecutions.delete(executionId);
        this.#executionHandles.delete(executionId);
        if (settled.status === 'winner') {
          return this.#storedReceipt(settled.operation);
        }
        return receipt;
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
      const now = this.#now();
      const settled = this.#store.commitDispatchFailure({
        executionId,
        operationId: request.operationId,
        operationStatus: busy ? 'busy' : closed ? 'unknown' : 'failed',
        executionState: closed ? 'unknown' : 'failed',
        reasonCode,
        releaseClaim: !closed,
        receipt: receipt as unknown as Readonly<Record<string, unknown>>,
        now
      });
      if (
        status === 'rejected' &&
        settled.status === 'written' &&
        execution !== undefined &&
        !isTerminal(execution.state)
      ) {
        const errorMessage = extractSanitizedErrorMessage(error, callerSecrets);
        this.#store.appendExecutionEvent({
          executionId,
          kind: 'terminal',
          data: {
            outcome: 'failed',
            reasonCode,
            ...(errorMessage === undefined ? {} : { message: errorMessage, errorMessage })
          },
          occurredAt: now,
          nativeEventId: `local:dispatch-failed:${executionId}`
        });
      }
      this.#ownedExecutions.delete(executionId);
      if (!closed) {
        this.#executionHandles.delete(executionId);
      }
      if (settled.status === 'winner') {
        return this.#storedReceipt(settled.operation);
      }
      return receipt;
    } finally {
      if (this.#inFlightDispatchAborts.get(executionId) === dispatchAbort) {
        this.#inFlightDispatchAborts.delete(executionId);
      }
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
    request: RuntimeExecutionRequest,
    inFlightEntry: InFlightDispatchEntry,
    dispatchAbort: AbortController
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

    const preparation = await raceWithAbort(
      runWithSessionOpenSignal(dispatchAbort.signal, () =>
        this.#nativeSessions.prepare({
          runtimeId: request.runtimeId,
          scopeId,
          workspaceDirectory: request.workspaceDirectory,
          settings: request.settings
        })
      ),
      dispatchAbort.signal
    );
    await this.#assertNotInterruptedBeforeDispatch(executionId, request, async () => undefined);

    const isBuilderReadOnly = request.settings.permissionProfile === 'builder_readonly';
    const sessionEnvironment = isBuilderReadOnly ? undefined : request.sessionEnvironment;
    const prependPath = isBuilderReadOnly ? undefined : request.prependPath;
    const callerSecrets = extractProxySensitiveValues(sessionEnvironment);

    let live: OarLiveSessionHandle;
    let createdNewSessionHandle = false;
    if (resumeRef === undefined) {
      const created = await raceWithAbort(
        runWithSessionOpenSignal(dispatchAbort.signal, () =>
          this.#nativeSessions.createSession({
            preparationId: preparation.preparationId,
            ...(request.handoffHistory === undefined
              ? {}
              : { handoffHistory: request.handoffHistory }),
            ...(sessionEnvironment === undefined ? {} : { sessionEnvironment }),
            ...(prependPath === undefined ? {} : { prependPath })
          })
        ),
        dispatchAbort.signal,
        async (lateCreated) => {
          const lateHandle = this.#ports.getExistingLiveSession(lateCreated.nativeSessionId);
          if (lateHandle !== undefined) {
            await lateHandle.dispose().catch(() => undefined);
          }
        }
      );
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
        const openSignal = combineAbortSignals(this.#closeController.signal, dispatchAbort.signal);
        live = await raceWithAbort(
          this.#ports.openLiveSession(resumeRef.sessionId, preparation.preparationId, {
            signal: openSignal,
            ...(sessionEnvironment === undefined ? {} : { sessionEnvironment }),
            ...(prependPath === undefined ? {} : { prependPath })
          }),
          dispatchAbort.signal
        );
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

    if (inFlightEntry.claimInfo !== undefined) {
      inFlightEntry.claimInfo.nativeSessionId = live.nativeSessionId;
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

    // R2-05 & R2-07: Final pre-dispatch validation & durable `native_input_id`
    // intent write run completely synchronously with ZERO `await` between gate
    // check and `live.session.prompt/steer/queue`, eliminating any microtask gap
    // where an interrupt or close could race past the check.
    const delivery = request.input.delivery ?? 'prompt';
    if (delivery === 'steer' && live.session.steer === undefined) {
      await cleanupImages();
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The selected runtime session does not support mid-turn steer.',
        'steer_unsupported'
      );
    }

    if (
      live.disposed ||
      live.exited ||
      live.session.records().some((rec) => rec.kind === 'response' && rec.body.kind === 'exited')
    ) {
      await cleanupPrePrompt();
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native session exited before input dispatch.',
        'runtime_exited'
      );
    }

    const snapshotSession = await raceWithAbort(
      prepareTurnSnapshot({
        workspaceDirectory: request.workspaceDirectory,
        signal: combineAbortSignals(this.#closeController.signal, dispatchAbort.signal)
      }),
      dispatchAbort.signal,
      (lateSnapshot) => {
        lateSnapshot.cleanup();
      }
    );
    const cleanupPrePromptWithSnapshot = async (): Promise<void> => {
      snapshotSession.cleanup();
      await cleanupPrePrompt();
    };

    await this.#assertNotInterruptedBeforeDispatch(
      executionId,
      request,
      cleanupPrePromptWithSnapshot
    );

    if (
      live.disposed ||
      live.exited ||
      live.session.records().some((rec) => rec.kind === 'response' && rec.body.kind === 'exited')
    ) {
      await cleanupPrePromptWithSnapshot();
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native session exited before input dispatch.',
        'runtime_exited'
      );
    }

    const nativeInputId = this.#idFactory();
    const intentRecorded =
      !this.#closing &&
      !this.#disposed &&
      !this.#pendingPreDispatchInterrupts.has(executionId) &&
      this.#store.tryRecordExecutionDispatchIntent({
        executionId,
        operationId: request.operationId,
        nativeInputId,
        now: this.#now()
      });

    if (!intentRecorded) {
      await this.#assertNotInterruptedBeforeDispatch(
        executionId,
        request,
        cleanupPrePromptWithSnapshot
      );
      await cleanupPrePromptWithSnapshot();
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Execution lost ownership before native dispatch.',
        'execution_preparation_failed'
      );
    }

    // Everything from here through invoking `prompt`/`steer`/`queue` executes in
    // one unbroken synchronous turn (ZERO `await`s!).
    const recordsBefore = live.session.records();
    const afterSeq =
      recordsBefore.length > 0 ? recordsBefore[recordsBefore.length - 1]!.seq : -1;
    const baselineUsage = live.session.usage().value.total;
    const startedWhileSessionRunning = live.session.status().value.kind === 'running';

    // R1-13: Bind this execution strictly to this handleId, delivery & afterSeq.
    this.#executionHandles.set(executionId, {
      handleId: live.handleId,
      nativeSessionId: live.nativeSessionId,
      nativeInputId,
      delivery,
      afterSeq,
      preparationId: preparation.preparationId,
      startedWhileSessionRunning,
      ...(callerSecrets.length === 0 ? {} : { callerSecrets })
    });

    let resolveSettled!: () => void;
    const settledPromise = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });

    const cleanupImagesAndSnapshot = async (): Promise<void> => {
      snapshotSession.cleanup();
      await cleanupImages();
    };

    const activeRun: ActiveExecutionRun = {
      executionId,
      operationId: request.operationId,
      runtimeId: request.runtimeId,
      workspaceDirectory: request.workspaceDirectory,
      nativeSessionId: live.nativeSessionId,
      nativeInputId,
      delivery,
      startedWhileSessionRunning,
      live,
      baselineUsage,
      unsubscribe: () => undefined,
      cleanupImages: cleanupImagesAndSnapshot,
      snapshotSession,
      collectedFileChanges: [],
      settledPromise,
      resolveSettled,
      settled: false,
      dispatchAccepted: false,
      observedOwnTurnActive: false,
      observedPriorTurnEnded: false,
      accumulatedText: '',
      eventCounter: 0,
      lastUsageKey: undefined,
      lastContextUsageKey: undefined,
      usageEmitSeq: 0,
      emittedUsage: false,
      reportedModel: undefined,
      reportedVariant: undefined,
      toolNames: new Map(),
      toolRenames: new Set(),
      callerSecrets
    };

    // Record any model/effort already reported by the session at open time.
    this.#recordModelObservation(activeRun, live.session.model().value, live.session.effort().value);

    const unsubscribeEvents = live.session.events(
      (event) => this.#onOarEvent(activeRun, event),
      { cursor: { sessionId: live.nativeSessionId, afterSeq } }
    );
    let unsubscribeRaw = (): void => undefined;
    if (typeof live.session.rawEvents === 'function') {
      try {
        unsubscribeRaw = live.session.rawEvents((record) =>
          this.#onOarRawEvent(activeRun, record)
        );
      } catch {
        unsubscribeRaw = () => undefined;
      }
    }
    (activeRun as { unsubscribe: () => void }).unsubscribe = () => {
      unsubscribeEvents();
      unsubscribeRaw();
    };
    this.#activeRuns.set(executionId, activeRun);

    const inputOptions = {
      inputId: nativeInputId,
      ...(oarImages.length === 0 ? {} : { images: oarImages })
    };

    const dispatchPromise =
      delivery === 'steer'
        ? live.session.steer!(request.input.text, inputOptions)
        : delivery === 'queue'
          ? live.session.queue(request.input.text, inputOptions)
          : live.session.prompt(request.input.text, inputOptions);

    let outcome;
    try {
      outcome = await dispatchPromise;
    } catch {
      // R1-10 / R2-07: Unclassified transport/exception after persisting nativeInputId cannot prove
      // the runtime did NOT receive the input -> preserve nativeInputId & session claim as unknown!
      activeRun.settled = true;
      activeRun.unsubscribe();
      this.#activeRuns.delete(executionId);
      await activeRun.cleanupImages();
      activeRun.resolveSettled();

      const reasonCode = this.#closing ? 'runtime_closed' : 'dispatch_outcome_unknown';
      const receipt = this.#receipt(request.operationId, 'unknown', {
        executionId,
        nativeSessionRef: { runtimeId: request.runtimeId, sessionId: live.nativeSessionId },
        reasonCode
      });
      if (this.#disposed) {
        throw new DispatchOutcomeUnknownSettled(receipt);
      }
      const now = this.#now();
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

    if (outcome.kind === 'rejected') {
      activeRun.settled = true;
      activeRun.unsubscribe();
      this.#activeRuns.delete(executionId);
      await activeRun.cleanupImages();
      activeRun.resolveSettled();

      // R2-07: Only proven pre-execution rejection codes may clear `native_input_id`
      // and release the claim. Post-send disconnects (`runtime_exited`, `error`,
      // `session_released`, `disposed`) cannot prove non-delivery and MUST stay unknown!
      if (DEFINITE_NON_DELIVERY_REJECTION_CODES.has(outcome.code)) {
        this.#executionHandles.delete(executionId);
        const reasonCode =
          outcome.code === 'busy'
            ? 'session_busy'
            : outcome.code === 'unsupported' && oarImages.length > 0
              ? 'image_input_unsupported'
              : outcome.code === 'session_not_found'
                ? 'session_resume_not_found'
                : (outcome.failure ?? outcome.code);
        throw new DefiniteDispatchRejected(
          reasonCode,
          redactText(outcome.reason, callerSecrets),
          outcome.code === 'busy'
        );
      }

      const reasonCode = this.#closing ? 'runtime_closed' : 'dispatch_outcome_unknown';
      const receipt = this.#receipt(request.operationId, 'unknown', {
        executionId,
        nativeSessionRef: { runtimeId: request.runtimeId, sessionId: live.nativeSessionId },
        reasonCode
      });
      if (this.#disposed) {
        throw new DispatchOutcomeUnknownSettled(receipt);
      }
      const now = this.#now();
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

    // R1-14 / R2-09: If close() started while prompt/steer/queue was in-flight, settle as
    // unknown/runtime_closed (keeping claim) and NEVER write accepted after close!
    if (this.#closing || this.#disposed) {
      activeRun.settled = true;
      activeRun.unsubscribe();
      this.#activeRuns.delete(executionId);
      await activeRun.cleanupImages();
      activeRun.resolveSettled();
      const receipt = this.#receipt(request.operationId, 'unknown', {
        executionId,
        nativeSessionRef: { runtimeId: request.runtimeId, sessionId: live.nativeSessionId },
        reasonCode: 'runtime_closed'
      });
      if (this.#disposed) {
        throw new DispatchOutcomeUnknownSettled(receipt);
      }
      const now = this.#now();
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

    activeRun.dispatchAccepted = true;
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

    // R3-02: If the native process exited while `accepted` was already in flight (without
    // emitting `turn_ended`), converge to `failed / runtime_exited` now that acceptance is recorded.
    if (!activeRun.settled && activeRun.live.exited) {
      const exitInfo = activeRun.exitedBeforeAcceptance;
      this.#settleRun(activeRun, 'failed', 'runtime_exited', {
        outcome: 'failed',
        reasonCode: 'runtime_exited',
        ...(exitInfo === undefined || exitInfo.code === null ? {} : { exitCode: exitInfo.code }),
        ...(exitInfo?.reason === undefined
          ? {}
          : { message: redactText(exitInfo.reason, activeRun.callerSecrets) })
      });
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

  #emitUsageIfChanged(
    run: ActiveExecutionRun,
    explicitTotals?: TokenTotals
  ): void {
    const contextUsage = readSessionContextUsage(run.live.session);
    const contextKey =
      contextUsage === undefined ? undefined : usageContextOnlyKey(contextUsage);
    const contextChanged = contextKey !== undefined && run.lastContextUsageKey !== contextKey;
    const totals = run.live.session.usage().value.total ?? explicitTotals;
    const delta = computeTokenDelta(totals, run.baselineUsage);
    if (delta !== undefined) {
      const key = usageDeltaKey(delta, contextUsage);
      if (run.lastUsageKey !== key || contextChanged) {
        run.lastUsageKey = key;
        if (contextKey !== undefined) run.lastContextUsageKey = contextKey;
        run.usageEmitSeq += 1;
        run.emittedUsage = true;
        this.#store.appendExecutionEvent({
          executionId: run.executionId,
          kind: 'usage',
          data: formatUsageEventData(delta, contextUsage),
          occurredAt: this.#now(),
          nativeEventId: `oar:${run.executionId}:usage:${run.usageEmitSeq}`
        });
      }
      return;
    }
    if (contextChanged) {
      run.lastContextUsageKey = contextKey;
      run.usageEmitSeq += 1;
      run.emittedUsage = true;
      this.#store.appendExecutionEvent({
        executionId: run.executionId,
        kind: 'usage',
        data: { ...contextUsage },
        occurredAt: this.#now(),
        nativeEventId: `oar:${run.executionId}:usage:${run.usageEmitSeq}`
      });
    }
  }

  #onOarRawEvent(run: ActiveExecutionRun, record: OarRecord): void {
    if (run.settled || this.#closing) return;
    if (record.sessionId !== run.nativeSessionId) return;
    const initial = run.toolNames.get(
      typeof record === 'object' && record !== null && record.kind === 'frame'
        ? acpToolCallIdOf(record) ?? ''
        : ''
    );
    if (initial === undefined || initial === '') return;
    const rename = acpToolRename(record, initial, run.callerSecrets);
    if (rename === undefined) return;
    const resolvedName = redactText(rename.name, run.callerSecrets).trim();
    if (resolvedName === '') return;
    const key = `${rename.toolCallId}\0${resolvedName}`;
    if (run.toolRenames.has(key)) return;
    run.toolRenames.add(key);
    run.toolNames.set(rename.toolCallId, resolvedName);
    this.#store.appendExecutionEvent({
      executionId: run.executionId,
      kind: 'tool.update',
      data: { toolCallId: rename.toolCallId, name: resolvedName },
      occurredAt: this.#now(),
      nativeEventId: `oar:${run.executionId}:raw:tool_name:${rename.toolCallId}:${stableHash(resolvedName).slice(0, 16)}`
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
        const text = redactText(event.text, run.callerSecrets);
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
                delta: redactText(event.content.text, run.callerSecrets),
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
        const displayName = redactText(event.toolName ?? event.tool, run.callerSecrets);
        run.toolNames.set(event.callId, displayName);
        this.#store.appendExecutionEvent({
          executionId: run.executionId,
          kind: 'tool.start',
          data: {
            toolCallId: event.callId,
            name: displayName,
            tool: event.tool,
            ...(event.server === undefined ? {} : { server: event.server }),
            ...(event.input === undefined
              ? {}
              : { input: projectText(event.input, run.callerSecrets) })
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
            input: projectText(event.input, run.callerSecrets)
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
            inputDelta: projectText(event.delta, run.callerSecrets)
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
            ...(event.output === undefined
              ? {}
              : { output: projectText(event.output, run.callerSecrets) }),
            ...(event.outputDelta === undefined
              ? {}
              : { outputDelta: projectText(event.outputDelta, run.callerSecrets) })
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
        if (Array.isArray(event.fileChanges)) {
          for (const fc of event.fileChanges) {
            if (typeof fc?.path === 'string' && fc.path !== '') {
              run.collectedFileChanges.push({
                path: fc.path,
                kind: fc.kind,
                ...(typeof fc.moveTo === 'string' ? { moveTo: fc.moveTo } : {})
              });
            }
          }
        }
        const ok = event.result === 'ok' ? true : event.result === 'failed' ? false : null;
        const projectedContent =
          event.content === undefined
            ? undefined
            : projectValueWithSecrets(event.content, run.callerSecrets);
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
              : { fileChanges: projectValueWithSecrets(event.fileChanges, run.callerSecrets) })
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
        this.#emitUsageIfChanged(run, undefined);
        if (event.outcome.kind === 'completed') {
          this.#settleRun(run, 'succeeded', 'completed', {
            outcome: 'succeeded',
            ...(run.accumulatedText === ''
              ? {}
              : { text: redactSecrets(run.accumulatedText, run.callerSecrets) })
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
            message: redactText(event.outcome.reason, run.callerSecrets)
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
            ...(event.message === undefined
              ? {}
              : { message: redactText(event.message, run.callerSecrets) })
          });
        }
        return;
      }
      case 'exited': {
        if (!isRoot) return;
        run.live.exited = true;
        // R3-02: When `exited` arrives synchronously BEFORE dispatch returns `accepted`,
        // NEVER mark the execution `failed` or release its session claim; defer to the
        // awaiting dispatch path so `rejected / runtime_exited` persists `unknown` with claim held.
        if (!run.dispatchAccepted) {
          run.exitedBeforeAcceptance = {
            code: event.code,
            ...(event.reason === undefined ? {} : { reason: event.reason })
          };
          return;
        }
        this.#settleRun(run, 'failed', 'runtime_exited', {
          outcome: 'failed',
          reasonCode: 'runtime_exited',
          ...(event.code === null ? {} : { exitCode: event.code }),
          ...(event.reason === undefined
            ? {}
            : { message: redactText(event.reason, run.callerSecrets) })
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
    if (this.#disposed) {
      this.#activeRuns.delete(run.executionId);
      this.#executionHandles.delete(run.executionId);
      this.#ownedExecutions.delete(run.executionId);
      void run.cleanupImages().finally(() => {
        run.resolveSettled();
      });
      return;
    }

    if (!run.snapshotSession.isGit) {
      this.#activeRuns.delete(run.executionId);
      this.#executionHandles.delete(run.executionId);
      this.#ownedExecutions.delete(run.executionId);
      const now = this.#now();
      const captured = snapshotFromCollectedFileChanges(
        run.workspaceDirectory,
        run.collectedFileChanges
      );
      this.#commitTerminalSnapshot(run, state, reasonCode, terminalData, captured, now);
      void run.cleanupImages().finally(() => {
        run.resolveSettled();
      });
      return;
    }

    const settlementPromise: Promise<void> = (async () => {
      try {
        if (this.#disposed || this.#closing) return;
        const captured = await run.snapshotSession.finalize(run.collectedFileChanges);
        if (this.#disposed || this.#closing) return;
        this.#commitTerminalSnapshot(run, state, reasonCode, terminalData, captured, this.#now());
      } finally {
        this.#activeRuns.delete(run.executionId);
        this.#executionHandles.delete(run.executionId);
        this.#ownedExecutions.delete(run.executionId);
        await run.cleanupImages().catch(() => undefined);
      }
    })().finally(() => {
      this.#inFlightSettlements.delete(settlementPromise);
      run.resolveSettled();
    });
    this.#inFlightSettlements.add(settlementPromise);
  }

  #commitTerminalSnapshot(
    run: ActiveExecutionRun,
    state: 'succeeded' | 'failed' | 'interrupted',
    reasonCode: string,
    terminalData: Readonly<Record<string, unknown>>,
    captured: import('./turn-snapshot-git.js').CapturedTurnSnapshotResult,
    observedAt: string
  ): void {
    const won = this.#store.finishExecution(run.executionId, state, reasonCode, observedAt);
    if (!won) return;
    this.#store.saveTurnSnapshot({
      executionId: run.executionId,
      status: captured.status,
      ...(captured.reasonCode === undefined ? {} : { reasonCode: captured.reasonCode }),
      observedAt,
      files: captured.files,
      more: captured.more,
      truncated: captured.truncated
    });
    const enrichedData =
      captured.summary === undefined
        ? terminalData
        : { ...terminalData, turnChangesSummary: captured.summary };
    this.#store.appendExecutionEvent({
      executionId: run.executionId,
      kind: 'terminal',
      data: enrichedData,
      occurredAt: observedAt,
      nativeEventId: `oar:${run.executionId}:terminal:${state}`
    });
  }

  async getOperation(operationId: Uuid): Promise<ExecutionStartReceipt> {
    assertUuid(operationId, 'operationId');
    const operation = this.#store.getOperation(operationId);
    const execution = this.#store.getExecutionByOperation(operationId);
    // R2-06: Only owned start operations with an execution row are exposed here;
    // authorization is ALWAYS enforced before returning any receipt.
    if (!operation || execution === undefined) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        `Operation '${operationId}' was not found.`,
        'operation_not_found'
      );
    }
    this.#authorizer.authorize('execution.get', {
      actor: 'local-owner',
      scopeId: execution.scopeId,
      runtimeId: execution.runtimeId,
      executionId: execution.executionId,
      operationId
    });
    if (operation.receiptJson === undefined) {
      return this.#receipt(operationId, 'unknown', {
        reasonCode: 'operation_in_progress',
        executionId: execution.executionId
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
      this.#inFlightDispatchAborts.get(executionId)?.abort('interrupted_before_dispatch');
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
      this.#executionHandles.delete(executionId);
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

    const settleFromOutcome = (
      state: 'succeeded' | 'failed' | 'interrupted',
      reasonCode: string,
      data: Readonly<Record<string, unknown>>,
      nativeEventId: string
    ): void => {
      const settledAt = this.#now();
      if (activeRun !== undefined) {
        this.#settleRun(activeRun, state, reasonCode, data);
      } else {
        const won = this.#store.finishExecution(executionId, state, reasonCode, settledAt);
        if (won) {
          this.#store.appendExecutionEvent({
            executionId,
            kind: 'terminal',
            data,
            occurredAt: settledAt,
            nativeEventId
          });
        }
        this.#executionHandles.delete(executionId);
      }
    };

    // R3-03: Share the exact same terminal-record & explicit-attribution gate as
    // `recoverExecution` so `interrupt()` never aborts a still-running predecessor
    // or an unattributed turn belonging to another input.
    if (binding !== undefined) {
      const initialRecords = live.session.records();
      const alreadySettled = findTerminalOutcomeInRecords(initialRecords, binding);
      if (alreadySettled !== undefined) {
        settleFromOutcome(
          alreadySettled.state,
          alreadySettled.reasonCode,
          alreadySettled.data,
          `oar:${executionId}:interrupt-terminal:${alreadySettled.state}`
        );
        this.#store.setInterruptIntent(executionId, operationId, 'stopped', this.#now());
        return persistStop({ operationId, status: 'stopped' });
      }

      const mustProveTargetActive =
        binding.startedWhileSessionRunning || binding.delivery === 'queue';
      if (mustProveTargetActive && !isTargetInputActiveInRecords(initialRecords, binding)) {
        if (typeof live.session.withdraw === 'function') {
          try {
            const withdrawn = await live.session.withdraw(binding.nativeInputId);
            if (withdrawn.kind === 'accepted') {
              settleFromOutcome(
                'interrupted',
                'interrupted_before_turn',
                { outcome: 'interrupted', reasonCode: 'interrupted_before_turn' },
                `oar:${executionId}:interrupt-withdrawn:${operationId}`
              );
              this.#store.setInterruptIntent(executionId, operationId, 'stopped', this.#now());
              return persistStop({ operationId, status: 'stopped' });
            }
          } catch {
            // Withdraw unavailable or failed -> re-check records below before refusing.
          }
        }

        const postRecords = live.session.records();
        const postTerminal = findTerminalOutcomeInRecords(postRecords, binding);
        if (postTerminal !== undefined) {
          settleFromOutcome(
            postTerminal.state,
            postTerminal.reasonCode,
            postTerminal.data,
            `oar:${executionId}:interrupt-terminal:${postTerminal.state}`
          );
          this.#store.setInterruptIntent(executionId, operationId, 'stopped', this.#now());
          return persistStop({ operationId, status: 'stopped' });
        }
        if (!isTargetInputActiveInRecords(postRecords, binding)) {
          this.#store.setInterruptIntent(executionId, operationId, 'unknown', this.#now());
          return persistStop({
            operationId,
            status: 'unknown',
            reasonCode: 'interrupt_target_not_active'
          });
        }
      }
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
          this.#executionHandles.delete(executionId);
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
        contractVersion: SIDERA_CONTRACT_VERSION,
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
        contractVersion: SIDERA_CONTRACT_VERSION,
        operationId: request.operationId,
        executionId,
        status: 'unknown',
        reasonCode: 'recovery_in_progress'
      };
    }
    if (begun.status === 'operation_conflict' || begun.status === 'execution_conflict') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        begun.status === 'operation_conflict'
          ? `Operation '${request.operationId}' is already bound to a different operation type.`
          : 'A different recovery operation is already recorded for this execution.',
        'operation_conflict'
      );
    }
    if (begun.status === 'busy') {
      return {
        contractVersion: SIDERA_CONTRACT_VERSION,
        operationId: request.operationId,
        executionId,
        status: 'busy',
        reasonCode: begun.reasonCode
      };
    }
    if (begun.status === 'not_recoverable') {
      return {
        contractVersion: SIDERA_CONTRACT_VERSION,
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

    const handleUnavailable =
      live === undefined || live.disposed || live.exited || binding === undefined;

    if (handleUnavailable) {
      const receipt: ExecutionRecoveryReceipt = {
        contractVersion: SIDERA_CONTRACT_VERSION,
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

    const resolveRecoveryFromOutcome = (
      state: 'succeeded' | 'failed' | 'interrupted',
      reasonCode: string,
      data: Readonly<Record<string, unknown>>,
      nativeEventId: string
    ): ExecutionRecoveryReceipt => {
      const settledAt = this.#now();
      if (activeRun !== undefined) {
        this.#settleRun(activeRun, state, reasonCode, data);
      } else {
        const won = this.#store.finishExecution(executionId, state, reasonCode, settledAt);
        if (won) {
          this.#store.appendExecutionEvent({
            executionId,
            kind: 'terminal',
            data,
            occurredAt: settledAt,
            nativeEventId
          });
        }
        this.#executionHandles.delete(executionId);
      }
      const receipt: ExecutionRecoveryReceipt = {
        contractVersion: SIDERA_CONTRACT_VERSION,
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
    };

    // Check if records() already contain a terminal outcome before sending withdraw/abort.
    const alreadySettled = findTerminalOutcomeInRecords(live.session.records(), binding);
    if (alreadySettled !== undefined) {
      return resolveRecoveryFromOutcome(
        alreadySettled.state,
        alreadySettled.reasonCode,
        alreadySettled.data,
        `oar:${executionId}:recovery-terminal:${alreadySettled.state}`
      );
    }

    const sessionRecords = live.session.records();
    const targetInputActive = isTargetInputActiveInRecords(sessionRecords, binding);
    const queuedOrPredecessorRunning =
      binding.startedWhileSessionRunning || binding.delivery === 'queue';

    // R2-08 / R3-03: When the target input was queued or opened onto an already-running
    // session and does NOT have explicit `inputIds` proof in `turn_active`, NEVER send
    // session-wide `abort()` (which could kill a predecessor or another turn). Try
    // `withdraw(nativeInputId)` first, re-check records, and refuse safely if still unproven.
    if (queuedOrPredecessorRunning && !targetInputActive) {
      if (typeof live.session.withdraw === 'function') {
        try {
          const withdrawn = await live.session.withdraw(binding.nativeInputId);
          if (withdrawn.kind === 'accepted') {
            return resolveRecoveryFromOutcome(
              'interrupted',
              'recovered_withdrawn',
              { outcome: 'interrupted', reasonCode: 'recovered_withdrawn' },
              `oar:${executionId}:recovery-withdrawn`
            );
          }
        } catch {
          // Withdraw failed -> re-check records below before refusing.
        }
      }

      const postRecords = live.session.records();
      const postTerminal = findTerminalOutcomeInRecords(postRecords, binding);
      if (postTerminal !== undefined) {
        return resolveRecoveryFromOutcome(
          postTerminal.state,
          postTerminal.reasonCode,
          postTerminal.data,
          `oar:${executionId}:recovery-terminal:${postTerminal.state}`
        );
      }
      if (!isTargetInputActiveInRecords(postRecords, binding)) {
        const receipt: ExecutionRecoveryReceipt = {
          contractVersion: SIDERA_CONTRACT_VERSION,
          operationId: request.operationId,
          executionId,
          status: 'rejected',
          reasonCode: 'recovery_target_not_active'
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
    }

    if (
      this.#hasOtherActiveRunOnHandle(live.handleId, executionId) ||
      live.session.status().value.kind !== 'running'
    ) {
      const receipt: ExecutionRecoveryReceipt = {
        contractVersion: SIDERA_CONTRACT_VERSION,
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
        this.#executionHandles.delete(executionId);
        const receipt: ExecutionRecoveryReceipt = {
          contractVersion: SIDERA_CONTRACT_VERSION,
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
        contractVersion: SIDERA_CONTRACT_VERSION,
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
        contractVersion: SIDERA_CONTRACT_VERSION,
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
    this.#assertOpen();
    assertUuid(executionId, 'executionId');
    const execution = this.#execution(executionId);
    this.#authorizer.authorize('execution.turn-snapshot', {
      actor: 'local-owner',
      scopeId: execution.scopeId,
      runtimeId: execution.runtimeId,
      executionId: execution.executionId
    });
    if (
      execution.state === 'preparing' ||
      execution.state === 'running' ||
      execution.state === 'waiting'
    ) {
      return {
        executionId,
        source: 'native-turn-snapshot',
        status: 'pending',
        reasonCode: 'turn_in_progress'
      };
    }
    if (execution.state === 'unknown') {
      return {
        executionId,
        source: 'native-turn-snapshot',
        status: 'unavailable',
        reasonCode: 'execution_state_unverified'
      };
    }
    const stored = this.#store.getTurnSnapshot(executionId);
    if (stored === undefined) {
      return {
        executionId,
        source: 'native-turn-snapshot',
        status: 'unavailable',
        reasonCode: 'native_unavailable'
      };
    }
    if (stored.status === 'unavailable') {
      return {
        executionId,
        source: 'native-turn-snapshot',
        status: 'unavailable',
        reasonCode: stored.reasonCode ?? 'native_unavailable'
      };
    }
    return {
      executionId,
      source: 'native-turn-snapshot',
      status: 'ready',
      observedAt: stored.observedAt,
      files: stored.files,
      more: stored.more,
      truncated: stored.truncated
    };
  }

  async compactSession(request: RuntimeCompactionRequest): Promise<RuntimeCompactionReceipt> {
    this.#assertOpen();
    assertUuid(request.runtimeId, 'runtimeId');
    assertUuid(request.operationId, 'operationId');
    assertUuid(request.nativeSessionRef.runtimeId, 'nativeSessionRef.runtimeId');
    if (request.nativeSessionRef.runtimeId !== request.runtimeId) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session reference belongs to a different runtime installation.',
        'session_runtime_mismatch'
      );
    }
    if (
      typeof this.#ports.authorizeCompaction !== 'function' ||
      typeof this.#ports.executeCompaction !== 'function'
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The configured native session service does not support manual compaction.',
        'compaction_unsupported'
      );
    }

    const verified = this.#ports.authorizeCompaction(request);
    const verifiedWorkspace = verified.workspaceDirectory;
    const verifiedRuntimeId = verified.row.runtimeId;
    const verifiedSessionId = verified.row.nativeSessionId;

    const requestHash = stableHash({
      action: 'compactSession',
      runtimeId: verifiedRuntimeId,
      sessionId: verifiedSessionId,
      workspaceDirectory: verifiedWorkspace,
      settings: request.settings
    });
    const begin = this.#store.beginCompactionOperation({
      runtimeId: verifiedRuntimeId,
      nativeSessionId: verifiedSessionId,
      operationId: request.operationId,
      requestHash,
      now: this.#now()
    });
    if (begin.status === 'conflict') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The compact operationId was already used with a different request.',
        'operation_conflict'
      );
    }
    if (begin.status === 'replay_receipt') {
      return begin.receipt;
    }
    if (begin.status === 'replay_rejected') {
      throw new RuntimeModuleError(begin.code, begin.message, begin.reasonCode);
    }
    if (begin.status === 'busy' || begin.status === 'in_progress') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Cannot compact while another execution, move, permission update, or compaction owns the session.',
        'session_busy'
      );
    }

    let resolveCompaction!: () => void;
    const compactionPromise = new Promise<void>((res) => {
      resolveCompaction = res;
    });
    const compactionEntry: InFlightCompactionEntry = {
      operationId: request.operationId,
      runtimeId: verifiedRuntimeId,
      nativeSessionId: verifiedSessionId,
      promise: compactionPromise,
      resolve: resolveCompaction
    };
    this.#inFlightCompactions.add(compactionEntry);

    try {
      const receipt = await this.#ports.executeCompaction(request);
      if (this.#disposed) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The runtime execution service is closed.',
          'runtime_closed'
        );
      }
      if (receipt.status === 'completed') {
        this.#store.finishCompactionCompleted(
          verifiedSessionId,
          request.operationId,
          JSON.stringify(receipt),
          this.#now()
        );
        return receipt;
      }
      const unconfirmedReceipt: RuntimeCompactionReceipt = this.#closing
        ? {
            ...receipt,
            reasonCode: 'runtime_closed',
            message: receipt.message ?? 'Manual context compaction was aborted during shutdown.'
          }
        : receipt;
      this.#store.finishCompactionUnconfirmed(
        request.operationId,
        unconfirmedReceipt.reasonCode ?? 'compaction_unconfirmed',
        JSON.stringify(unconfirmedReceipt),
        this.#now()
      );
      return unconfirmedReceipt;
    } catch (error) {
      if (this.#disposed) {
        if (error instanceof RuntimeModuleError) throw error;
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The runtime execution service is closed.',
          'runtime_closed'
        );
      }
      if (error instanceof RuntimeModuleError) {
        if (error.reasonCode === 'session_busy') {
          this.#store.abortCompactionBusy(verifiedSessionId, request.operationId);
          throw error;
        }
        if (
          error.reasonCode === 'compaction_unsupported' ||
          error.reasonCode === 'permission_mode_unsupported' ||
          error.reasonCode === 'builder_readonly_compaction_disallowed' ||
          error.reasonCode === 'builder_readonly_unsupported' ||
          error.reasonCode === 'compaction_rejected' ||
          error.reasonCode === 'compaction_failed' ||
          error.reasonCode === 'runtime_not_registered' ||
          error.reasonCode === 'unsupported_runtime_kind'
        ) {
          this.#store.finishCompactionRejected(
            verifiedSessionId,
            request.operationId,
            error.reasonCode,
            JSON.stringify({ reasonCode: error.reasonCode, message: error.message }),
            this.#now()
          );
          throw error;
        }
      }
      const reasonCode = this.#closing ? 'runtime_closed' : 'compaction_unconfirmed';
      const unconfirmedReceipt: RuntimeCompactionReceipt = {
        contractVersion: SIDERA_CONTRACT_VERSION,
        operationId: request.operationId,
        status: 'unconfirmed',
        reasonCode,
        message: error instanceof Error ? error.message : 'Manual context compaction ended without confirmation.',
        nativeSessionRef: { runtimeId: verifiedRuntimeId, sessionId: verifiedSessionId }
      };
      this.#store.finishCompactionUnconfirmed(
        request.operationId,
        reasonCode,
        JSON.stringify(unconfirmedReceipt),
        this.#now()
      );
      if (this.#closing) {
        throw error;
      }
      return unconfirmedReceipt;
    } finally {
      this.#inFlightCompactions.delete(compactionEntry);
      compactionEntry.resolve();
    }
  }

  async dispose(): Promise<void> {
    this.#closing = true;
    this.#closeController.abort();
    this.#nativeUsageCache.close();
    this.#ports.beginClose();

    const runs = [...this.#activeRuns.values()];
    this.#activeRuns.clear();
    const now = this.#now();
    await Promise.allSettled(
      runs.map(async (run) => {
        const current = this.#store.getExecution(run.executionId);
        if (!run.settled || (current !== undefined && !isTerminal(current.state))) {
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

    // R1-14 / R2-09 / RUX1-05: Wait boundedly for in-flight start() calls and read-only
    // usage scans before disposing native sessions. Only unsettled execution dispatches
    // trigger `unknown / runtime_closed` receipts and `runtime_release_incomplete`; slow
    // read-only usage scans are abandoned cleanly and reject with `runtime_closed` once
    // `#disposed = true` is observed after their async disk scan resolves.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([
          ...[...this.#inFlightDispatches].map((item) => item.promise),
          ...this.#inFlightSettlements,
          ...this.#inFlightUsageSummaries,
          ...[...this.#inFlightCompactions].map((item) => item.promise)
        ]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.#terminationTimeoutMs);
          timer.unref?.();
        })
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    if (this.#inFlightCompactions.size > 0) {
      const closeNow = this.#now();
      for (const entry of this.#inFlightCompactions) {
        const unconfirmedReceipt: RuntimeCompactionReceipt = {
          contractVersion: SIDERA_CONTRACT_VERSION,
          operationId: entry.operationId,
          status: 'unconfirmed',
          reasonCode: 'runtime_closed',
          message: 'Manual context compaction did not complete before shutdown timeout.',
          nativeSessionRef: {
            runtimeId: entry.runtimeId,
            sessionId: entry.nativeSessionId
          }
        };
        this.#store.finishCompactionUnconfirmed(
          entry.operationId,
          'runtime_closed',
          JSON.stringify(unconfirmedReceipt),
          closeNow
        );
      }
    }

    const unsettledDispatches = this.#inFlightDispatches.size > 0;
    if (unsettledDispatches) {
      const closeNow = this.#now();
      for (const entry of this.#inFlightDispatches) {
        const info = entry.claimInfo;
        if (info === undefined) continue;
        const receipt = this.#receipt(info.operationId, 'unknown', {
          executionId: info.executionId,
          reasonCode: 'runtime_closed',
          ...(info.nativeSessionId === undefined
            ? {}
            : {
                nativeSessionRef: {
                  runtimeId: info.runtimeId,
                  sessionId: info.nativeSessionId
                }
              })
        });
        this.#store.commitDispatchFailure({
          executionId: info.executionId,
          operationId: info.operationId,
          operationStatus: 'unknown',
          executionState: 'unknown',
          reasonCode: 'runtime_closed',
          releaseClaim: false,
          receipt: receipt as unknown as Readonly<Record<string, unknown>>,
          now: closeNow
        });
      }
    }

    this.#disposed = true;

    // Best-effort sweep of any temp input-images left by aborted in-flight writes.
    await fs
      .rm(path.join(this.#dataRoot, 'input-images'), { recursive: true, force: true })
      .catch(() => undefined);

    this.#executionHandles.clear();
    this.#ownedExecutions.clear();
    this.#pendingPreDispatchInterrupts.clear();
    this.#inFlightDispatchAborts.clear();

    if (unsettledDispatches) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'In-flight execution dispatches did not finish before shutdown timeout.',
        'runtime_release_incomplete'
      );
    }
  }

  async #readNativeHistoricalUsage(
    kind: string,
    windowStartMs: number,
    windowEndMs: number,
    cacheHorizonStartMs: number
  ): Promise<NativeHistoricalUsageReadResult | undefined> {
    if (!this.#nativeHistoricalUsage.enabled) return undefined;
    const knownWorkbenchSessionIds = this.#store.listKnownNativeSessionIdsForKind(kind);
    return readNativeHistoricalUsage({
      kind,
      windowStartMs,
      windowEndMs,
      knownWorkbenchSessionIds,
      cache: this.#nativeUsageCache,
      cacheHorizonStartMs,
      ...(this.#nativeHistoricalUsage.homeDir === undefined
        ? {}
        : { homeDir: this.#nativeHistoricalUsage.homeDir }),
      ...(this.#nativeHistoricalUsage.env === undefined
        ? {}
        : { env: this.#nativeHistoricalUsage.env }),
      ...this.#nativeUsageOverrides
    });
  }

  async summarizeUsage(request: RuntimeUsageSummaryRequest): Promise<RuntimeUsageSummary> {
    this.#assertOpen();
    assertUuid(request.runtimeId, 'runtimeId');
    const days = request.days ?? 30;
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'days' must be an integer between 1 and 365.",
        'invalid_request'
      );
    }
    const rawNow = request.now ?? this.#now();
    const parsedNow = parseStrictIsoTimestamp(rawNow, 'now');
    resolveUsageWindow(days, parsedNow);
    this.#authorizer.authorize('runtime.usage', {
      actor: 'local-owner',
      scopeId: request.runtimeId,
      runtimeId: request.runtimeId
    });
    const installation = this.#store.getInstallation(request.runtimeId);
    if (!installation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        `Runtime '${request.runtimeId}' is not registered.`,
        'runtime_not_registered'
      );
    }
    // RUX1-03: Single-installation usage remains strictly isolated to this runtimeId's
    // SIDERA executions and never scans cross-installation native disk history.
    return this.#store.summarizeRuntimeUsage(request.runtimeId, days, parsedNow);
  }

  async summarizeKindUsage(request: RuntimeKindUsageSummaryRequest): Promise<RuntimeUsageSummary> {
    this.#assertOpen();
    const normalizedKind = typeof request.kind === 'string' ? request.kind.trim() : '';
    if (!isOarRuntimeKind(normalizedKind)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Runtime kind '${String(request.kind)}' is not supported by this build.`,
        'invalid_request'
      );
    }
    const days = request.days ?? 30;
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'days' must be an integer between 1 and 365.",
        'invalid_request'
      );
    }
    const rawNow = request.now ?? this.#now();
    const parsedNow = parseStrictIsoTimestamp(rawNow, 'now');
    const window = resolveUsageWindow(days, parsedNow);
    const cacheHorizonStartMs = resolveUsageCacheHorizonStartMs(
      days,
      parsedNow,
      DEFAULT_NATIVE_USAGE_CACHE_WINDOW_DAYS
    );
    this.#authorizer.authorize('runtime.usage', {
      actor: 'local-owner',
      scopeId: GLOBAL_USAGE_SCOPE_ID
    });
    const run = (async (): Promise<RuntimeUsageSummary> => {
      const nativeUsage = await this.#readNativeHistoricalUsage(
        normalizedKind,
        window.windowStartMs,
        parsedNow.epochMs,
        cacheHorizonStartMs
      );
      this.#assertOpen();
      return this.#store.summarizeKindUsage(
        normalizedKind,
        (installations, preferences) =>
          resolvePreferredRuntimeInstallation(
            normalizedKind,
            installations,
            preferences[normalizedKind]
          )?.runtimeId ?? '',
        days,
        parsedNow,
        nativeUsage
      );
    })();
    this.#inFlightUsageSummaries.add(run);
    try {
      return await run;
    } finally {
      this.#inFlightUsageSummaries.delete(run);
    }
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
      contractVersion: SIDERA_CONTRACT_VERSION,
      operationId,
      status,
      ...extra
    };
  }

  #storedReceipt(operation: RuntimeOperationRow): ExecutionStartReceipt {
    const receipt = JSON.parse(operation.receiptJson!) as ExecutionStartReceipt;
    if (!isReadableContractVersion(receipt.contractVersion)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Persisted operation receipt has an unsupported contract version '${String(receipt.contractVersion)}'.`,
        'contract_version_unsupported'
      );
    }
    return receipt;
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
      contractVersion: SIDERA_CONTRACT_VERSION,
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
      contractVersion: SIDERA_CONTRACT_VERSION,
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
