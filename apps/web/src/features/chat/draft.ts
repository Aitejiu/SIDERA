export interface ChatDraftRecord {
  readonly text: string;
  readonly revision: number;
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

function parse(value: string | null): ChatDraftRecord | undefined {
  if (value === null) return undefined;
  try {
    const record = JSON.parse(value) as { text?: unknown; revision?: unknown };
    if (typeof record.text !== 'string' || typeof record.revision !== 'number') return undefined;
    return { text: record.text, revision: Math.max(0, record.revision) };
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
  const record = stored ?? { text: '', revision: 0 };
  memory.set(chatId, record);
  return record;
}

function store(chatId: string, record: ChatDraftRecord): ChatDraftRecord {
  memory.set(chatId, record);
  try {
    // An empty draft still carries its edit generation while a submission is
    // unresolved; removing the key would make a refresh look like revision 0.
    storage()?.setItem(key(chatId), JSON.stringify(record));
  } catch {
    // Keep the visible in-memory draft; do not claim it was persisted.
  }
  return record;
}

/** Every edit gets a new revision, including delete-and-retype of same text. */
export function updateChatDraft(chatId: string, text: string): ChatDraftRecord {
  const previous = loadChatDraft(chatId);
  return store(chatId, { text, revision: previous.revision + 1 });
}

export function clearChatDraft(chatId: string): void {
  store(chatId, { text: '', revision: loadChatDraft(chatId).revision + 1 });
}

/**
 * Consume a submitted draft only when both the text and its edit revision are
 * still the submitted snapshot. Deleting and retyping identical text is a new
 * edit revision and must survive the old acknowledgement.
 */
export function draftAfterAck(
  current: string,
  submittedSnapshot: string,
  currentRevision?: number,
  submittedRevision?: number
): string {
  if (current !== submittedSnapshot) return current;
  if (
    currentRevision !== undefined &&
    submittedRevision !== undefined &&
    currentRevision !== submittedRevision
  ) {
    return current;
  }
  return '';
}

export function isDirectoryCommand(text: string): boolean {
  const trimmed = text.trim();
  return trimmed === '/cd' || trimmed.startsWith('/cd ');
}
