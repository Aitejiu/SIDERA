/**
 * Per-chat, tab-scoped pending identity for the B1 first-turn role switch.
 *
 * The minimal tuple is written before the single POST. A reload can only turn
 * an in-flight `submitting` phase into `unknown`; it never sends. One chat owns
 * at most one pending switch, identified by the original operationId.
 */
export type RoleSwitchPhase = 'submitting' | 'unknown' | 'awaiting_readback';

export interface RoleSwitchIntent {
  readonly chatId: string;
  readonly operationId: string;
  readonly expectedRevision: number;
  readonly fromRoleId: string;
  readonly toRoleId: string;
  readonly runtimeId: string;
  readonly phase: RoleSwitchPhase;
  readonly receiptRevision?: number;
}

const STORAGE_PREFIX = 'workbench.chat-role-switch.v1:';
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PHASES: ReadonlySet<string> = new Set([
  'submitting',
  'unknown',
  'awaiting_readback'
]);
const byChat = new Map<string, RoleSwitchIntent>();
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

function parse(value: string | null): RoleSwitchIntent | undefined {
  if (value === null) return undefined;
  try {
    const raw = JSON.parse(value) as Partial<RoleSwitchIntent> | null;
    if (
      raw === null ||
      !nonEmpty(raw.chatId) ||
      !nonEmpty(raw.operationId) ||
      !UUID.test(raw.operationId) ||
      !Number.isSafeInteger(raw.expectedRevision) ||
      (raw.expectedRevision ?? 0) < 1 ||
      !nonEmpty(raw.fromRoleId) ||
      !nonEmpty(raw.toRoleId) ||
      !nonEmpty(raw.runtimeId) ||
      raw.fromRoleId === raw.toRoleId ||
      typeof raw.phase !== 'string' ||
      !PHASES.has(raw.phase)
    ) {
      return undefined;
    }
    if (
      raw.receiptRevision !== undefined &&
      (!Number.isSafeInteger(raw.receiptRevision) || raw.receiptRevision < 1)
    ) {
      return undefined;
    }
    return {
      chatId: raw.chatId,
      operationId: raw.operationId,
      expectedRevision: raw.expectedRevision as number,
      fromRoleId: raw.fromRoleId,
      toRoleId: raw.toRoleId,
      runtimeId: raw.runtimeId,
      phase: raw.phase as RoleSwitchPhase,
      ...(raw.receiptRevision === undefined
        ? {}
        : { receiptRevision: raw.receiptRevision })
    };
  } catch {
    return undefined;
  }
}

/** A reloaded page has no live request; only explicit readback/replay can act. */
function reloaded(intent: RoleSwitchIntent): RoleSwitchIntent {
  return intent.phase === 'submitting'
    ? { ...intent, phase: 'unknown' }
    : intent;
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
    return true;
  } catch {
    return false;
  }
}

function persist(chatId: string, intent: RoleSwitchIntent | null): boolean {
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

function sameIntent(left: RoleSwitchIntent, right: RoleSwitchIntent): boolean {
  return (
    left.chatId === right.chatId &&
    left.operationId === right.operationId &&
    left.expectedRevision === right.expectedRevision &&
    left.fromRoleId === right.fromRoleId &&
    left.toRoleId === right.toRoleId
  );
}

export function subscribeRoleSwitchIntents(listener: () => void): () => void {
  ensureHydrated();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getRoleSwitchIntent(chatId: string): RoleSwitchIntent | null {
  ensureHydrated();
  return byChat.get(chatId) ?? null;
}

/**
 * Persist the minimal tuple before the one POST. If another tuple already
 * owns this chat, no new operation can be allocated. A storage failure
 * returns false and the caller must not send.
 */
export function setRoleSwitchIntent(intent: RoleSwitchIntent): boolean {
  ensureHydrated();
  if (
    !nonEmpty(intent.chatId) ||
    !UUID.test(intent.operationId) ||
    !Number.isSafeInteger(intent.expectedRevision) ||
    intent.expectedRevision < 1 ||
    !nonEmpty(intent.fromRoleId) ||
    !nonEmpty(intent.toRoleId) ||
    !nonEmpty(intent.runtimeId) ||
    intent.fromRoleId === intent.toRoleId
  ) {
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

export function updateRoleSwitchIntent(
  chatId: string,
  operationId: string,
  phase: RoleSwitchPhase,
  receiptRevision?: number
): boolean {
  ensureHydrated();
  const current = byChat.get(chatId);
  if (current === undefined || current.operationId !== operationId) return false;
  if (receiptRevision !== undefined && (!Number.isSafeInteger(receiptRevision) || receiptRevision < 1)) {
    return false;
  }
  const next: RoleSwitchIntent = {
    ...current,
    phase,
    ...(receiptRevision === undefined ? {} : { receiptRevision })
  };
  if (!persist(chatId, next)) return false;
  byChat.set(chatId, next);
  emit();
  return true;
}

export function clearRoleSwitchIntent(chatId: string, operationId: string): boolean {
  ensureHydrated();
  const current = byChat.get(chatId);
  if (current === undefined || current.operationId !== operationId) return false;
  const removed = persist(chatId, null);
  byChat.delete(chatId);
  emit();
  return removed;
}

/** Test/recovery helper; never called by render, mount, reload or SSE. */
export function clearRoleSwitchIntents(): void {
  for (const chatId of [...byChat.keys()]) persist(chatId, null);
  byChat.clear();
  hydrated = false;
  emit();
}
