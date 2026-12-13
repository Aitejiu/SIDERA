import { useSyncExternalStore } from 'react';

import type { TaskShare, TaskShareMode } from './types.js';

export interface ParsedConversationShareBlock {
  readonly shareId: string;
  readonly sourceChatId: string;
  readonly sourceTitle: string;
  readonly title: string;
  readonly mode: TaskShareMode;
  readonly turnCount: number;
  readonly searchable: boolean;
  readonly sender: 'human' | 'agent';
  readonly cleanBodyMarkdown: string;
  readonly previewLines: readonly string[];
  readonly trailingNote: string;
  readonly legacy: boolean;
}

export interface StagedShareDraft {
  readonly shareId: string;
  readonly targetChatId: string;
  readonly sourceChatId: string;
  readonly sourceTitle: string;
  readonly title: string;
  readonly mode: TaskShareMode;
  readonly turnCount: number;
  readonly searchable: boolean;
  readonly stagedEnvelopeMarkdown: string;
  readonly summaryPreview: string;
  readonly stagedAt: string;
}

const STAGED_SHARE_STORAGE_KEY = 'sidera.staged-share-drafts.v1';

const STRUCTURED_ENVELOPE_RE =
  /^\s*<sidera_conversation_share\s+([^>]+)>([\s\S]*?)<\/sidera_conversation_share>(?:\s*\n?([\s\S]*))?$/i;

const LEGACY_HEADER_RE = /^\[SIDERA Shared Conversation:\s*([^\]]+)\]\s*$/;
const LEGACY_SOURCE_RE = /^-\s*Source:\s*(.+?)\s*\(([0-9a-f-]{8,}|[^)]+)\)\s*$/i;
const LEGACY_SHARE_ID_RE =
  /^-\s*Share ID:\s*(shr_[0-9a-f]+|[^\s(]+)\s*\((summary_and_index|selected_turns),\s*(\d+)\s+turns?\s+snapshot\)\s*$/i;

function unescapeXmlAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function unescapeEnvelopeBody(body: string): string {
  return body.replace(/&lt;\/sidera_conversation_share&gt;/gi, '</sidera_conversation_share>');
}

function parseXmlAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_][\w-]*)\s*=\s*"([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(raw)) !== null) {
    attrs[match[1]!.toLowerCase()] = unescapeXmlAttr(match[2]!);
  }
  return attrs;
}

function stripModelCliInstructions(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const kept: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^On-demand history search authorized for this snapshot:/i.test(trimmed)) continue;
    if (/^-\s*`?sidera\s+task\s+(?:search-shared|read-shared)\b/i.test(trimmed)) continue;
    if (/^Retrieve detailed turns from the previous conversation on demand/i.test(trimmed)) continue;
    kept.push(line);
  }
  return kept.join('\n').trim();
}

function formatPreviewLine(line: string): string {
  return line
    .replace(/^#{1,6}\s+/, '')
    .replace(/^>\s*User:\s*/i, '用户：')
    .replace(/^Assistant:\s*/i, '助手：')
    .replace(/^-\s*\*\*(.+?)\*\*\s*$/, '$1')
    .replace(/^\*\*Turn\s*#(\d+)\*\*$/i, '第 $1 轮')
    .replace(/^-\s+/, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .trim();
}

export function extractSharePreviewLines(cleanMarkdown: string, maxLines = 3): readonly string[] {
  const lines = cleanMarkdown.split(/\r?\n/);
  const preview: string[] = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed === '' || /^###\s*Selected Turns$/i.test(trimmed)) continue;
    const formatted = formatPreviewLine(trimmed);
    if (formatted === '') continue;
    const chars = Array.from(formatted);
    const bounded = chars.length > 120 ? `${chars.slice(0, 119).join('')}…` : formatted;
    preview.push(bounded);
    if (preview.length >= maxLines) break;
  }
  return preview;
}

/**
 * Pure parser recognizing unified `<sidera_conversation_share ...>` envelopes
 * and legacy `[SIDERA Shared Conversation: ...]` headers while stripping
 * internal XML, UUIDs, and CLI retrieval instructions from human display.
 */
export function parseConversationShareMessage(
  rawText: string
): ParsedConversationShareBlock | null {
  if (typeof rawText !== 'string' || rawText.trim() === '') return null;

  const trimmedStart = rawText.trimStart();
  if (trimmedStart.startsWith('<sidera_conversation_share')) {
    const match = STRUCTURED_ENVELOPE_RE.exec(rawText);
    if (match === null) return null;
    const attrs = parseXmlAttributes(match[1] ?? '');
    const shareId = attrs.id?.trim() ?? '';
    if (shareId === '') return null;
    const sourceChatId = attrs.source_chat?.trim() ?? '';
    const sourceTitle = attrs.source_title?.trim() || attrs.title?.trim() || '原对话';
    const title = attrs.title?.trim() || sourceTitle;
    const mode: TaskShareMode =
      attrs.mode === 'selected_turns' ? 'selected_turns' : 'summary_and_index';
    const parsedTurns = Number(attrs.turns ?? '0');
    const turnCount = Number.isFinite(parsedTurns) && parsedTurns >= 0 ? Math.trunc(parsedTurns) : 0;
    const searchable = attrs.searchable === 'true';
    const sender: 'human' | 'agent' = attrs.sender === 'agent' ? 'agent' : 'human';
    const rawBody = unescapeEnvelopeBody(match[2] ?? '');
    const cleanBodyMarkdown = stripModelCliInstructions(rawBody);
    const trailingNote = (match[3] ?? '').trim();

    return {
      shareId,
      sourceChatId,
      sourceTitle,
      title,
      mode,
      turnCount,
      searchable,
      sender,
      cleanBodyMarkdown,
      previewLines: extractSharePreviewLines(cleanBodyMarkdown, 3),
      trailingNote,
      legacy: false
    };
  }

  if (trimmedStart.startsWith('[SIDERA Shared Conversation:')) {
    const lines = trimmedStart.split(/\r?\n/);
    const headerMatch = LEGACY_HEADER_RE.exec(lines[0] ?? '');
    if (headerMatch === null) return null;
    const title = headerMatch[1]!.trim() || '对话分享';
    let sourceTitle = title;
    let sourceChatId = '';
    let shareId = '';
    let mode: TaskShareMode = 'summary_and_index';
    let turnCount = 0;
    let bodyStart = 1;

    for (let i = 1; i < Math.min(lines.length, 6); i += 1) {
      const line = (lines[i] ?? '').trim();
      if (line === '') {
        bodyStart = i + 1;
        break;
      }
      const srcMatch = LEGACY_SOURCE_RE.exec(line);
      if (srcMatch !== null) {
        sourceTitle = srcMatch[1]!.trim() || title;
        sourceChatId = srcMatch[2]!.trim();
        bodyStart = i + 1;
        continue;
      }
      const idMatch = LEGACY_SHARE_ID_RE.exec(line);
      if (idMatch !== null) {
        shareId = idMatch[1]!.trim();
        mode = idMatch[2] === 'selected_turns' ? 'selected_turns' : 'summary_and_index';
        turnCount = Number(idMatch[3] ?? '0');
        bodyStart = i + 1;
        continue;
      }
    }

    if (shareId === '') return null;
    const rawBody = lines.slice(bodyStart).join('\n');
    const searchable = /sidera\s+task\s+search-shared\b/i.test(rawBody);
    const cleanBodyMarkdown = stripModelCliInstructions(rawBody);

    return {
      shareId,
      sourceChatId,
      sourceTitle,
      title,
      mode,
      turnCount,
      searchable,
      sender: 'human',
      cleanBodyMarkdown,
      previewLines: extractSharePreviewLines(cleanBodyMarkdown, 3),
      trailingNote: '',
      legacy: true
    };
  }

  return null;
}

/** Combines a staged share envelope with optional trailing user instructions. */
export function composeStagedShareOutgoingText(
  stagedEnvelopeMarkdown: string,
  userText: string
): string {
  const envelope = stagedEnvelopeMarkdown.trim();
  const note = userText.trim();
  if (envelope === '') return userText;
  return note === '' ? envelope : `${envelope}\n\n${note}`;
}

export function buildFallbackEnvelopeFromShare(share: TaskShare): string {
  const escapeAttr = (value: string) =>
    value
      .replace(/[\r\n]+/g, ' ')
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  const turnsCount =
    share.mode === 'selected_turns' ? share.selectedTurns.length : share.snapshotTurnCount;
  const sourceTitle = share.sourceTitle || share.title;
  const openTag =
    `<sidera_conversation_share` +
    ` id="${escapeAttr(share.shareId)}"` +
    ` source_chat="${escapeAttr(share.sourceChatId)}"` +
    ` source_title="${escapeAttr(sourceTitle)}"` +
    ` mode="${share.mode}"` +
    ` turns="${turnsCount}"` +
    ` searchable="${share.searchable ? 'true' : 'false'}"` +
    ` sender="human">`;
  const body = share.summaryMarkdown
    .trim()
    .replace(/<\/sidera_conversation_share\s*>/gi, '&lt;/sidera_conversation_share&gt;');
  return body === ''
    ? `${openTag}\n</sidera_conversation_share>`
    : `${openTag}\n${body}\n</sidera_conversation_share>`;
}

const STRUCTURED_ENVELOPE_PREFIX_RE =
  /^\s*(<sidera_conversation_share\s+[^>]+>[\s\S]*?<\/sidera_conversation_share>)/i;

function escapeXmlAttrForEnvelope(value: string): string {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Reconstructs a `StagedShareDraft` and clean trailing note from a previously
 * sent share message so "编辑并重发" restores `<StagedShareDraftSlot />` above
 * the composer instead of dumping raw XML/UUID/CLI into the human textarea.
 */
export function extractStagedShareDraftFromMessage(
  rawText: string,
  targetChatId: string
): { readonly draft: StagedShareDraft; readonly trailingNote: string } | null {
  const parsed = parseConversationShareMessage(rawText);
  if (parsed === null) return null;
  let stagedEnvelopeMarkdown: string;
  const prefixMatch = STRUCTURED_ENVELOPE_PREFIX_RE.exec(rawText);
  if (prefixMatch !== null) {
    stagedEnvelopeMarkdown = prefixMatch[1]!.trim();
  } else {
    const openTag =
      `<sidera_conversation_share` +
      ` id="${escapeXmlAttrForEnvelope(parsed.shareId)}"` +
      ` source_chat="${escapeXmlAttrForEnvelope(parsed.sourceChatId)}"` +
      ` source_title="${escapeXmlAttrForEnvelope(parsed.sourceTitle)}"` +
      ` mode="${parsed.mode}"` +
      ` turns="${parsed.turnCount}"` +
      ` searchable="${parsed.searchable ? 'true' : 'false'}"` +
      ` sender="${parsed.sender}">`;
    const body = parsed.cleanBodyMarkdown
      .trim()
      .replace(/<\/sidera_conversation_share\s*>/gi, '&lt;/sidera_conversation_share&gt;');
    stagedEnvelopeMarkdown =
      body === ''
        ? `${openTag}\n</sidera_conversation_share>`
        : `${openTag}\n${body}\n</sidera_conversation_share>`;
  }
  const summaryPreview =
    parsed.previewLines.slice(0, 2).join(' · ') || parsed.title || parsed.sourceTitle;
  return {
    draft: {
      shareId: parsed.shareId,
      targetChatId,
      sourceChatId: parsed.sourceChatId,
      sourceTitle: parsed.sourceTitle,
      title: parsed.title,
      mode: parsed.mode,
      turnCount: parsed.turnCount,
      searchable: parsed.searchable,
      stagedEnvelopeMarkdown,
      summaryPreview,
      stagedAt: new Date().toISOString()
    },
    trailingNote: parsed.trailingNote
  };
}

/**
 * Sanitizes a user message for composer ArrowUp history recall: keeps only the
 * clean trailing note for share messages and returns `null` for share-only turns.
 */
export function formatShareHistoryEntry(rawText: string): string | null {
  const parsed = parseConversationShareMessage(rawText);
  if (parsed === null) return rawText;
  const note = parsed.trailingNote.trim();
  return note === '' ? null : note;
}

/**
 * Sanitizes a first-message snippet for sidebar default-title derivation so
 * unnamed chats never display raw `<sidera_conversation_share` or `shr_...`.
 */
export function formatShareSidebarFirstMessage(rawText: string): string {
  const parsed = parseConversationShareMessage(rawText);
  if (parsed === null) return rawText;
  const note = parsed.trailingNote.trim();
  return note !== '' ? note : `分享：${parsed.sourceTitle}`;
}

/**
 * Formats a user message for Markdown export, turning share envelopes into a
 * clean human-readable blockquote with zero XML tags, UUIDs, or CLI instructions.
 */
export function formatShareMessageForMarkdownExport(rawText: string): string {
  const parsed = parseConversationShareMessage(rawText);
  if (parsed === null) return rawText.trim();
  const modeLabel =
    parsed.mode === 'selected_turns'
      ? `精选 ${parsed.turnCount} 轮`
      : parsed.searchable
        ? '智能总结 · 可检索'
        : '智能总结';
  const senderPrefix = parsed.sender === 'agent' ? '智能体分享' : '对话分享';
  const quoteLines = [`> **${senderPrefix}：${parsed.sourceTitle}**（${modeLabel}）`];
  const bodyLines = parsed.cleanBodyMarkdown.split(/\r?\n/).map((line) => line.trimEnd());
  if (bodyLines.some((line) => line.trim() !== '')) {
    quoteLines.push('>');
    for (const line of bodyLines) {
      quoteLines.push(line === '' ? '>' : `> ${line}`);
    }
  }
  const parts = [quoteLines.join('\n')];
  if (parsed.trailingNote !== '') {
    parts.push(parsed.trailingNote);
  }
  return parts.join('\n\n');
}

// ---- External Store for Per-Chat Staged Share Drafts ----

type StagedMap = Readonly<Record<string, StagedShareDraft>>;

const stagedListeners = new Set<() => void>();
let stagedSnapshot: StagedMap | null = null;

function readStorageMap(): StagedMap {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.sessionStorage.getItem(STAGED_SHARE_STORAGE_KEY);
    if (raw === null || raw === '') return {};
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const valid: Record<string, StagedShareDraft> = {};
    for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        typeof entry === 'object' &&
        entry !== null &&
        typeof (entry as Record<string, unknown>).shareId === 'string' &&
        typeof (entry as Record<string, unknown>).targetChatId === 'string' &&
        typeof (entry as Record<string, unknown>).stagedEnvelopeMarkdown === 'string'
      ) {
        valid[key] = entry as StagedShareDraft;
      }
    }
    return valid;
  } catch {
    return {};
  }
}

function ensureSnapshot(): StagedMap {
  if (stagedSnapshot === null) {
    stagedSnapshot = readStorageMap();
  }
  return stagedSnapshot;
}

function writeSnapshot(next: StagedMap): void {
  stagedSnapshot = next;
  if (typeof window !== 'undefined') {
    try {
      if (Object.keys(next).length === 0) {
        window.sessionStorage.removeItem(STAGED_SHARE_STORAGE_KEY);
      } else {
        window.sessionStorage.setItem(STAGED_SHARE_STORAGE_KEY, JSON.stringify(next));
      }
    } catch {
      // Fall back to in-memory snapshot if sessionStorage is unavailable.
    }
  }
  for (const listener of stagedListeners) {
    listener();
  }
}

export function setStagedShareDraft(draft: StagedShareDraft): void {
  const current = ensureSnapshot();
  writeSnapshot({ ...current, [draft.targetChatId]: draft });
}

export function getStagedShareDraft(chatId: string | undefined): StagedShareDraft | null {
  if (chatId === undefined || chatId === '') return null;
  return ensureSnapshot()[chatId] ?? null;
}

export function clearStagedShareDraft(chatId: string | undefined): void {
  if (chatId === undefined || chatId === '') return;
  const current = ensureSnapshot();
  if (!(chatId in current)) return;
  const next = { ...current };
  delete next[chatId];
  writeSnapshot(next);
}

export function subscribeStagedShareDrafts(listener: () => void): () => void {
  stagedListeners.add(listener);
  return () => {
    stagedListeners.delete(listener);
  };
}

export function useStagedShareDraft(chatId: string | undefined): StagedShareDraft | null {
  const map = useSyncExternalStore(subscribeStagedShareDrafts, ensureSnapshot, ensureSnapshot);
  if (chatId === undefined || chatId === '') return null;
  return map[chatId] ?? null;
}

export function resetStagedShareDraftsForTests(): void {
  stagedSnapshot = {};
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage.removeItem(STAGED_SHARE_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
  for (const listener of stagedListeners) {
    listener();
  }
}
