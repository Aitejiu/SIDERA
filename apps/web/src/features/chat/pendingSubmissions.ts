export type PendingPhase = 'submitting' | 'unknown';

export interface PendingSubmission {
  readonly inputId: string;
  readonly snapshot: string;
  readonly phase: PendingPhase;
  /** Revision of the draft snapshot; optional for legacy in-memory callers. */
  readonly draftRevision?: number;
}

const STORAGE_PREFIX = 'workbench.chat-pending.v1:';
const pendingByChat = new Map<string, PendingSubmission>();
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

function persist(chatId: string, pending: PendingSubmission | null): boolean {
  const store = storage();
  if (store === null) return pending === null;
  try {
    if (pending === null) store.removeItem(key(chatId));
    else store.setItem(key(chatId), JSON.stringify(pending));
    return true;
  } catch {
    return false;
  }
}

function ensureHydrated(): void {
  if (hydrated) return;
  hydrated = true;
  const store = storage();
  if (!store) return;
  for (let index = 0; index < store.length; index += 1) {
    const storageKey = store.key(index);
    if (storageKey === null || !storageKey.startsWith(STORAGE_PREFIX)) continue;
    const chatId = storageKey.slice(STORAGE_PREFIX.length);
    try {
      const value = JSON.parse(store.getItem(storageKey) ?? 'null') as Partial<PendingSubmission> | null;
      if (
        value === null ||
        typeof value.inputId !== 'string' ||
        typeof value.snapshot !== 'string' ||
        (value.phase !== 'submitting' && value.phase !== 'unknown')
      ) {
        store.removeItem(storageKey);
        continue;
      }
      // A full page reload has no live request; only the original inputId can
      // be reconciled from here. Never keep pretending the request is in flight.
      const pending: PendingSubmission = {
        inputId: value.inputId,
        snapshot: value.snapshot,
        phase: value.phase === 'submitting' ? 'unknown' : value.phase,
        ...(typeof value.draftRevision === 'number'
          ? { draftRevision: value.draftRevision }
          : {})
      };
      pendingByChat.set(chatId, pending);
      persist(chatId, pending);
    } catch {
      store.removeItem(storageKey);
    }
  }
}

function emit(): void {
  for (const listener of listeners) listener();
}

export function subscribePendingSubmissions(listener: () => void): () => void {
  ensureHydrated();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getPendingSubmission(chatId: string): PendingSubmission | null {
  ensureHydrated();
  return pendingByChat.get(chatId) ?? null;
}

export function setPendingSubmission(chatId: string, pending: PendingSubmission): boolean {
  ensureHydrated();
  const persisted = persist(chatId, pending);
  if (!persisted) {
    // The page cannot preserve the original inputId across refresh. Do not
    // leave an in-memory pending that would block the user after storage
    // recovers; the caller must not POST in this state.
    pendingByChat.delete(chatId);
    emit();
    return false;
  }
  pendingByChat.set(chatId, pending);
  emit();
  return true;
}

export function markPendingSubmissionUnknown(chatId: string, inputId: string): boolean {
  ensureHydrated();
  const current = pendingByChat.get(chatId);
  if (current === undefined || current.inputId !== inputId) return false;
  if (current.phase === 'unknown') return true;
  const next: PendingSubmission = { ...current, phase: 'unknown' };
  pendingByChat.set(chatId, next);
  persist(chatId, next);
  emit();
  return true;
}

export function settlePendingSubmission(chatId: string, inputId: string): boolean {
  ensureHydrated();
  const current = pendingByChat.get(chatId);
  if (current === undefined || current.inputId !== inputId) return false;
  pendingByChat.delete(chatId);
  persist(chatId, null);
  emit();
  return true;
}

/** Test/host boundary: remove all in-memory and browser-local pending ids. */
export function clearPendingSubmissions(): void {
  const store = storage();
  if (store) {
    const keys: string[] = [];
    for (let index = 0; index < store.length; index += 1) {
      const storageKey = store.key(index);
      if (storageKey?.startsWith(STORAGE_PREFIX)) keys.push(storageKey);
    }
    for (const storageKey of keys) store.removeItem(storageKey);
  }
  pendingByChat.clear();
  hydrated = true;
  emit();
}
