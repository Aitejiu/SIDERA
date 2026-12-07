import type { ChatSummary } from './types.js';

export const CHAT_READ_STATE_STORAGE_KEY = 'sidera.chat-read-state.v1';

export interface ChatReadState {
  readonly lastVisitedAt: Readonly<Record<string, string>>;
  readonly manualUnread: Readonly<Record<string, true>>;
}

const EMPTY: ChatReadState = { lastVisitedAt: {}, manualUnread: {} };
let cached: ChatReadState | null = null;

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

function parse(value: unknown): ChatReadState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return EMPTY;
  const raw = value as Record<string, unknown>;
  const lastVisitedAt: Record<string, string> = {};
  if (typeof raw.lastVisitedAt === 'object' && raw.lastVisitedAt !== null) {
    for (const [chatId, at] of Object.entries(raw.lastVisitedAt as Record<string, unknown>)) {
      if (typeof at === 'string' && at !== '') lastVisitedAt[chatId] = at;
    }
  }
  const manualUnread: Record<string, true> = {};
  if (typeof raw.manualUnread === 'object' && raw.manualUnread !== null) {
    for (const [chatId, flag] of Object.entries(raw.manualUnread as Record<string, unknown>)) {
      if (flag === true) manualUnread[chatId] = true;
    }
  }
  return { lastVisitedAt, manualUnread };
}

export function loadChatReadState(): ChatReadState {
  if (cached !== null) return cached;
  const store = storage();
  if (store === null) return EMPTY;
  try {
    const raw = store.getItem(CHAT_READ_STATE_STORAGE_KEY);
    cached = raw === null ? EMPTY : parse(JSON.parse(raw));
  } catch {
    cached = EMPTY;
  }
  return cached;
}

function save(state: ChatReadState): void {
  cached = state;
  const store = storage();
  if (store === null) return;
  try {
    store.setItem(CHAT_READ_STATE_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // A denied write keeps the in-memory state for this tab.
  }
}

export function markChatVisited(chatId: string, at: string): ChatReadState {
  const current = loadChatReadState();
  const lastVisitedAt = { ...current.lastVisitedAt, [chatId]: at };
  const manualUnread = { ...current.manualUnread };
  delete manualUnread[chatId];
  const next = { lastVisitedAt, manualUnread };
  save(next);
  return next;
}

export function markChatUnread(chatId: string): ChatReadState {
  const current = loadChatReadState();
  const next = {
    lastVisitedAt: current.lastVisitedAt,
    manualUnread: { ...current.manualUnread, [chatId]: true as const }
  };
  save(next);
  return next;
}

export function clearChatUnread(chatId: string): ChatReadState {
  const current = loadChatReadState();
  if (current.manualUnread[chatId] !== true) return current;
  const manualUnread = { ...current.manualUnread };
  delete manualUnread[chatId];
  const next = { lastVisitedAt: current.lastVisitedAt, manualUnread };
  save(next);
  return next;
}

export function seedReadBaseline(
  state: ChatReadState,
  chats: readonly ChatSummary[]
): ChatReadState {
  const lastVisitedAt = { ...state.lastVisitedAt };
  let changed = false;
  for (const chat of chats) {
    if (lastVisitedAt[chat.chatId] !== undefined) continue;
    lastVisitedAt[chat.chatId] = chat.updatedAt;
    changed = true;
  }
  if (!changed) return state;
  const next = { lastVisitedAt, manualUnread: state.manualUnread };
  save(next);
  return next;
}

const RUNNING_STATES = new Set(['preparing', 'waiting', 'running']);

/** A blue dot only appears for a settled, unviewed change or a manual mark. */
export function isChatUnread(
  chat: ChatSummary,
  state: ChatReadState,
  viewedChatId: string | null
): boolean {
  if (chat.chatId === viewedChatId) return false;
  if (state.manualUnread[chat.chatId] === true) return true;
  if (chat.status !== 'active') return false;
  if (
    chat.currentExecutionState !== undefined &&
    RUNNING_STATES.has(chat.currentExecutionState)
  ) {
    return false;
  }
  const visitedAt = state.lastVisitedAt[chat.chatId];
  if (visitedAt === undefined) return false;
  return chat.updatedAt > visitedAt;
}
