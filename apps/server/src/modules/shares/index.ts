import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { readJsonFile, writeJsonAtomic0600 } from '../../shared/atomic-json.js';
import type { ChatMetadataStore } from '../../shared/chat-metadata-store.js';
import type {
  ChatCoordinationPort,
  ChatTranscriptSnapshot,
  ChatTranscriptTurn
} from '../../shared/chat-bridge.js';
import {
  HttpError,
  asRecord,
  badRequest,
  notFound,
  optionalRecord
} from '../../shared/http-errors.js';
import type {
  DemandBriefSharePort,
  ShareCreateInput,
  ShareCreateResult,
  SharePreviewInput
} from '../../shared/share-ports.js';

export interface SharesModuleOptions {
  readonly dataDir: string;
  readonly chatMetadataStore: ChatMetadataStore;
  readonly chatPort: ChatCoordinationPort;
  readonly demandBriefPort?: DemandBriefSharePort;
}

export interface SharesModule {
  readonly name: 'shares';
  previewShare(input: SharePreviewInput): Promise<Record<string, unknown>>;
  createShare(input: ShareCreateInput): Promise<ShareCreateResult>;
  register(app: FastifyInstance): void;
  dispose(): void;
}

export interface SanitizedShareTurn {
  readonly turnNumber: number;
  readonly turnId?: string;
  readonly runtimeId?: string;
  readonly model?: string | null;
  readonly userText: string;
  readonly assistantText: string;
  readonly timestamp?: string;
}

interface StoredShare {
  readonly shareId: string;
  readonly id: string;
  readonly chatId: string;
  readonly sourceChatId: string;
  readonly mode: 'selected_turns' | 'summary_and_index';
  readonly targetKind: 'chat' | 'demand_brief';
  readonly targetId: string;
  readonly targetChatId: string | null;
  readonly demandId: string | null;
  readonly spaceId: string | null;
  readonly deliveryMode: 'stage_draft' | 'send_now';
  readonly title: string;
  readonly envelope: string;
  readonly turnNumbers: readonly number[];
  readonly summaryMarkdown: string | null;
  readonly turns: readonly SanitizedShareTurn[];
  readonly delivered: boolean;
  readonly staged: boolean;
  readonly revoked: boolean;
  readonly revokedAt: string | null;
  readonly createdAt: string;
  readonly target: Record<string, unknown> | null;
}

interface SharesFile {
  readonly version: 1;
  readonly shares: Record<string, StoredShare>;
}

const REDACTED = '[REDACTED]';

export function redactShareText(input: string): string {
  let text = input;
  text = text.replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g, REDACTED);
  text = text.replace(/\bgh[pousr]_[A-Za-z0-9]{10,}\b/g, REDACTED);
  text = text.replace(/\bAKIA[0-9A-Z]{16}\b/g, REDACTED);
  text = text.replace(
    /(authorization\s*[:=]\s*bearer\s+)([A-Za-z0-9._~+/=-]{6,})/gi,
    `$1${REDACTED}`
  );
  text = text.replace(
    /(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password|passwd|pwd|token)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    `$1${REDACTED}`
  );
  return text;
}

function escapeEnvelopeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function sanitizeTurns(
  turns: readonly ChatTranscriptTurn[],
  turnNumbers?: readonly number[]
): SanitizedShareTurn[] {
  const wanted =
    turnNumbers !== undefined && turnNumbers.length > 0
      ? new Set(turnNumbers)
      : null;
  const result: SanitizedShareTurn[] = [];
  for (const turn of turns) {
    if (wanted !== null && !wanted.has(turn.turnNumber)) continue;
    result.push({
      turnNumber: turn.turnNumber,
      ...(turn.turnId !== undefined ? { turnId: turn.turnId } : {}),
      ...(turn.runtimeId !== undefined ? { runtimeId: turn.runtimeId } : {}),
      ...(turn.model !== undefined ? { model: turn.model } : {}),
      userText: redactShareText(turn.userText),
      assistantText: redactShareText(turn.assistantText),
      ...(turn.timestamp !== undefined ? { timestamp: turn.timestamp } : {})
    });
  }
  return result;
}

function buildSummaryMarkdown(title: string, turns: readonly SanitizedShareTurn[]): string {
  const lines: string[] = [`# ${title} · 对话摘要`, ''];
  if (turns.length === 0) {
    lines.push('- 暂无已完成轮次。');
    return lines.join('\n');
  }
  lines.push(`共 ${turns.length} 轮已完成对话。`);
  for (const turn of turns) {
    const userPreview = turn.userText.replace(/\s+/g, ' ').trim().slice(0, 100);
    const assistantPreview = turn.assistantText.replace(/\s+/g, ' ').trim().slice(0, 160);
    lines.push(
      `- 第 ${turn.turnNumber} 轮：用户「${userPreview}」→ 助手「${assistantPreview}」`
    );
  }
  return lines.join('\n');
}

function buildTurnIndexMarkdown(turns: readonly SanitizedShareTurn[]): string {
  if (turns.length === 0) return '- 暂无已完成轮次。';
  return turns
    .map((turn) => {
      const userPreview = turn.userText.replace(/\s+/g, ' ').trim().slice(0, 90);
      const assistantPreview = turn.assistantText.replace(/\s+/g, ' ').trim().slice(0, 110);
      return `- 第 ${turn.turnNumber} 轮 · 用户：${userPreview} · 助手：${assistantPreview}`;
    })
    .join('\n');
}

function buildEnvelope(input: {
  readonly shareId: string;
  readonly mode: 'selected_turns' | 'summary_and_index';
  readonly title: string;
  readonly chatId: string;
  readonly createdAt: string;
  readonly turns: readonly SanitizedShareTurn[];
  readonly summaryMarkdown: string | null;
}): string {
  const attributes = [
    `id="${escapeEnvelopeAttribute(input.shareId)}"`,
    `mode="${escapeEnvelopeAttribute(input.mode)}"`,
    `title="${escapeEnvelopeAttribute(input.title)}"`,
    `source-chat="${escapeEnvelopeAttribute(input.chatId)}"`,
    `created-at="${escapeEnvelopeAttribute(input.createdAt)}"`
  ].join(' ');
  const sections: string[] = [];
  if (input.mode === 'summary_and_index' || input.summaryMarkdown !== null) {
    sections.push(`## 精简总结\n\n${input.summaryMarkdown ?? buildSummaryMarkdown(input.title, input.turns)}`);
    sections.push(`## 轮次索引\n\n${buildTurnIndexMarkdown(input.turns)}`);
  }
  for (const turn of input.turns) {
    sections.push(
      `### 第 ${turn.turnNumber} 轮\n\n**用户**\n\n${turn.userText}\n\n**助手**\n\n${turn.assistantText}`
    );
  }
  return `<sidera_conversation_share ${attributes}>\n${sections.join('\n\n')}\n</sidera_conversation_share>`;
}

function parseTurnNumberList(value: unknown, label: string): number[] | undefined {
  if (value === undefined || value === null) return undefined;
  const list = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value
          .split(',')
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0)
          .map((entry) => Number(entry))
      : null;
  if (list === null) throw badRequest(`${label} must be an array of turn numbers`);
  const numbers: number[] = [];
  for (const entry of list) {
    if (typeof entry !== 'number' || !Number.isInteger(entry) || entry < 1) {
      throw badRequest(`${label} must contain positive integers`);
    }
    if (!numbers.includes(entry)) numbers.push(entry);
  }
  return numbers;
}

function parseCreateInput(raw: unknown): ShareCreateInput {
  const record =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const chatIdRaw = record.chatId ?? record.sourceChatId ?? record.source_chat_id;
  if (typeof chatIdRaw !== 'string' || chatIdRaw.trim().length === 0) {
    throw badRequest('chatId must be a non-empty string');
  }
  const modeRaw = record.mode ?? 'selected_turns';
  if (modeRaw !== 'selected_turns' && modeRaw !== 'summary_and_index') {
    throw badRequest('mode must be selected_turns or summary_and_index');
  }
  const turnNumbers =
    parseTurnNumberList(record.turnNumbers ?? record.turns, 'turnNumbers') ??
    parseTurnNumberList(record.selectedTurns ?? record.selected_turns, 'selectedTurns');
  const targetKindRaw = record.targetKind ?? record.target_kind ?? 'chat';
  if (targetKindRaw !== 'chat' && targetKindRaw !== 'demand_brief') {
    throw badRequest('targetKind must be chat or demand_brief');
  }
  const deliveryModeRaw = record.deliveryMode ?? record.delivery_mode ?? 'stage_draft';
  if (deliveryModeRaw !== 'stage_draft' && deliveryModeRaw !== 'send_now') {
    throw badRequest('deliveryMode must be stage_draft or send_now');
  }
  const readOptionalString = (...keys: readonly string[]): string | undefined => {
    for (const key of keys) {
      const value = record[key];
      if (typeof value === 'string' && value.trim().length > 0) return value.trim();
    }
    return undefined;
  };
  const targetRecord =
    typeof record.target === 'object' &&
    record.target !== null &&
    !Array.isArray(record.target)
      ? (record.target as Record<string, unknown>)
      : null;
  const readTargetString = (key: string): string | undefined => {
    const nested = targetRecord?.[key];
    if (typeof nested === 'string' && nested.trim().length > 0) return nested.trim();
    return undefined;
  };
  const targetChatId =
    readOptionalString('targetChatId', 'target_chat_id', 'targetChat') ??
    readTargetString('chatId') ??
    readTargetString('targetChatId');
  const targetId =
    readOptionalString('targetId', 'target_id', 'target') ??
    readTargetString('id');
  const demandId =
    readOptionalString('demandId', 'demand_id', 'targetDemandId') ??
    readTargetString('demandId');
  const spaceId =
    readOptionalString('spaceId', 'space_id') ?? readTargetString('spaceId');
  const title = readOptionalString('title');
  return {
    chatId: chatIdRaw.trim(),
    mode: modeRaw,
    ...(turnNumbers !== undefined ? { turnNumbers } : {}),
    targetKind: targetKindRaw,
    ...(targetChatId !== undefined ? { targetChatId } : {}),
    ...(targetId !== undefined ? { targetId } : {}),
    ...(demandId !== undefined ? { demandId } : {}),
    ...(spaceId !== undefined ? { spaceId } : {}),
    deliveryMode: deliveryModeRaw,
    ...(title !== undefined ? { title } : {}),
    ...(typeof record.generateSummary === 'boolean'
      ? { generateSummary: record.generateSummary }
      : {})
  };
}

function requireParam(params: unknown, key: string): string {
  const value = (params as Record<string, unknown> | undefined)?.[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw badRequest(`${key} is required`);
  }
  return value.trim();
}

function makeSnippet(text: string, index: number, length: number): string {
  const start = Math.max(0, index - 48);
  const end = Math.min(text.length, index + length + 72);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return `${prefix}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${suffix}`;
}

export function createSharesModule(options: SharesModuleOptions): SharesModule {
  const dataDir = path.resolve(options.dataDir);
  const storePath = path.join(dataDir, 'l4', 'shares.json');
  const loaded = readJsonFile<Partial<SharesFile> | null>(storePath, null);
  const shares: Record<string, StoredShare> = {};
  if (loaded?.shares && typeof loaded.shares === 'object') {
    for (const [shareId, raw] of Object.entries(loaded.shares)) {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
      const record = raw as unknown as StoredShare;
      if (typeof record.shareId === 'string' && typeof record.envelope === 'string') {
        shares[shareId] = record;
      }
    }
  }

  const save = (): void => {
    writeJsonAtomic0600(storePath, { version: 1, shares });
  };

  const requireShare = (shareId: string): StoredShare => {
    const share = shares[shareId];
    if (!share) {
      throw notFound(`Share not found: ${shareId}`, 'share_not_found');
    }
    if (share.revoked) {
      throw new HttpError(410, 'share_revoked', 'Conversation share has been revoked');
    }
    return share;
  };

  const loadTranscriptOrThrow = async (chatId: string): Promise<ChatTranscriptSnapshot> => {
    const transcript = await options.chatPort.readTranscript(chatId);
    if (!transcript) {
      throw notFound(`Chat not found: ${chatId}`, 'chat_not_found');
    }
    return transcript;
  };

  const previewShare = async (
    rawInput: SharePreviewInput
  ): Promise<Record<string, unknown>> => {
    const chatId = rawInput.chatId.trim();
    const transcript = await loadTranscriptOrThrow(chatId);
    const turns = sanitizeTurns(transcript.turns);
    const title = transcript.title || '对话';
    const summaryDraft = rawInput.generateSummary
      ? buildSummaryMarkdown(title, turns)
      : null;
    return {
      chatId,
      title,
      turnCount: turns.length,
      totalTurns: transcript.turns.length,
      turns,
      ...(summaryDraft !== null ? { summaryDraft, summary: summaryDraft } : {}),
      redacted: true
    };
  };

  const createShare = async (rawInput: ShareCreateInput): Promise<ShareCreateResult> => {
    const input = parseCreateInput(rawInput);
    const transcript = await loadTranscriptOrThrow(input.chatId);
    const title = input.title ?? `${transcript.title || '对话'} · 分享`;
    const mode = input.mode ?? 'selected_turns';
    const selectedTurns = sanitizeTurns(transcript.turns, input.turnNumbers);
    if (transcript.turns.length === 0) {
      throw badRequest('Chat has no completed turns to share', 'chat_has_no_turns');
    }
    if (input.turnNumbers !== undefined && selectedTurns.length === 0) {
      throw badRequest('No turns matched the selection', 'no_turns_selected');
    }
    const turnsForShare = selectedTurns.length > 0 ? selectedTurns : sanitizeTurns(transcript.turns);
    const summaryMarkdown =
      mode === 'summary_and_index' || input.generateSummary === true
        ? buildSummaryMarkdown(title, turnsForShare)
        : null;
    const shareId = `shr_${randomUUID()}`;
    const createdAt = new Date().toISOString();
    const envelope = buildEnvelope({
      shareId,
      mode,
      title,
      chatId: input.chatId,
      createdAt,
      turns: turnsForShare,
      summaryMarkdown
    });
    const targetKind = input.targetKind ?? 'chat';
    const deliveryMode = input.deliveryMode ?? 'stage_draft';
    const targetChatId =
      targetKind === 'chat'
        ? (input.targetChatId ?? input.targetId ?? null)
        : null;
    const demandId =
      targetKind === 'demand_brief'
        ? (input.demandId ?? input.targetId ?? null)
        : null;
    if (targetKind === 'chat' && (!targetChatId || targetChatId.length === 0)) {
      throw badRequest('targetChatId is required for targetKind chat');
    }
    if (targetKind === 'demand_brief' && (!demandId || demandId.length === 0)) {
      throw badRequest('demandId is required for targetKind demand_brief');
    }
    if (targetKind === 'chat') {
      const targetTranscript = await options.chatPort.readTranscript(targetChatId!);
      if (!targetTranscript) {
        throw notFound(`Target chat not found: ${targetChatId}`, 'target_chat_not_found');
      }
    }
    const turnNumbers = turnsForShare.map((turn) => turn.turnNumber);
    let delivered = false;
    let staged = false;
    let target: Record<string, unknown> | null = null;

    if (targetKind === 'chat') {
      const deliveryRecord = {
        shareId,
        envelope,
        deliveryMode,
        targetKind: 'chat' as const,
        createdAt,
        sourceChatId: input.chatId,
        title
      };
      options.chatMetadataStore.appendShareDelivery(
        targetChatId!,
        deliveryRecord,
        deliveryMode === 'send_now'
      );
      options.chatPort.publishEvent(targetChatId!, {
        kind: 'chat_updated',
        sessionId: targetChatId,
        timestamp: createdAt
      });
      if (deliveryMode === 'send_now') {
        const sendResult = await options.chatPort.sendMessage(targetChatId!, envelope, {
          deliveryMode: 'send'
        });
        delivered = true;
        staged = false;
        target = { chatId: targetChatId, result: sendResult };
      } else {
        delivered = false;
        staged = true;
        target = { chatId: targetChatId, staged: true };
      }
    } else {
      if (!options.demandBriefPort) {
        throw badRequest(
          'Demand brief delivery is not configured',
          'demand_brief_unavailable'
        );
      }
      const result = await options.demandBriefPort.appendShareToDemand({
        ...(input.spaceId !== undefined ? { spaceId: input.spaceId } : {}),
        demandId: demandId!,
        shareId,
        envelope,
        title,
        createdAt
      });
      delivered = true;
      staged = false;
      target = result as unknown as Record<string, unknown>;
    }

    const shareRecord: StoredShare = {
      shareId,
      id: shareId,
      chatId: input.chatId,
      sourceChatId: input.chatId,
      mode,
      targetKind,
      targetId: (targetKind === 'chat' ? targetChatId! : demandId!),
      targetChatId,
      demandId,
      spaceId: input.spaceId ?? null,
      deliveryMode,
      title,
      envelope,
      turnNumbers,
      summaryMarkdown,
      turns: turnsForShare,
      delivered,
      staged,
      revoked: false,
      revokedAt: null,
      createdAt,
      target
    };
    shares[shareId] = shareRecord;
    save();
    return {
      shareId,
      id: shareId,
      chatId: input.chatId,
      mode,
      targetKind,
      targetId: shareRecord.targetId,
      deliveryMode,
      envelope,
      title,
      turnNumbers,
      summaryMarkdown,
      delivered,
      staged,
      createdAt,
      share: shareRecord as unknown as Record<string, unknown>,
      ...(target !== null ? { target } : {})
    };
  };

  const getShareDetails = (shareId: string): Record<string, unknown> => {
    const share = requireShare(shareId);
    return {
      share,
      shareId: share.shareId,
      id: share.shareId,
      chatId: share.chatId,
      mode: share.mode,
      targetKind: share.targetKind,
      targetId: share.targetId,
      deliveryMode: share.deliveryMode,
      title: share.title,
      envelope: share.envelope,
      turnNumbers: share.turnNumbers,
      turns: share.turns,
      summaryMarkdown: share.summaryMarkdown,
      revoked: share.revoked,
      createdAt: share.createdAt
    };
  };

  const searchShare = (
    shareId: string,
    rawQuery: string
  ): Record<string, unknown> => {
    const share = requireShare(shareId);
    const query = rawQuery.trim();
    if (query.length === 0) {
      return { shareId, query, hits: [], total: 0 };
    }
    const needle = query.toLowerCase();
    const hits: Array<Record<string, unknown>> = [];
    for (const turn of share.turns) {
      const userIndex = turn.userText.toLowerCase().indexOf(needle);
      if (userIndex >= 0) {
        hits.push({
          turnNumber: turn.turnNumber,
          field: 'user',
          snippet: makeSnippet(turn.userText, userIndex, query.length)
        });
      }
      const assistantIndex = turn.assistantText.toLowerCase().indexOf(needle);
      if (assistantIndex >= 0) {
        hits.push({
          turnNumber: turn.turnNumber,
          field: 'assistant',
          snippet: makeSnippet(turn.assistantText, assistantIndex, query.length)
        });
      }
    }
    if (share.summaryMarkdown) {
      const summaryIndex = share.summaryMarkdown.toLowerCase().indexOf(needle);
      if (summaryIndex >= 0) {
        hits.push({
          turnNumber: null,
          field: 'summary',
          snippet: makeSnippet(share.summaryMarkdown, summaryIndex, query.length)
        });
      }
    }
    return { shareId, query, hits, total: hits.length };
  };

  const revokeShare = (shareId: string): Record<string, unknown> => {
    const share = requireShare(shareId);
    const revokedAt = new Date().toISOString();
    shares[shareId] = { ...share, revoked: true, revokedAt };
    save();
    return { revoked: true, shareId, revokedAt };
  };

  return {
    name: 'shares',
    previewShare,
    createShare,

    register(app: FastifyInstance): void {
      app.post('/api/shares/preview', async (request) => {
        const body = asRecord(request.body);
        if (typeof body.chatId !== 'string' || body.chatId.trim().length === 0) {
          throw badRequest('chatId must be a non-empty string');
        }
        if (body.generateSummary !== undefined && typeof body.generateSummary !== 'boolean') {
          throw badRequest('generateSummary must be a boolean');
        }
        return previewShare({
          chatId: body.chatId.trim(),
          ...(typeof body.generateSummary === 'boolean'
            ? { generateSummary: body.generateSummary }
            : {})
        });
      });

      app.post('/api/shares', async (request) => {
        return createShare(parseCreateInput(request.body));
      });

      app.get('/api/shares/:shareId', async (request) => {
        const shareId = requireParam(request.params, 'shareId');
        return getShareDetails(shareId);
      });

      app.get('/api/shares/:shareId/search', async (request) => {
        const shareId = requireParam(request.params, 'shareId');
        const query = optionalRecord(request.query, 'Query parameters');
        const q = typeof query.q === 'string' ? query.q : '';
        return searchShare(shareId, q);
      });

      app.post('/api/shares/:shareId/revoke', async (request) => {
        const shareId = requireParam(request.params, 'shareId');
        return revokeShare(shareId);
      });

      app.get('/api/shares', async () => {
        return {
          shares: Object.values(shares).map((share) => ({
            shareId: share.shareId,
            chatId: share.chatId,
            mode: share.mode,
            targetKind: share.targetKind,
            targetId: share.targetId,
            title: share.title,
            revoked: share.revoked,
            createdAt: share.createdAt
          }))
        };
      });
    },

    dispose(): void {
      // No long-lived resources to dispose.
    }
  };
}
