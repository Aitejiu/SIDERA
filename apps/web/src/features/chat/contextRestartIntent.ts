import type { NativeSessionRef } from './types.js';

export type ContextRestartPhase = 'submitting' | 'unknown' | 'awaiting_readback';

/**
 * Per-chat, tab-scoped identity for one explicit context restart. The tuple is
 * persisted before the single POST. A reload can only turn an in-flight phase
 * into `unknown`; it never sends. The expected native reference is retained
 * only for exact replay and is never rendered.
 */
export interface ContextRestartIntent {
  readonly chatId: string;
  readonly operationId: string;
  readonly expectedRevision: number;
  readonly expectedNativeSessionRef: NativeSessionRef;
  readonly expectedDirectory: string;
  readonly unavailableInputId: string;
  readonly unavailableOperationId: string;
  readonly unavailableExecutionId?: string;
  readonly roleId: string;
  readonly phase: ContextRestartPhase;
  readonly boundarySequence?: number;
}

const STORAGE_PREFIX = 'workbench.chat-context-restart.v1:';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PHASES: ReadonlySet<string> = new Set([
  'submitting',
  'unknown',
  'awaiting_readback'
]);
const byChat = new Map<string, ContextRestartIntent>();
const listeners = new Set<() => void>();
let hydrated = false;

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

function key(chatId: string): string {
  return `${STORAGE_PREFIX}${chatId}`;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function parse(value: string | null): ContextRestartIntent | undefined {
  if (value === null) return undefined;
  try {
    const raw = JSON.parse(value) as Partial<ContextRestartIntent> | null;
    if (
      raw === null ||
      !nonEmpty(raw.chatId) ||
      !nonEmpty(raw.operationId) ||
      !UUID.test(raw.operationId) ||
      !positive(raw.expectedRevision) ||
      raw.expectedNativeSessionRef === undefined ||
      raw.expectedNativeSessionRef === null ||
      typeof raw.expectedNativeSessionRef !== 'object' ||
      !nonEmpty(raw.expectedNativeSessionRef.runtimeId) ||
      !nonEmpty(raw.expectedNativeSessionRef.sessionId) ||
      !nonEmpty(raw.expectedDirectory) ||
      !nonEmpty(raw.unavailableInputId) ||
      !UUID.test(raw.unavailableInputId) ||
      !nonEmpty(raw.unavailableOperationId) ||
      !UUID.test(raw.unavailableOperationId) ||
      !nonEmpty(raw.roleId) ||
      typeof raw.phase !== 'string' ||
      !PHASES.has(raw.phase)
    ) {
      return undefined;
    }
    if (
      raw.boundarySequence !== undefined &&
      !positive(raw.boundarySequence)
    ) {
      return undefined;
    }
    if (
      raw.unavailableExecutionId !== undefined &&
      !nonEmpty(raw.unavailableExecutionId)
    ) {
      return undefined;
    }
    return {
      chatId: raw.chatId,
      operationId: raw.operationId,
      expectedRevision: raw.expectedRevision,
      expectedNativeSessionRef: {
        runtimeId: raw.expectedNativeSessionRef.runtimeId,
        sessionId: raw.expectedNativeSessionRef.sessionId
      },
      expectedDirectory: raw.expectedDirectory,
      unavailableInputId: raw.unavailableInputId,
      unavailableOperationId: raw.unavailableOperationId,
      ...(raw.unavailableExecutionId === undefined
        ? {}
        : { unavailableExecutionId: raw.unavailableExecutionId }),
      roleId: raw.roleId,
      phase: raw.phase as ContextRestartPhase,
      ...(raw.boundarySequence === undefined
        ? {}
        : { boundarySequence: raw.boundarySequence })
    };
  } catch {
    return undefined;
  }
}

function reloaded(intent: ContextRestartIntent): ContextRestartIntent {
  return intent.phase === 'submitting'
    ? { ...intent, phase: 'unknown' }
    : intent;
}

function persist(chatId: string, intent: ContextRestartIntent | null): boolean {
  const store = storage();
  if (store === null) return false;
  try {
    if (intent === null) store.removeItem(key(chatId));
    else store.setItem(key(chatId), JSON.stringify(intent));
    return true;
  } catch {
    return false;
  }
}

function ensureHydrated(): void {
  if (hydrated) return;
  const store = storage();
  if (store === null) return;
  try {
    const keys: string[] = [];
    for (let index = 0; index < store.length; index += 1) {
      const storageKey = store.key(index);
      if (storageKey !== null && storageKey.startsWith(STORAGE_PREFIX)) {
        keys.push(storageKey);
      }
    }
    for (const storageKey of keys) {
      const chatId = storageKey.slice(STORAGE_PREFIX.length);
      if (chatId === '' || byChat.has(chatId)) continue;
      const intent = parse(store.getItem(storageKey));
      if (intent === undefined || intent.chatId !== chatId) {
        store.removeItem(storageKey);
        continue;
      }
      byChat.set(chatId, reloaded(intent));
    }
    hydrated = true;
  } catch {
    // A denied/unreadable storage is treated as no hydrated intent; the caller
    // cannot send without a successful set().
  }
}

function emit(): void {
  for (const listener of listeners) listener();
}

function sameIntent(left: ContextRestartIntent, right: ContextRestartIntent): boolean {
  return (
    left.chatId === right.chatId &&
    left.operationId === right.operationId &&
    left.expectedRevision === right.expectedRevision &&
    left.expectedNativeSessionRef.runtimeId === right.expectedNativeSessionRef.runtimeId &&
    left.expectedNativeSessionRef.sessionId === right.expectedNativeSessionRef.sessionId &&
    left.expectedDirectory === right.expectedDirectory &&
    left.unavailableInputId === right.unavailableInputId &&
    left.unavailableOperationId === right.unavailableOperationId &&
    left.unavailableExecutionId === right.unavailableExecutionId &&
    left.roleId === right.roleId
  );
}

export function subscribeContextRestartIntents(listener: () => void): () => void {
  ensureHydrated();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getContextRestartIntent(chatId: string): ContextRestartIntent | null {
  ensureHydrated();
  return byChat.get(chatId) ?? null;
}

/** Persist the complete request before the one POST; storage failure blocks it. */
export function setContextRestartIntent(intent: ContextRestartIntent): boolean {
  ensureHydrated();
  if (
    !nonEmpty(intent.chatId) ||
    !nonEmpty(intent.operationId) ||
    !UUID.test(intent.operationId) ||
    !positive(intent.expectedRevision) ||
    !nonEmpty(intent.expectedNativeSessionRef.runtimeId) ||
    !nonEmpty(intent.expectedNativeSessionRef.sessionId) ||
    !nonEmpty(intent.expectedDirectory) ||
    !nonEmpty(intent.unavailableInputId) ||
    !UUID.test(intent.unavailableInputId) ||
    !nonEmpty(intent.unavailableOperationId) ||
    !UUID.test(intent.unavailableOperationId) ||
    (intent.unavailableExecutionId !== undefined &&
      !nonEmpty(intent.unavailableExecutionId)) ||
    !nonEmpty(intent.roleId) ||
    !PHASES.has(intent.phase)
  ) {
    return false;
  }
  const current = byChat.get(intent.chatId);
  if (current !== undefined) return sameIntent(current, intent);
  if (!persist(intent.chatId, intent)) return false;
  byChat.set(intent.chatId, intent);
  emit();
  return true;
}

export interface ContextRestartEvidence {
  readonly unavailableExecutionId?: string;
  readonly boundarySequence?: number;
}

export function updateContextRestartIntent(
  chatId: string,
  operationId: string,
  phase: ContextRestartPhase,
  evidence: ContextRestartEvidence = {}
): boolean {
  ensureHydrated();
  const current = byChat.get(chatId);
  if (current === undefined || current.operationId !== operationId) return false;
  const executionId = evidence.unavailableExecutionId;
  const boundarySequence = evidence.boundarySequence;
  if (executionId !== undefined && !nonEmpty(executionId)) return false;
  if (boundarySequence !== undefined && !positive(boundarySequence)) return false;
  if (
    executionId !== undefined &&
    current.unavailableExecutionId !== undefined &&
    current.unavailableExecutionId !== executionId
  ) {
    return false;
  }
  if (
    boundarySequence !== undefined &&
    current.boundarySequence !== undefined &&
    current.boundarySequence !== boundarySequence
  ) {
    return false;
  }
  const next: ContextRestartIntent = {
    ...current,
    phase,
    ...(executionId === undefined ? {} : { unavailableExecutionId: executionId }),
    ...(boundarySequence === undefined ? {} : { boundarySequence })
  };
  if (!persist(chatId, next)) return false;
  byChat.set(chatId, next);
  emit();
  return true;
}

export function clearContextRestartIntent(chatId: string, operationId: string): boolean {
  ensureHydrated();
  const current = byChat.get(chatId);
  if (current === undefined || current.operationId !== operationId) return false;
  if (!persist(chatId, null)) return false;
  byChat.delete(chatId);
  emit();
  return true;
}

/** Test/recovery helper; never called by mount, reload or SSE. */
export function clearContextRestartIntents(): void {
  for (const chatId of [...byChat.keys()]) persist(chatId, null);
  byChat.clear();
  hydrated = false;
  emit();
}
