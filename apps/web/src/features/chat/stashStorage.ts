import type { ChatPastedTextBlock } from './draft.js';
import type { ChatProjectRef } from './types.js';

export interface ChatStashEntry {
  readonly id: string;
  readonly createdAt: string;
  readonly sourceChatId?: string;
  readonly text: string;
  readonly projectRefs: readonly ChatProjectRef[];
  readonly pastedBlocks: readonly ChatPastedTextBlock[];
  readonly activeSkill?: string | null;
}

export const CHAT_STASH_STORAGE_KEY = 'sidera.chat-stash.v1';
export const CHAT_STASH_MAX_ENTRIES = 20;

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

function projectRefs(value: unknown): readonly ChatProjectRef[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): ChatProjectRef[] => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return [];
    const raw = entry as Record<string, unknown>;
    if (typeof raw.relativePath !== 'string' || raw.relativePath === '') return [];
    const lineStart =
      typeof raw.lineStart === 'number' && Number.isSafeInteger(raw.lineStart) && raw.lineStart > 0
        ? raw.lineStart
        : undefined;
    const lineEnd =
      typeof raw.lineEnd === 'number' && Number.isSafeInteger(raw.lineEnd) && raw.lineEnd > 0
        ? raw.lineEnd
        : undefined;
    if ((lineStart === undefined) !== (lineEnd === undefined)) return [];
    return [
      {
        relativePath: raw.relativePath,
        ...(lineStart === undefined ? {} : { lineStart, lineEnd })
      }
    ];
  });
}

function pastedBlocks(value: unknown): readonly ChatPastedTextBlock[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): ChatPastedTextBlock[] => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return [];
    const raw = entry as Record<string, unknown>;
    if (
      typeof raw.id !== 'string' ||
      typeof raw.text !== 'string' ||
      typeof raw.lineCount !== 'number' ||
      !Number.isSafeInteger(raw.lineCount) ||
      raw.lineCount < 0 ||
      typeof raw.charCount !== 'number' ||
      !Number.isSafeInteger(raw.charCount) ||
      raw.charCount < 0
    ) {
      return [];
    }
    return [
      {
        id: raw.id,
        text: raw.text,
        lineCount: raw.lineCount,
        charCount: raw.charCount
      }
    ];
  });
}

function parseEntry(value: unknown): ChatStashEntry | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.id !== 'string' ||
    raw.id === '' ||
    typeof raw.createdAt !== 'string' ||
    typeof raw.text !== 'string'
  ) {
    return undefined;
  }
  return {
    id: raw.id,
    createdAt: raw.createdAt,
    ...(typeof raw.sourceChatId === 'string' && raw.sourceChatId !== ''
      ? { sourceChatId: raw.sourceChatId }
      : {}),
    text: raw.text,
    projectRefs: projectRefs(raw.projectRefs),
    pastedBlocks: pastedBlocks(raw.pastedBlocks),
    ...(typeof raw.activeSkill === 'string' && raw.activeSkill !== ''
      ? { activeSkill: raw.activeSkill }
      : { activeSkill: null })
  };
}

export function loadChatStash(): readonly ChatStashEntry[] {
  const store = storage();
  if (store === null) return [];
  try {
    const raw = store.getItem(CHAT_STASH_STORAGE_KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .flatMap((entry) => {
        const parsedEntry = parseEntry(entry);
        return parsedEntry === undefined ? [] : [parsedEntry];
      })
      .slice(0, CHAT_STASH_MAX_ENTRIES);
  } catch {
    return [];
  }
}

function saveChatStash(entries: readonly ChatStashEntry[]): void {
  const store = storage();
  if (store === null) return;
  try {
    store.setItem(
      CHAT_STASH_STORAGE_KEY,
      JSON.stringify(entries.slice(0, CHAT_STASH_MAX_ENTRIES))
    );
  } catch {
    // Storage may be unavailable; the in-memory caller keeps the visible state.
  }
}

function newStashId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export interface ChatStashDraft {
  readonly sourceChatId?: string;
  readonly text: string;
  readonly projectRefs: readonly ChatProjectRef[];
  readonly pastedBlocks: readonly ChatPastedTextBlock[];
  readonly activeSkill?: string | null;
}

/** Prepend one draft to the persistent stash, keeping only the newest 20 entries. */
export function pushChatStash(draft: ChatStashDraft): readonly ChatStashEntry[] {
  const entry: ChatStashEntry = {
    id: newStashId(),
    createdAt: new Date().toISOString(),
    ...(draft.sourceChatId === undefined ? {} : { sourceChatId: draft.sourceChatId }),
    text: draft.text,
    projectRefs: draft.projectRefs,
    pastedBlocks: draft.pastedBlocks,
    activeSkill: draft.activeSkill ?? null
  };
  const next = [entry, ...loadChatStash()].slice(0, CHAT_STASH_MAX_ENTRIES);
  saveChatStash(next);
  return next;
}

export function removeChatStashEntry(id: string): readonly ChatStashEntry[] {
  const next = loadChatStash().filter((entry) => entry.id !== id);
  saveChatStash(next);
  return next;
}
