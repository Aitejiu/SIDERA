import type { ChatProjectRef } from './types.js';

export type ChatDraftAttachmentStatus = 'uploading' | 'ready' | 'unknown' | 'local-error';

export interface ChatDraftAttachment {
  readonly clientUploadId: string;
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly attachmentId?: string;
  readonly sha256?: string;
  readonly status: ChatDraftAttachmentStatus;
  readonly error?: string;
}

export interface ChatPastedTextBlock {
  readonly id: string;
  readonly text: string;
  readonly lineCount: number;
  readonly charCount: number;
}

export interface ChatDraftRecord {
  readonly text: string;
  readonly revision: number;
  /** Ordered project selection for the same draft generation. */
  readonly projectRefs: readonly ChatProjectRef[];
  /** Ordered attachment selection; bytes live in browser storage, not here. */
  readonly attachments: readonly ChatDraftAttachment[];
  /** Large pasted text kept as removable chips instead of inflating the textarea. */
  readonly pastedBlocks?: readonly ChatPastedTextBlock[];
  /** Selected assistant text that will be prepended as a Markdown quote. */
  readonly quotedText?: string;
  /** Mounted `/` skill slug belonging to this exact draft generation. */
  readonly activeSkill?: string;
  /** Private identity of this exact edit generation; absent on legacy records. */
  readonly editId?: string;
}

export type ChatDraftAvailability = 'present' | 'missing' | 'unreadable';

export interface ChatNewDraftMeta {
  readonly roleId?: string;
  readonly directory?: string;
  readonly permissionMode?: import('./types.js').ExecutionPermissionMode;
  readonly model?: import('./types.js').ModelSelection;
  readonly thinking?: import('./types.js').ThinkingSelection;
}

const NEW_DRAFT_META_KEY = 'sidera.chat-new-draft-meta.v1';

const EMPTY: ChatDraftRecord = { text: '', revision: 0, projectRefs: [], attachments: [] };
const STORAGE_PREFIX = 'sidera.chat-draft.v1:';
const memory = new Map<string, ChatDraftRecord>();
const persisted = new Map<string, boolean>();
const availability = new Map<string, ChatDraftAvailability>();
const edited = new Map<string, boolean>();
const listeners = new Set<(chatId: string) => void>();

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

function newEditId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function attachments(value: unknown): readonly ChatDraftAttachment[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): ChatDraftAttachment[] => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return [];
    const raw = entry as Record<string, unknown>;
    if (
      typeof raw.clientUploadId !== 'string' ||
      typeof raw.filename !== 'string' ||
      typeof raw.contentType !== 'string' ||
      typeof raw.sizeBytes !== 'number' ||
      !Number.isSafeInteger(raw.sizeBytes) ||
      raw.sizeBytes < 0 ||
      !['uploading', 'ready', 'unknown', 'local-error'].includes(String(raw.status))
    ) {
      return [];
    }
    return [
      {
        clientUploadId: raw.clientUploadId,
        filename: raw.filename,
        contentType: raw.contentType,
        sizeBytes: raw.sizeBytes,
        status: raw.status as ChatDraftAttachmentStatus,
        ...(typeof raw.attachmentId === 'string' ? { attachmentId: raw.attachmentId } : {}),
        ...(typeof raw.sha256 === 'string' ? { sha256: raw.sha256 } : {}),
        ...(typeof raw.error === 'string' ? { error: raw.error } : {})
      }
    ];
  });
}

function parseActiveSkill(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function pastedBlocks(value: unknown): readonly ChatPastedTextBlock[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): ChatPastedTextBlock[] => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return [];
    const raw = entry as Record<string, unknown>;
    if (
      typeof raw.id !== 'string' ||
      raw.id === '' ||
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

function parse(value: string | null): ChatDraftRecord | undefined {
  if (value === null) return undefined;
  try {
    const record = JSON.parse(value) as {
      text?: unknown;
      revision?: unknown;
      projectRefs?: unknown;
      activeSkill?: unknown;
    };
    if (typeof record.text !== 'string' || typeof record.revision !== 'number') return undefined;
    const activeSkill = parseActiveSkill(record.activeSkill);
    const parsedPastedBlocks = pastedBlocks(
      (record as { pastedBlocks?: unknown }).pastedBlocks
    );
    return {
      text: record.text,
      revision: Math.max(0, record.revision),
      projectRefs: projectRefs(record.projectRefs),
      attachments: attachments((record as { attachments?: unknown }).attachments),
      ...(parsedPastedBlocks.length === 0 ? {} : { pastedBlocks: parsedPastedBlocks }),
      ...(typeof (record as { quotedText?: unknown }).quotedText === 'string' &&
      (record as { quotedText: string }).quotedText.trim() !== ''
        ? { quotedText: (record as { quotedText: string }).quotedText }
        : {}),
      ...(activeSkill === undefined ? {} : { activeSkill }),
      ...(typeof (record as { editId?: unknown }).editId === 'string' &&
      (record as { editId: string }).editId !== ''
        ? { editId: (record as { editId: string }).editId }
        : {})
    };
  } catch {
    return undefined;
  }
}

type StoredDraft =
  | { readonly status: 'present'; readonly record: ChatDraftRecord }
  | { readonly status: 'missing' }
  | { readonly status: 'unreadable' };

/** Distinguish a confirmed empty/missing key from a denied/failed read. */
function readStored(chatId: string): StoredDraft {
  const store = storage();
  if (store === null) return { status: 'unreadable' };
  try {
    const value = store.getItem(key(chatId));
    if (value === null) return { status: 'missing' };
    const record = parse(value);
    if (record === undefined) {
      try {
        store.removeItem(key(chatId));
      } catch {
        // Keep the visible empty draft; a later read retries the invalid key.
      }
      return { status: 'missing' };
    }
    return { status: 'present', record };
  } catch {
    return { status: 'unreadable' };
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
  if (stored.status === 'unreadable') {
    persisted.set(chatId, false);
    availability.set(chatId, 'unreadable');
    return EMPTY;
  }
  const record = stored.status === 'present' ? stored.record : EMPTY;
  memory.set(chatId, record);
  persisted.set(chatId, true);
  availability.set(chatId, stored.status);
  edited.set(chatId, false);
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

function notify(chatId: string): void {
  for (const listener of listeners) listener(chatId);
}

function store(chatId: string, record: ChatDraftRecord): ChatDraftRecord {
  memory.set(chatId, record);
  edited.set(chatId, true);
  availability.set(chatId, 'present');
  write(chatId, record);
  notify(chatId);
  return record;
}

export function subscribeChatDraft(listener: (chatId: string) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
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
  if (stored.status === 'unreadable') {
    persisted.set(chatId, false);
    availability.set(chatId, 'unreadable');
    return false;
  }
  const record = stored.status === 'present' ? stored.record : EMPTY;
  memory.set(chatId, record);
  persisted.set(chatId, true);
  availability.set(chatId, stored.status);
  edited.set(chatId, false);
  return true;
}

/**
 * Legacy drafts may have no private identity. Sending such a draft assigns one
 * and persists it before the pending input copies the same identity.
 */
export function ensureChatDraftEditId(chatId: string): string | undefined {
  const current = loadChatDraft(chatId);
  if (current.editId !== undefined) return current.editId;
  const next: ChatDraftRecord = { ...current, editId: newEditId() };
  if (!write(chatId, next)) return undefined;
  memory.set(chatId, next);
  return next.editId;
}

export function isChatDraftPersisted(chatId: string): boolean {
  return persisted.get(chatId) === true;
}

export function isChatDraftEdited(chatId: string): boolean {
  return edited.get(chatId) === true;
}

/**
 * 'unreadable' means the UI cannot currently distinguish a missing key from a
 * stored draft. Settlement must not write or remove the original id in this
 * state; 'missing' is a confirmed absence and may accept a snapshot fallback.
 */
export function chatDraftAvailability(chatId: string): ChatDraftAvailability {
  if (memory.has(chatId)) {
    if (edited.get(chatId) === true) return 'present';
    return availability.get(chatId) ?? 'present';
  }
  loadChatDraft(chatId);
  return availability.get(chatId) ?? 'unreadable';
}

/**
 * Every edit gets a new revision, including delete-and-retype of same text.
 * Omitting projectRefs preserves the current ordered selection; pass an array
 * to add, replace, or (with []) remove references in the same generation.
 */
export function updateChatDraft(
  chatId: string,
  text: string,
  projectRefsValue?: readonly ChatProjectRef[],
  minimumRevision = 0,
  attachmentsValue?: readonly ChatDraftAttachment[],
  activeSkillValue?: string | null,
  pastedBlocksValue?: readonly ChatPastedTextBlock[],
  quotedTextValue?: string | null
): ChatDraftRecord {
  const previous = loadChatDraft(chatId);
  const nextActiveSkill =
    activeSkillValue === undefined
      ? previous.activeSkill
      : parseActiveSkill(activeSkillValue);
  const nextPastedBlocks = pastedBlocksValue ?? previous.pastedBlocks ?? [];
  const nextQuotedText =
    quotedTextValue === undefined
      ? previous.quotedText
      : typeof quotedTextValue === 'string' && quotedTextValue.trim() !== ''
        ? quotedTextValue
        : undefined;
  return store(chatId, {
    text,
    // A missing key resets the cached revision to 0. While an original pending
    // input exists, a live edit must still be newer than that submitted
    // generation, even if the text happens to match it again.
    revision: Math.max(previous.revision, minimumRevision) + 1,
    projectRefs: projectRefsValue ?? previous.projectRefs,
    attachments: attachmentsValue ?? previous.attachments,
    ...(nextPastedBlocks.length === 0 ? {} : { pastedBlocks: nextPastedBlocks }),
    ...(nextQuotedText === undefined ? {} : { quotedText: nextQuotedText }),
    ...(nextActiveSkill === undefined ? {} : { activeSkill: nextActiveSkill }),
    editId: newEditId()
  });
}

export function clearChatDraft(chatId: string): boolean {
  const record: ChatDraftRecord = {
    text: '',
    revision: loadChatDraft(chatId).revision + 1,
    projectRefs: [],
    attachments: [],
    editId: newEditId()
  };
  if (!write(chatId, record)) return false;
  memory.set(chatId, record);
  edited.set(chatId, false);
  availability.set(chatId, 'present');
  notify(chatId);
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
  refs: readonly ChatProjectRef[],
  restoredAttachments: readonly ChatDraftAttachment[] = [],
  restoredActiveSkill?: string,
  restoredPastedBlocks: readonly ChatPastedTextBlock[] = [],
  restoredQuotedText?: string
): ChatDraftRecord | undefined {
  const normalizedSkill = parseActiveSkill(restoredActiveSkill);
  const record: ChatDraftRecord = {
    text,
    revision: loadChatDraft(chatId).revision + 1,
    projectRefs: refs,
    attachments: restoredAttachments,
    ...(restoredPastedBlocks.length === 0
      ? {}
      : { pastedBlocks: restoredPastedBlocks }),
    ...(restoredQuotedText === undefined || restoredQuotedText.trim() === ''
      ? {}
      : { quotedText: restoredQuotedText }),
    ...(normalizedSkill === undefined ? {} : { activeSkill: normalizedSkill }),
    editId: newEditId()
  };
  if (!write(chatId, record)) return undefined;
  memory.set(chatId, record);
  edited.set(chatId, false);
  availability.set(chatId, 'present');
  notify(chatId);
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

export type DirectoryCommandIntent =
  | { readonly kind: 'none' }
  | { readonly kind: 'valid' }
  | { readonly kind: 'invalid'; readonly message: string };

export type LocalCommandDraftIntent =
  | { readonly kind: 'none' }
  | { readonly kind: 'local'; readonly command: 'help' | 'status' }
  | { readonly kind: 'unknown'; readonly reason: 'unknown' | 'invalid' };

const LOCAL_COMMAND_EDGE_SPACES = /^[ \t]+|[ \t]+$/g;
const COMMAND_LIKE_TOKEN = /^\/[A-Za-z][A-Za-z0-9_-]*$/;

/**
 * Classify only a standalone Workbench local command. Multiline text, prose,
 * inline code, paths and the existing `/cd` family stay ordinary messages.
 * Unknown command-like text is never dispatched here; the caller must expose a
 * separate explicit ordinary-message action.
 */
export function parseLocalCommandInput(text: string): LocalCommandDraftIntent {
  if (text.includes('\n') || text.includes('\r')) {
    return { kind: 'none' };
  }
  const leading = text.replace(/^[ \t]+/, '');
  if (!leading.startsWith('/')) return { kind: 'none' };
  if (text.includes('\0')) {
    // A single-line NUL-bearing command-like draft must not fall through to
    // ordinary `/inputs`; keep it behind the explicit ordinary-message action.
    // Use the same first-word boundary as the normal branch (NBSP etc. are
    // boundaries) and cut at NUL as an additional terminator.
    const beforeNul = leading.slice(0, leading.indexOf('\0'));
    const prefix = /^\S+/.exec(beforeNul)?.[0] ?? '';
    if (!COMMAND_LIKE_TOKEN.test(prefix)) return { kind: 'none' };
    if (prefix.startsWith('/cd')) return { kind: 'none' };
    return { kind: 'unknown', reason: 'invalid' };
  }
  const firstToken = /^\S+/.exec(leading)?.[0] ?? '';
  if (!COMMAND_LIKE_TOKEN.test(firstToken)) return { kind: 'none' };
  // `/cdx`, `/cd-foo` and other /cd-prefixed tokens keep current behavior.
  if (firstToken.startsWith('/cd')) return { kind: 'none' };
  const trimmed = text.replace(LOCAL_COMMAND_EDGE_SPACES, '');
  if (trimmed === '/help') return { kind: 'local', command: 'help' };
  if (trimmed === '/status') return { kind: 'local', command: 'status' };
  const boundary = trimmed.startsWith('/help')
    ? trimmed[5]
    : trimmed.startsWith('/status')
      ? trimmed[7]
      : undefined;
  if (boundary === ' ' || boundary === '\t') {
    return { kind: 'unknown', reason: 'invalid' };
  }
  return { kind: 'unknown', reason: 'unknown' };
}

/**
 * Mirror the Chat module's `/cd` token boundaries for Web classification only.
 * This never resolves, expands or executes the path; the server remains the
 * authority for authorization, canonicalization and the actual move.
 */
export function parseDirectoryCommandInput(text: string): DirectoryCommandIntent {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/cd')) return { kind: 'none' };
  if (trimmed.length > 3) {
    const boundary = trimmed[3];
    const commandBoundary =
      boundary === ' ' ||
      boundary === '\t' ||
      boundary === '\n' ||
      boundary === '\r' ||
      boundary === '\0';
    if (!commandBoundary) return { kind: 'none' };
  }
  if (text.includes('\n') || text.includes('\r') || text.includes('\0')) {
    return {
      kind: 'invalid',
      message: '目录命令必须写在一行内。'
    };
  }
  if (trimmed.length === 3) {
    return {
      kind: 'invalid',
      message: '请填写一个目录路径，再发送 /cd。'
    };
  }
  const rest = trimmed.slice(3).trim();
  const first = rest[0]!;
  if (first === '"' || first === "'") {
    if (rest.length < 2 || rest[rest.length - 1] !== first) {
      return {
        kind: 'invalid',
        message: '目录路径的引号未配对。'
      };
    }
    const value = rest.slice(1, -1);
    if (value === '' || value.includes(first)) {
      return {
        kind: 'invalid',
        message: '目录路径格式不正确。'
      };
    }
    return { kind: 'valid' };
  }
  if (/\s/.test(rest) || rest.includes('"') || rest.includes("'")) {
    return {
      kind: 'invalid',
      message: '含空格的路径需要整段加引号；路径必须是一个参数。'
    };
  }
  return { kind: 'valid' };
}

const PERMISSION_MODES: ReadonlySet<string> = new Set([
  'full-access',
  'auto',
  'accept-edits',
  'plan',
  'inherit'
]);

function parseNewDraftMeta(raw: unknown): ChatNewDraftMeta {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  const model =
    typeof record.model === 'object' && record.model !== null && !Array.isArray(record.model)
      ? (() => {
          const value = record.model as Record<string, unknown>;
          if (typeof value.providerId !== 'string' || typeof value.modelId !== 'string') {
            return undefined;
          }
          return {
            providerId: value.providerId,
            modelId: value.modelId,
            ...(typeof value.variant === 'string' ? { variant: value.variant } : {})
          };
        })()
      : undefined;
  const thinking =
    typeof record.thinking === 'object' && record.thinking !== null && !Array.isArray(record.thinking)
      ? (() => {
          const value = record.thinking as Record<string, unknown>;
          return typeof value.variant === 'string' ? { variant: value.variant } : undefined;
        })()
      : undefined;
  return {
    ...(typeof record.roleId === 'string' && record.roleId !== '' ? { roleId: record.roleId } : {}),
    ...(typeof record.directory === 'string' && record.directory !== ''
      ? { directory: record.directory }
      : {}),
    ...(typeof record.permissionMode === 'string' && PERMISSION_MODES.has(record.permissionMode)
      ? {
          permissionMode:
            record.permissionMode as import('./types.js').ExecutionPermissionMode
        }
      : {}),
    ...(model === undefined ? {} : { model }),
    ...(thinking === undefined ? {} : { thinking })
  };
}

export function loadNewChatDraftMeta(): ChatNewDraftMeta {
  const store = storage();
  if (store === null) return {};
  try {
    const raw = store.getItem(NEW_DRAFT_META_KEY);
    if (raw === null) return {};
    return parseNewDraftMeta(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function saveNewChatDraftMeta(meta: ChatNewDraftMeta): boolean {
  const store = storage();
  if (store === null) return false;
  try {
    store.setItem(NEW_DRAFT_META_KEY, JSON.stringify(meta));
    return true;
  } catch {
    return false;
  }
}

export function clearNewChatDraftMeta(): void {
  const store = storage();
  if (store === null) return;
  try {
    store.removeItem(NEW_DRAFT_META_KEY);
  } catch {
    // Storage may be unavailable; the in-memory form state is cleared anyway.
  }
}
