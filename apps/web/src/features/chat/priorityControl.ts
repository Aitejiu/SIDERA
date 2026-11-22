/**
 * Per-chat original intent for the explicit interrupt-and-send gesture.
 *
 * The intent is written before any submit/control POST. A reload can only
 * normalize an in-flight phase to an unknown/checkable one; it never sends.
 * One chat owns at most one intent, identified by its original operationId.
 */
export type PriorityControlPhase =
  | 'submitting'
  | 'submit_unknown'
  | 'admitted'
  | 'control_pending'
  | 'control_unknown';

export interface PriorityControlIntent {
  readonly chatId: string;
  readonly inputId: string;
  readonly expectedCurrentInputId: string;
  readonly operationId: string;
  readonly phase: PriorityControlPhase;
}

const STORAGE_PREFIX = 'workbench.chat-priority.v1:';
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PHASES: ReadonlySet<string> = new Set([
  'submitting',
  'submit_unknown',
  'admitted',
  'control_pending',
  'control_unknown'
]);
const byChat = new Map<string, PriorityControlIntent>();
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

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

function parse(value: string | null): PriorityControlIntent | undefined {
  if (value === null) return undefined;
  try {
    const raw = JSON.parse(value) as Partial<PriorityControlIntent> | null;
    if (
      raw === null ||
      typeof raw.chatId !== 'string' ||
      raw.chatId === '' ||
      !isUuid(raw.inputId) ||
      !isUuid(raw.expectedCurrentInputId) ||
      !isUuid(raw.operationId) ||
      typeof raw.phase !== 'string' ||
      !PHASES.has(raw.phase)
    ) {
      return undefined;
    }
    return {
      chatId: raw.chatId,
      inputId: raw.inputId,
      expectedCurrentInputId: raw.expectedCurrentInputId,
      operationId: raw.operationId,
      phase: raw.phase as PriorityControlPhase
    };
  } catch {
    return undefined;
  }
}

/** A reloaded page has no live request; only explicit continuation can act. */
function reloaded(intent: PriorityControlIntent): PriorityControlIntent {
  if (intent.phase === 'submitting') return { ...intent, phase: 'submit_unknown' };
  if (intent.phase === 'control_pending') return { ...intent, phase: 'control_unknown' };
  return intent;
}

function emit(): void {
  for (const listener of listeners) listener();
}

function ensureHydrated(): boolean {
  if (hydrated) return true;
  const store = storage();
  if (store === null) return false;
  try {
    const keys: string[] = [];
    for (let index = 0; index < store.length; index += 1) {
      const storageKey = store.key(index);
      if (storageKey !== null && storageKey.startsWith(STORAGE_PREFIX)) keys.push(storageKey);
    }
    for (const storageKey of keys) {
      if (!storageKey.startsWith(STORAGE_PREFIX)) continue;
      const chatId = storageKey.slice(STORAGE_PREFIX.length);
      if (byChat.has(chatId)) continue;
      const intent = parse(store.getItem(storageKey));
      if (intent === undefined) {
        store.removeItem(storageKey);
        continue;
      }
      byChat.set(chatId, reloaded(intent));
    }
    hydrated = true;
    return true;
  } catch {
    return false;
  }
}

function persist(chatId: string, intent: PriorityControlIntent | null): boolean {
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

function sameIntent(left: PriorityControlIntent, right: PriorityControlIntent): boolean {
  return (
    left.chatId === right.chatId &&
    left.inputId === right.inputId &&
    left.expectedCurrentInputId === right.expectedCurrentInputId &&
    left.operationId === right.operationId
  );
}

export function subscribePriorityControl(listener: () => void): () => void {
  ensureHydrated();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getPriorityControl(chatId: string): PriorityControlIntent | null {
  ensureHydrated();
  return byChat.get(chatId) ?? null;
}

/**
 * Read the exact key even when hydration enumeration was denied. Never replace
 * a different original operation with a new gesture.
 */
export function refreshPriorityControl(chatId: string): PriorityControlIntent | null {
  const current = byChat.get(chatId);
  if (current !== undefined) return current;
  const store = storage();
  if (store === null) return null;
  try {
    const parsed = parse(store.getItem(key(chatId)));
    if (parsed === undefined) {
      if (store.getItem(key(chatId)) !== null) store.removeItem(key(chatId));
      return null;
    }
    const intent = reloaded(parsed);
    byChat.set(chatId, intent);
    emit();
    return intent;
  } catch {
    return null;
  }
}

/** Persist the minimal original intent before any submit/control mutation. */
export function setPriorityControl(intent: PriorityControlIntent): boolean {
  ensureHydrated();
  if (!isUuid(intent.operationId) || !isUuid(intent.inputId) || !isUuid(intent.expectedCurrentInputId)) {
    return false;
  }
  const current = byChat.get(intent.chatId);
  if (current !== undefined) return sameIntent(current, intent);
  const store = storage();
  if (store === null) return false;
  try {
    const stored = parse(store.getItem(key(intent.chatId)));
    if (stored !== undefined) {
      byChat.set(intent.chatId, reloaded(stored));
      emit();
      return sameIntent(reloaded(stored), intent);
    }
  } catch {
    return false;
  }
  if (!persist(intent.chatId, intent)) return false;
  byChat.set(intent.chatId, intent);
  emit();
  return true;
}

export function updatePriorityControl(
  chatId: string,
  operationId: string,
  phase: PriorityControlPhase
): boolean {
  ensureHydrated();
  const current = byChat.get(chatId);
  if (current === undefined || current.operationId !== operationId) return false;
  const next = { ...current, phase };
  if (!persist(chatId, next)) return false;
  byChat.set(chatId, next);
  emit();
  return true;
}

export function clearPriorityControl(chatId: string, operationId: string): boolean {
  ensureHydrated();
  const current = byChat.get(chatId);
  if (current === undefined || current.operationId !== operationId) return false;
  const removed = persist(chatId, null);
  byChat.delete(chatId);
  emit();
  return removed;
}

/** Test/recovery helper; never called by render or mount effects. */
export function clearPriorityControls(): void {
  for (const chatId of [...byChat.keys()]) persist(chatId, null);
  byChat.clear();
  hydrated = false;
  emit();
}
