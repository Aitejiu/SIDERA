import type { ChatProjectRef } from './types.js';

export interface ChatDraftRecord {
  readonly text: string;
  readonly revision: number;
  /** Ordered project selection for the same draft generation. */
  readonly projectRefs: readonly ChatProjectRef[];
}

const EMPTY: ChatDraftRecord = { text: '', revision: 0, projectRefs: [] };
const STORAGE_PREFIX = 'workbench.chat-draft.v1:';
const memory = new Map<string, ChatDraftRecord>();
const persisted = new Map<string, boolean>();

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

function parse(value: string | null): ChatDraftRecord | undefined {
  if (value === null) return undefined;
  try {
    const record = JSON.parse(value) as {
      text?: unknown;
      revision?: unknown;
      projectRefs?: unknown;
    };
    if (typeof record.text !== 'string' || typeof record.revision !== 'number') return undefined;
    return {
      text: record.text,
      revision: Math.max(0, record.revision),
      projectRefs: projectRefs(record.projectRefs)
    };
  } catch {
    return undefined;
  }
}

/** Distinguish a successful empty read from a denied/failed storage read. */
function readStored(chatId: string): { ok: boolean; record?: ChatDraftRecord } {
  const store = storage();
  if (store === null) return { ok: false };
  try {
    const value = store.getItem(key(chatId));
    if (value === null) return { ok: true };
    const record = parse(value);
    if (record === undefined) {
      try {
        store.removeItem(key(chatId));
      } catch {
        // Keep the visible empty draft; a later read retries the invalid key.
      }
      return { ok: true };
    }
    return { ok: true, record };
  } catch {
    return { ok: false };
  }
}

/**
 * Read the browser-local draft for one chat. A denied read is not cached as an
 * empty draft; the caller may keep showing empty text, but a later call must be
 * able to recover the stored generation instead of overwriting it.
 */
export function loadChatDraft(chatId: string): ChatDraftRecord {
  const cached = memory.get(chatId);
  if (cached !== undefined) return cached;
  const stored = readStored(chatId);
  if (!stored.ok) {
    persisted.set(chatId, false);
    return EMPTY;
  }
  const record = stored.record ?? EMPTY;
  memory.set(chatId, record);
  persisted.set(chatId, true);
  return record;
}

function write(chatId: string, record: ChatDraftRecord): boolean {
  const store = storage();
  if (store === null) {
    persisted.set(chatId, false);
    return false;
  }
  try {
    // An empty draft still carries its edit generation while a submission is
    // unresolved; removing the key would make a refresh look like revision 0.
    store.setItem(key(chatId), JSON.stringify(record));
    persisted.set(chatId, true);
    return true;
  } catch {
    persisted.set(chatId, false);
    return false;
  }
}

function store(chatId: string, record: ChatDraftRecord): ChatDraftRecord {
  memory.set(chatId, record);
  write(chatId, record);
  return record;
}

/**
 * Persist the exact visible draft generation before a submission claims a new
 * input id. A denied read is returned as failure rather than being written
 * over as an empty draft.
 */
export function persistChatDraft(chatId: string): boolean {
  const cached = memory.get(chatId);
  if (cached !== undefined) return write(chatId, cached);
  const stored = readStored(chatId);
  if (!stored.ok) {
    persisted.set(chatId, false);
    return false;
  }
  const record = stored.record ?? EMPTY;
  memory.set(chatId, record);
  persisted.set(chatId, true);
  return true;
}

export function isChatDraftPersisted(chatId: string): boolean {
  return persisted.get(chatId) === true;
}

/**
 * Every edit gets a new revision, including delete-and-retype of same text.
 * Omitting projectRefs preserves the current ordered selection; pass an array
 * to add, replace, or (with []) remove references in the same generation.
 */
export function updateChatDraft(
  chatId: string,
  text: string,
  projectRefsValue?: readonly ChatProjectRef[]
): ChatDraftRecord {
  const previous = loadChatDraft(chatId);
  return store(chatId, {
    text,
    revision: previous.revision + 1,
    projectRefs: projectRefsValue ?? previous.projectRefs
  });
}

export function clearChatDraft(chatId: string): boolean {
  const record: ChatDraftRecord = {
    text: '',
    revision: loadChatDraft(chatId).revision + 1,
    projectRefs: []
  };
  if (!write(chatId, record)) return false;
  memory.set(chatId, record);
  return true;
}

/**
 * Restore a submitted snapshot only when the draft module has no usable newer
 * generation. The caller decides that condition; a successful write is
 * required before any pending identity is removed.
 */
export function restoreChatDraft(
  chatId: string,
  text: string,
  refs: readonly ChatProjectRef[]
): ChatDraftRecord | undefined {
  const record: ChatDraftRecord = {
    text,
    revision: loadChatDraft(chatId).revision + 1,
    projectRefs: refs
  };
  if (!write(chatId, record)) return undefined;
  memory.set(chatId, record);
  return record;
}

/** True only while the draft is still the exact submitted text generation. */
export function draftIsSubmittedSnapshot(
  current: string,
  submittedSnapshot: string,
  currentRevision?: number,
  submittedRevision?: number
): boolean {
  return (
    current === submittedSnapshot &&
    (currentRevision === undefined ||
      submittedRevision === undefined ||
      currentRevision === submittedRevision)
  );
}

export function isDirectoryCommand(text: string): boolean {
  const trimmed = text.trim();
  return trimmed === '/cd' || trimmed.startsWith('/cd ');
}
