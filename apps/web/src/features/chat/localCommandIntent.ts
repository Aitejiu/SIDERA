import { parseLocalCommandInput } from './draft.js';
import { parseLocalCommandRecord } from './chatRecords.js';
import type { ChatLocalCommandReceipt, ChatRecord } from './types.js';

/**
 * One minimal per-chat, per-tab original local-command intent. The exact
 * chat/commandId/text/command/draft generation tuple is persisted before the
 * Chat-scoped POST; reload only exposes read-only checking, never a resend.
 */
export type LocalCommandPhase = 'submitting' | 'accepted' | 'unknown' | 'refused';

export interface LocalCommandIntent {
  readonly chatId: string;
  readonly commandId: string;
  readonly text: string;
  readonly command: 'help' | 'status';
  readonly draftEditId: string;
  readonly phase: LocalCommandPhase;
  readonly reasonCode?: string;
}

const STORAGE_PREFIX = 'workbench.chat-local-command.v1:';
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PHASES: ReadonlySet<string> = new Set([
  'submitting',
  'accepted',
  'unknown',
  'refused'
]);
const byChat = new Map<string, LocalCommandIntent>();
const listeners = new Set<() => void>();
let hydrated = false;

const DEFINITE_LOCAL_COMMAND_REFUSALS: ReadonlyMap<string, number> = new Map([
  ['local_command_invalid:400', 400],
  ['local_command_unknown:400', 400],
  ['invalid_request:400', 400],
  ['operation_conflict:409', 409],
  ['chat_archived:409', 409],
  ['chat_not_found:404', 404],
  ['chat_closed:503', 503]
]);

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

function parseIntent(value: unknown): LocalCommandIntent | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (
    !isUuid(raw.chatId) ||
    !isUuid(raw.commandId) ||
    typeof raw.text !== 'string' ||
    (raw.command !== 'help' && raw.command !== 'status') ||
    typeof raw.draftEditId !== 'string' ||
    raw.draftEditId === '' ||
    typeof raw.phase !== 'string' ||
    !PHASES.has(raw.phase)
  ) {
    return undefined;
  }
  const parsedText = parseLocalCommandInput(raw.text);
  if (
    parsedText.kind !== 'local' ||
    parsedText.command !== raw.command
  ) {
    return undefined;
  }
  return {
    chatId: raw.chatId,
    commandId: raw.commandId,
    text: raw.text,
    command: raw.command,
    draftEditId: raw.draftEditId,
    phase: raw.phase as LocalCommandPhase,
    ...(typeof raw.reasonCode === 'string' ? { reasonCode: raw.reasonCode } : {})
  };
}

/** A reloaded page has no live request; only explicit read-only checking is safe. */
function reloaded(intent: LocalCommandIntent): LocalCommandIntent {
  return intent.phase === 'submitting' ? { ...intent, phase: 'unknown' } : intent;
}

function persist(chatId: string, intent: LocalCommandIntent | null): boolean {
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

function emit(): void {
  for (const listener of listeners) listener();
}

function readStored(chatId: string): LocalCommandIntent | undefined | null {
  const store = storage();
  if (store === null) return undefined;
  try {
    const raw = store.getItem(key(chatId));
    if (raw === null) return null;
    const parsed = parseIntent(JSON.parse(raw) as unknown);
    if (parsed === undefined) {
      store.removeItem(key(chatId));
      return null;
    }
    return parsed;
  } catch {
    return undefined;
  }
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
      if (!isUuid(chatId)) {
        store.removeItem(storageKey);
        continue;
      }
      if (byChat.has(chatId)) continue;
      const parsed = parseIntent(JSON.parse(store.getItem(storageKey) ?? 'null') as unknown);
      if (parsed === undefined) {
        store.removeItem(storageKey);
        continue;
      }
      byChat.set(chatId, reloaded(parsed));
    }
    hydrated = true;
    for (const listener of listeners) listener();
    return true;
  } catch {
    return false;
  }
}

export function subscribeLocalCommandIntents(listener: () => void): () => void {
  ensureHydrated();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getLocalCommandIntent(chatId: string): LocalCommandIntent | null {
  ensureHydrated();
  return byChat.get(chatId) ?? null;
}

function isSettled(intent: LocalCommandIntent): boolean {
  return intent.phase === 'accepted' || intent.phase === 'refused';
}

/** Persist exactly one original tuple before any Chat local-command POST. */
export function setLocalCommandIntent(
  intent: LocalCommandIntent
): boolean {
  if (!ensureHydrated()) return false;
  const normalized = parseIntent(intent);
  if (normalized === undefined) return false;
  const current = byChat.get(normalized.chatId);
  if (current !== undefined && !isSettled(current)) return false;
  const stored = readStored(normalized.chatId);
  if (stored === undefined) return false;
  if (stored !== null && stored.commandId !== normalized.commandId && !isSettled(stored)) {
    byChat.set(normalized.chatId, reloaded(stored));
    emit();
    return false;
  }
  const next: LocalCommandIntent = { ...normalized };
  if (!persist(normalized.chatId, next)) return false;
  byChat.set(normalized.chatId, next);
  emit();
  return true;
}

export function markLocalCommandIntentUnknown(
  chatId: string,
  commandId: string
): boolean {
  if (!ensureHydrated()) return false;
  const current = byChat.get(chatId);
  if (current === undefined || current.commandId !== commandId) return false;
  if (current.phase === 'unknown') return true;
  const { reasonCode: _reasonCode, ...base } = current;
  const next: LocalCommandIntent = { ...base, phase: 'unknown' };
  byChat.set(chatId, next);
  const persisted = persist(chatId, next);
  emit();
  return persisted;
}

/** Re-persist the same original tuple before an explicit same-ID resubmit. */
export function beginLocalCommandResubmit(chatId: string, commandId: string): boolean {
  if (!ensureHydrated()) return false;
  const current = byChat.get(chatId);
  if (current === undefined || current.commandId !== commandId) return false;
  if (current.phase !== 'unknown') return false;
  const next: LocalCommandIntent = { ...current, phase: 'submitting' };
  if (!persist(chatId, next)) return false;
  byChat.set(chatId, next);
  emit();
  return true;
}

/** Remove only the exact original command identity. */
export function clearLocalCommandIntent(chatId: string, commandId: string): boolean {
  if (!ensureHydrated()) return false;
  const current = byChat.get(chatId);
  if (current === undefined) return true;
  if (current.commandId !== commandId) return false;
  const persisted = persist(chatId, null);
  if (!persisted) return false;
  byChat.delete(chatId);
  emit();
  return true;
}

export function isDefiniteLocalCommandRefusal(status: number, reasonCode: string): boolean {
  return DEFINITE_LOCAL_COMMAND_REFUSALS.get(`${reasonCode}:${status}`) === status;
}

export function matchesLocalCommandReceipt(
  value: unknown,
  intent: LocalCommandIntent
): value is ChatLocalCommandReceipt {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  const allowed = new Set([
    'commandId',
    'chatId',
    'command',
    'status',
    'record'
  ]);
  if (Object.keys(raw).some((key) => !allowed.has(key))) return false;
  if (
    raw.commandId !== intent.commandId ||
    raw.chatId !== intent.chatId ||
    raw.command !== intent.command ||
    (raw.status !== 'accepted' && raw.status !== 'duplicate')
  ) {
    return false;
  }
  const record = raw.record;
  if (typeof record !== 'object' || record === null || Array.isArray(record)) return false;
  const parsed = parseLocalCommandRecord(record as ChatRecord);
  return (
    parsed !== null &&
    parsed.chatId === intent.chatId &&
    parsed.commandId === intent.commandId &&
    parsed.command === intent.command
  );
}

export type LocalCommandRecordLookup =
  | { readonly status: 'none' }
  | { readonly status: 'one'; readonly record: ChatRecord }
  | { readonly status: 'ambiguous' };

/** Require exactly one physical record for the original command identity. */
export function findLocalCommandRecord(
  records: readonly ChatRecord[],
  intent: LocalCommandIntent
): LocalCommandRecordLookup {
  const bySequence = new Map<number, ChatRecord>();
  for (const record of records) {
    const parsed = parseLocalCommandRecord(record);
    if (
      parsed === null ||
      parsed.chatId !== intent.chatId ||
      parsed.commandId !== intent.commandId ||
      parsed.command !== intent.command
    ) {
      continue;
    }
    bySequence.set(record.sequence, record);
  }
  const matches = [...bySequence.values()];
  if (matches.length === 0) return { status: 'none' };
  if (matches.length > 1) return { status: 'ambiguous' };
  return { status: 'one', record: matches[0]! };
}

/** Test helper: force a real rehydrate without deleting stored intents. */
export function resetLocalCommandIntentMemory(): void {
  byChat.clear();
  hydrated = false;
  for (const listener of listeners) listener();
}

/** Test/recovery helper; never called by render or mount effects. */
export function clearLocalCommandIntents(): void {
  const store = storage();
  if (store) {
    try {
      const keys: string[] = [];
      for (let index = 0; index < store.length; index += 1) {
        const storageKey = store.key(index);
        if (storageKey?.startsWith(STORAGE_PREFIX)) keys.push(storageKey);
      }
      for (const storageKey of keys) store.removeItem(storageKey);
    } catch {
      // Test cleanup only; keep the in-memory clear below.
    }
  }
  byChat.clear();
  hydrated = false;
  for (const listener of listeners) listener();
}
