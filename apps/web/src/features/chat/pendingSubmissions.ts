import type { ChatDraftAttachment } from './draft.js';
import type { ChatProjectRef } from './types.js';

export type PendingPhase = 'submitting' | 'unknown';

export interface PendingSubmission {
  readonly inputId: string;
  readonly snapshot: string;
  readonly phase: PendingPhase;
  /** Revision of the draft snapshot; optional for legacy in-memory callers. */
  readonly draftRevision?: number;
  /** Private identity of the exact submitted draft generation. */
  readonly draftEditId?: string;
  /** Fallback copy of the selected refs when the draft key itself is lost. */
  readonly projectRefs?: readonly ChatProjectRef[];
  /** Lightweight attachment selection; bytes remain in browser storage. */
  readonly draftAttachments?: readonly ChatDraftAttachment[];
  /** Mounted `/` skill slug bound to this submission generation. */
  readonly activeSkill?: string;
  /** Explicit flag preserving live/legacy drafts (e.g. topbar directory switcher `/cd`). */
  readonly preserveDraft?: boolean;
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

function parseProjectRefs(value: unknown): readonly ChatProjectRef[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const refs: ChatProjectRef[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined;
    const raw = entry as Record<string, unknown>;
    if (typeof raw.relativePath !== 'string' || raw.relativePath === '') return undefined;
    const lineStart =
      typeof raw.lineStart === 'number' && Number.isSafeInteger(raw.lineStart) && raw.lineStart > 0
        ? raw.lineStart
        : undefined;
    const lineEnd =
      typeof raw.lineEnd === 'number' && Number.isSafeInteger(raw.lineEnd) && raw.lineEnd > 0
        ? raw.lineEnd
        : undefined;
    if ((lineStart === undefined) !== (lineEnd === undefined)) return undefined;
    refs.push({
      relativePath: raw.relativePath,
      ...(lineStart === undefined ? {} : { lineStart, lineEnd })
    });
  }
  return refs;
}

function parseDraftAttachments(value: unknown): readonly ChatDraftAttachment[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const attachments: ChatDraftAttachment[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined;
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
      return undefined;
    }
    attachments.push({
      clientUploadId: raw.clientUploadId,
      filename: raw.filename,
      contentType: raw.contentType,
      sizeBytes: raw.sizeBytes,
      status: raw.status as ChatDraftAttachment['status'],
      ...(typeof raw.attachmentId === 'string' ? { attachmentId: raw.attachmentId } : {}),
      ...(typeof raw.sha256 === 'string' ? { sha256: raw.sha256 } : {}),
      ...(typeof raw.error === 'string' ? { error: raw.error } : {})
    });
  }
  return attachments;
}

function parsePending(value: string | null): PendingSubmission | undefined {
  if (value === null) return undefined;
  try {
    const parsed = JSON.parse(value) as Partial<PendingSubmission> | null;
    if (
      parsed === null ||
      typeof parsed.inputId !== 'string' ||
      typeof parsed.snapshot !== 'string' ||
      (parsed.phase !== 'submitting' && parsed.phase !== 'unknown')
    ) {
      return undefined;
    }
    const refs = parseProjectRefs(parsed.projectRefs);
    const draftAttachments = parseDraftAttachments(parsed.draftAttachments);
    const activeSkill =
      typeof parsed.activeSkill === 'string' && parsed.activeSkill.trim() !== ''
        ? parsed.activeSkill.trim()
        : undefined;
    return {
      inputId: parsed.inputId,
      snapshot: parsed.snapshot,
      phase: parsed.phase,
      ...(typeof parsed.draftRevision === 'number'
        ? { draftRevision: parsed.draftRevision }
        : {}),
      ...(typeof parsed.draftEditId === 'string' && parsed.draftEditId !== ''
        ? { draftEditId: parsed.draftEditId }
        : {}),
      ...(refs === undefined ? {} : { projectRefs: refs }),
      ...(draftAttachments === undefined ? {} : { draftAttachments }),
      ...(activeSkill === undefined ? {} : { activeSkill }),
      ...(parsed.preserveDraft === true ? { preserveDraft: true } : {})
    };
  } catch {
    return undefined;
  }
}

/** A reloaded page has no live request; only the original id can be checked. */
function reloaded(pending: PendingSubmission): PendingSubmission {
  return pending.phase === 'unknown' ? pending : { ...pending, phase: 'unknown' };
}

function persist(chatId: string, pending: PendingSubmission | null): boolean {
  const store = storage();
  if (store === null) {
    // Memory-only settlement is valid only when there is no browser page.
    return typeof window === 'undefined' && pending === null;
  }
  try {
    if (pending === null) store.removeItem(key(chatId));
    else store.setItem(key(chatId), JSON.stringify(pending));
    return true;
  } catch {
    return false;
  }
}

/**
 * Return true only after a complete successful read. A denied getter/getItem
 * leaves the module unhydrated so a later attempt can still discover the
 * original pending identity instead of replacing it with a new input id.
 */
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
      // A live identity registered through the exact key while enumeration was
      // denied must keep its submitting phase; hydration only fills gaps.
      if (pendingByChat.has(chatId)) continue;
      const pending = parsePending(store.getItem(storageKey));
      if (pending === undefined) {
        store.removeItem(storageKey);
        continue;
      }
      pendingByChat.set(chatId, reloaded(pending));
    }
    hydrated = true;
    return true;
  } catch {
    return false;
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

/**
 * Re-read this chat's key before creating a new input id. A pending record
 * that could not be hydrated earlier must block a replacement send.
 */
export function refreshPendingSubmission(chatId: string): PendingSubmission | null {
  const existing = pendingByChat.get(chatId);
  if (existing !== undefined) return existing;
  const store = storage();
  if (store === null) return null;
  try {
    const raw = store.getItem(key(chatId));
    if (raw === null) return null;
    const parsed = parsePending(raw);
    if (parsed === undefined) {
      store.removeItem(key(chatId));
      return null;
    }
    const pending = reloaded(parsed);
    pendingByChat.set(chatId, pending);
    emit();
    return pending;
  } catch {
    return null;
  }
}

export function setPendingSubmission(chatId: string, pending: PendingSubmission): boolean {
  ensureHydrated();
  const current = pendingByChat.get(chatId);
  if (current !== undefined && current.inputId !== pending.inputId) {
    emit();
    return false;
  }
  const store = storage();
  if (store === null) return false;
  try {
    // Read the exact key before writing. Even if hydration could not enumerate
    // storage, a different persisted original id must never be overwritten.
    const stored = parsePending(store.getItem(key(chatId)));
    if (stored !== undefined && stored.inputId !== pending.inputId) {
      pendingByChat.set(chatId, reloaded(stored));
      emit();
      return false;
    }
  } catch {
    return false;
  }
  if (!persist(chatId, pending)) {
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
  pendingByChat.set(chatId, { ...current, phase: 'unknown' });
  emit();
  return true;
}

export function settlePendingSubmission(chatId: string, inputId: string): boolean {
  ensureHydrated();
  const current = pendingByChat.get(chatId);
  if (current === undefined || current.inputId !== inputId) return false;
  // Do not claim a durable settlement when the browser still holds the id.
  if (!persist(chatId, null)) return false;
  pendingByChat.delete(chatId);
  emit();
  return true;
}

/** Test/host boundary: remove all in-memory and browser-local pending ids. */
export function clearPendingSubmissions(): void {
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
  pendingByChat.clear();
  hydrated = false;
  emit();
}
