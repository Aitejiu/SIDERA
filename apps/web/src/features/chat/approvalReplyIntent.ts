import type { ChatApprovalReplyReceipt } from './types.js';

/**
 * Per-chat, per-tab original approval reply intents. The tuple is persisted
 * before the Chat-scoped POST; reload only exposes read-only checking, never a
 * replacement operation or an automatic resend.
 */
export type ApprovalReplyDecision = 'once' | 'reject';
export type ApprovalReplyPhase = 'submitting' | 'accepted' | 'unknown' | 'refused';

export interface ApprovalReplyIntent {
  readonly chatId: string;
  readonly inputId: string;
  readonly executionId: string;
  readonly requestId: string;
  readonly operationId: string;
  readonly decision: ApprovalReplyDecision;
  readonly phase: ApprovalReplyPhase;
  readonly reasonCode?: string;
}

const STORAGE_PREFIX = 'workbench.chat-approval-reply.v1:';
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PHASES: ReadonlySet<string> = new Set([
  'submitting',
  'accepted',
  'unknown',
  'refused'
]);
const byChat = new Map<string, Map<string, ApprovalReplyIntent>>();
const listeners = new Set<() => void>();
let hydrated = false;
let version = 0;

const DEFINITE_APPROVAL_REFUSALS: ReadonlyMap<string, number> = new Map([
  ['approval_not_current:409', 409],
  ['approval_not_found:404', 404],
  ['approval_reply_conflict:409', 409],
  ['approval_ownership_changed:409', 409],
  ['execution_terminal:409', 409],
  ['chat_archived:409', 409],
  ['invalid_request:400', 400],
  ['local_owner_required:409', 409],
  ['runtime_preparation_denied:409', 409]
]);

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

function chatKey(chatId: string): string {
  return `${STORAGE_PREFIX}${chatId}`;
}

function intentKey(executionId: string, requestId: string): string {
  return `${executionId}\u0000${requestId}`;
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

function parseIntent(value: unknown): ApprovalReplyIntent | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (
    !isUuid(raw.chatId) ||
    !isUuid(raw.inputId) ||
    !isUuid(raw.executionId) ||
    typeof raw.requestId !== 'string' ||
    raw.requestId.trim() === '' ||
    !isUuid(raw.operationId) ||
    (raw.decision !== 'once' && raw.decision !== 'reject') ||
    typeof raw.phase !== 'string' ||
    !PHASES.has(raw.phase)
  ) {
    return undefined;
  }
  return {
    chatId: raw.chatId,
    inputId: raw.inputId,
    executionId: raw.executionId,
    requestId: raw.requestId,
    operationId: raw.operationId,
    decision: raw.decision,
    phase: raw.phase as ApprovalReplyPhase,
    ...(typeof raw.reasonCode === 'string' ? { reasonCode: raw.reasonCode } : {})
  };
}

function parseChat(value: string | null): readonly ApprovalReplyIntent[] | undefined {
  if (value === null) return [];
  try {
    const raw = JSON.parse(value) as unknown;
    if (!Array.isArray(raw)) return undefined;
    const intents: ApprovalReplyIntent[] = [];
    const keys = new Set<string>();
    for (const entry of raw) {
      const intent = parseIntent(entry);
      if (intent === undefined) return undefined;
      const key = intentKey(intent.executionId, intent.requestId);
      if (keys.has(key)) return undefined;
      keys.add(key);
      intents.push(intent);
    }
    return intents;
  } catch {
    return undefined;
  }
}

/** A reloaded page has no live request; only explicit read-only checking is safe. */
function reloaded(intent: ApprovalReplyIntent): ApprovalReplyIntent {
  return intent.phase === 'submitting' ? { ...intent, phase: 'unknown' } : intent;
}

function persist(chatId: string, intents: readonly ApprovalReplyIntent[]): boolean {
  const store = storage();
  if (store === null) return false;
  try {
    if (intents.length === 0) store.removeItem(chatKey(chatId));
    else store.setItem(chatKey(chatId), JSON.stringify(intents));
    return true;
  } catch {
    return false;
  }
}

function emit(): void {
  version += 1;
  for (const listener of listeners) listener();
}

function mergeStored(
  chatId: string,
  stored: readonly ApprovalReplyIntent[],
  normalize: boolean
): void {
  const map = byChat.get(chatId) ?? new Map<string, ApprovalReplyIntent>();
  for (const raw of stored) {
    const key = intentKey(raw.executionId, raw.requestId);
    if (map.has(key)) continue;
    map.set(key, normalize ? reloaded(raw) : raw);
  }
  byChat.set(chatId, map);
}

function ensureHydrated(): boolean {
  if (hydrated) return true;
  const store = storage();
  if (store === null) return false;
  try {
    const keys: string[] = [];
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index);
      if (key !== null && key.startsWith(STORAGE_PREFIX)) keys.push(key);
    }
    for (const key of keys) {
      if (!key.startsWith(STORAGE_PREFIX)) continue;
      const chatId = key.slice(STORAGE_PREFIX.length);
      if (!isUuid(chatId)) {
        store.removeItem(key);
        continue;
      }
      const stored = parseChat(store.getItem(key));
      if (stored === undefined) {
        store.removeItem(key);
        continue;
      }
      mergeStored(chatId, stored, true);
    }
    hydrated = true;
    version += 1;
    for (const listener of listeners) listener();
    return true;
  } catch {
    return false;
  }
}

function readChat(chatId: string): readonly ApprovalReplyIntent[] | undefined {
  const store = storage();
  if (store === null) return undefined;
  try {
    return parseChat(store.getItem(chatKey(chatId)));
  } catch {
    return undefined;
  }
}

function intentsFor(chatId: string): readonly ApprovalReplyIntent[] {
  return [...(byChat.get(chatId)?.values() ?? [])];
}

export function subscribeApprovalReplyIntents(listener: () => void): () => void {
  ensureHydrated();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getApprovalReplyIntentVersion(): number {
  ensureHydrated();
  return version;
}

export function getApprovalReplyIntents(chatId: string): readonly ApprovalReplyIntent[] {
  return intentsFor(chatId);
}

export function getApprovalReplyIntent(
  chatId: string,
  executionId: string,
  requestId: string
): ApprovalReplyIntent | null {
  return byChat.get(chatId)?.get(intentKey(executionId, requestId)) ?? null;
}

/** Persist the exact original tuple before any Chat approval POST. */
export function setApprovalReplyIntent(intent: ApprovalReplyIntent): boolean {
  if (!ensureHydrated()) return false;
  const normalized = parseIntent({ ...intent, phase: 'submitting' });
  if (normalized === undefined) return false;
  const key = intentKey(normalized.executionId, normalized.requestId);
  const existing = byChat.get(normalized.chatId)?.get(key);
  if (existing !== undefined) return false;
  const stored = readChat(normalized.chatId);
  if (stored === undefined) return false;
  mergeStored(normalized.chatId, stored, false);
  const map =
    byChat.get(normalized.chatId) ?? new Map<string, ApprovalReplyIntent>();
  if (map.has(key)) return false;
  const next: ApprovalReplyIntent = { ...normalized, phase: 'submitting' };
  map.set(key, next);
  if (!persist(normalized.chatId, intentsFor(normalized.chatId))) {
    map.delete(key);
    return false;
  }
  byChat.set(normalized.chatId, map);
  emit();
  return true;
}

/**
 * Persist the latest local knowledge without ever dropping the original tuple.
 * If storage is unavailable, the in-memory intent still blocks a replacement
 * until this tab is discarded.
 */
export function updateApprovalReplyIntent(
  chatId: string,
  executionId: string,
  requestId: string,
  operationId: string,
  phase: ApprovalReplyPhase,
  reasonCode?: string
): boolean {
  if (!ensureHydrated()) return false;
  const key = intentKey(executionId, requestId);
  const map = byChat.get(chatId);
  if (map === undefined) return false;
  const current = map.get(key);
  if (current === undefined || current.operationId !== operationId) return false;
  const { reasonCode: _previous, ...base } = current;
  const next: ApprovalReplyIntent = {
    ...base,
    phase,
    ...(reasonCode === undefined ? {} : { reasonCode })
  };
  map.set(key, next);
  const persisted = persist(chatId, intentsFor(chatId));
  emit();
  return persisted;
}

/** Remove only the exact original intent; a later request identity is distinct. */
export function clearApprovalReplyIntent(
  chatId: string,
  executionId: string,
  requestId: string,
  operationId?: string
): boolean {
  if (!ensureHydrated()) return false;
  const key = intentKey(executionId, requestId);
  const map = byChat.get(chatId);
  if (map === undefined) return true;
  const current = map.get(key);
  if (current === undefined) return true;
  if (operationId !== undefined && current.operationId !== operationId) return false;
  map.delete(key);
  const persisted = persist(chatId, intentsFor(chatId));
  if (map.size === 0) byChat.delete(chatId);
  emit();
  return persisted;
}

export function isDefiniteApprovalRefusal(status: number, reasonCode: string): boolean {
  return DEFINITE_APPROVAL_REFUSALS.get(`${reasonCode}:${status}`) === status;
}

/** Exact public receipt identity, not a void success or a different request. */
export function matchesApprovalReplyReceipt(
  value: unknown,
  intent: ApprovalReplyIntent
): value is ChatApprovalReplyReceipt {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  const allowed = new Set([
    'operationId',
    'chatId',
    'inputId',
    'executionId',
    'requestId',
    'decision',
    'status',
    'reasonCode'
  ]);
  if (Object.keys(raw).some((key) => !allowed.has(key))) return false;
  return (
    raw.operationId === intent.operationId &&
    raw.chatId === intent.chatId &&
    raw.inputId === intent.inputId &&
    raw.executionId === intent.executionId &&
    raw.requestId === intent.requestId &&
    raw.decision === intent.decision &&
    (raw.status === 'accepted' || raw.status === 'unknown') &&
    (raw.reasonCode === undefined || typeof raw.reasonCode === 'string')
  );
}

/** Test helper: force a real rehydrate without deleting stored intents. */
export function resetApprovalReplyIntentMemory(): void {
  byChat.clear();
  hydrated = false;
  version += 1;
  for (const listener of listeners) listener();
}

/** Test/recovery helper; never called by render or mount effects. */
export function clearApprovalReplyIntents(): void {
  for (const chatId of [...byChat.keys()]) persist(chatId, []);
  byChat.clear();
  hydrated = false;
  version += 1;
  for (const listener of listeners) listener();
}
