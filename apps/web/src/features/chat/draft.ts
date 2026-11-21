import type { ChatProjectRef } from './types.js';

export interface ChatDraftRecord {
  readonly text: string;
  readonly revision: number;
  /** Ordered project selection for the same draft generation. */
  readonly projectRefs: readonly ChatProjectRef[];
}

const STORAGE_PREFIX = 'workbench.chat-draft.v1:';
const memory = new Map<string, ChatDraftRecord>();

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

/**
 * Read the browser-local draft for one chat. This is presentation state only:
 * it is never a server-accepted message and never triggers submission.
 */
export function loadChatDraft(chatId: string): ChatDraftRecord {
  const cached = memory.get(chatId);
  if (cached !== undefined) return cached;
  const stored = parse(storage()?.getItem(key(chatId)) ?? null);
  const record = stored ?? { text: '', revision: 0, projectRefs: [] };
  memory.set(chatId, record);
  return record;
}

function write(chatId: string, record: ChatDraftRecord): boolean {
  const store = storage();
  if (store === null) return false;
  try {
    // An empty draft still carries its edit generation while a submission is
    // unresolved; removing the key would make a refresh look like revision 0.
    store.setItem(key(chatId), JSON.stringify(record));
    return true;
  } catch {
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
 * input id. A false result means the page cannot restore this text/revision
 * after refresh, so the caller must not POST yet.
 */
export function persistChatDraft(chatId: string): boolean {
  return write(chatId, loadChatDraft(chatId));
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
