import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { readJsonFile, writeJsonAtomic0600 } from '../../shared/atomic-json.js';
import type { ChatMetadataStore } from '../../shared/session-meta-ports.js';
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
  SharePreviewInput,
  TaskSharePort
} from '../../shared/share-ports.js';

export interface SharesModuleOptions {
  readonly dataDir: string;
  readonly chatMetadataStore: ChatMetadataStore;
  readonly chatPort: ChatCoordinationPort;
  readonly demandBriefPort?: DemandBriefSharePort;
  readonly taskSharePort?: TaskSharePort;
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
  readonly sourceTitle: string;
  readonly mode: 'selected_turns' | 'summary_and_index';
  readonly targetKind: 'chat' | 'demand_brief' | 'task' | 'blackboard';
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
  readonly searchable: boolean;
  readonly snapshotTurnCount: number;
  readonly note?: string;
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
  readonly sourceTitle: string;
  readonly chatId: string;
  readonly createdAt: string;
  readonly turns: readonly SanitizedShareTurn[];
  readonly summaryMarkdown: string | null;
  readonly searchable: boolean;
}): string {
  const attributes = [
    `id="${escapeEnvelopeAttribute(input.shareId)}"`,
    `mode="${escapeEnvelopeAttribute(input.mode)}"`,
    `title="${escapeEnvelopeAttribute(input.title)}"`,
    `source_title="${escapeEnvelopeAttribute(input.sourceTitle)}"`,
    `source-chat="${escapeEnvelopeAttribute(input.chatId)}"`,
    `turns="${String(input.turns.length)}"`,
    `searchable="${input.searchable ? 'true' : 'false'}"`,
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
  let turnNumbers =
    parseTurnNumberList(record.turnNumbers ?? record.turns, 'turnNumbers') ??
    parseTurnNumberList(record.selectedTurns ?? record.selected_turns, 'selectedTurns');
  if (turnNumbers === undefined) {
    const indices = parseTurnNumberList(
      record.selectedTurnIndices ?? record.selected_turn_indices,
      'selectedTurnIndices'
    );
    if (indices !== undefined) {
      turnNumbers = indices.map((entry) => (entry === 0 ? 1 : entry));
    }
  }
  const targetKindRaw = record.targetKind ?? record.target_kind ?? 'chat';
  if (
    targetKindRaw !== 'chat' &&
    targetKindRaw !== 'demand_brief' &&
    targetKindRaw !== 'task' &&
    targetKindRaw !== 'blackboard'
  ) {
    throw badRequest('targetKind must be chat, demand_brief, task, or blackboard');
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
  const project = readOptionalString('project', 'projectKey') ?? readTargetString('project');
  const taskId = readOptionalString('taskId', 'task_id') ?? readTargetString('taskId');
  const title = readOptionalString('title');
  const note = readOptionalString('note');
  const summaryMarkdown =
    typeof record.summaryMarkdown === 'string' ? record.summaryMarkdown : undefined;
  const createTargetChatRaw =
    typeof record.createTargetChat === 'object' &&
    record.createTargetChat !== null &&
    !Array.isArray(record.createTargetChat)
      ? (record.createTargetChat as Record<string, unknown>)
      : null;
  const createTaskRaw =
    typeof record.createTask === 'object' &&
    record.createTask !== null &&
    !Array.isArray(record.createTask)
      ? (record.createTask as Record<string, unknown>)
      : null;
  return {
    chatId: chatIdRaw.trim(),
    mode: modeRaw,
    ...(turnNumbers !== undefined ? { turnNumbers } : {}),
    targetKind: targetKindRaw,
    ...(targetChatId !== undefined ? { targetChatId } : {}),
    ...(targetId !== undefined ? { targetId } : {}),
    ...(demandId !== undefined ? { demandId } : {}),
    ...(spaceId !== undefined ? { spaceId } : {}),
    ...(project !== undefined ? { project } : {}),
    ...(taskId !== undefined ? { taskId } : {}),
    deliveryMode: deliveryModeRaw,
    ...(title !== undefined ? { title } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(summaryMarkdown !== undefined ? { summaryMarkdown } : {}),
    ...(typeof record.generateSummary === 'boolean'
      ? { generateSummary: record.generateSummary }
      : {}),
    ...(typeof record.searchable === 'boolean' ? { searchable: record.searchable } : {}),
    ...(createTargetChatRaw
      ? {
          createTargetChat: {
            ...(typeof createTargetChatRaw.roleId === 'string'
              ? { roleId: createTargetChatRaw.roleId.trim() }
              : {}),
            ...(createTargetChatRaw.directory === null
              ? { directory: null }
              : typeof createTargetChatRaw.directory === 'string'
                ? { directory: createTargetChatRaw.directory.trim() }
                : {})
          }
        }
      : {}),
    ...(createTaskRaw
      ? {
          createTask: {
            ...(typeof createTaskRaw.title === 'string' ? { title: createTaskRaw.title.trim() } : {}),
            ...(typeof createTaskRaw.category === 'string'
              ? { category: createTaskRaw.category.trim() }
              : {}),
            ...(typeof createTaskRaw.goalSummary === 'string'
              ? { goalSummary: createTaskRaw.goalSummary }
              : {})
          }
        }
      : {}),
    ...(typeof record.operationId === 'string' ? { operationId: record.operationId } : {})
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
        shares[shareId] = {
          ...record,
          sourceTitle: record.sourceTitle ?? record.title ?? '对话',
          searchable: record.searchable === true,
          snapshotTurnCount:
            typeof record.snapshotTurnCount === 'number'
              ? record.snapshotTurnCount
              : Array.isArray(record.turns)
                ? record.turns.length
                : 0
        };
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
    const turns = sanitizeTurns(transcript.turns).map((turn) => ({
      ...turn,
      turnIndex: turn.turnNumber
    }));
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
    const sourceTitle = transcript.title || '对话';
    const title = input.title ?? `${sourceTitle} · 分享`;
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
      input.summaryMarkdown !== undefined
        ? input.summaryMarkdown
        : mode === 'summary_and_index' || input.generateSummary === true
          ? buildSummaryMarkdown(title, turnsForShare)
          : null;
    const shareId = `shr_${randomUUID()}`;
    const createdAt = new Date().toISOString();
    const searchable = input.searchable === true;
    const envelope = buildEnvelope({
      shareId,
      mode,
      title,
      sourceTitle,
      chatId: input.chatId,
      createdAt,
      turns: turnsForShare,
      summaryMarkdown,
      searchable
    });
    const targetKind = input.targetKind ?? 'chat';
    const deliveryMode = input.deliveryMode ?? 'stage_draft';
    let targetChatId: string | null =
      targetKind === 'chat'
        ? (input.targetChatId ?? input.targetId ?? null)
        : null;
    const demandId =
      targetKind === 'demand_brief'
        ? (input.demandId ?? input.targetId ?? null)
        : null;
    let taskId = input.taskId ?? null;
    const project = input.project ?? null;
    if (targetKind === 'chat' && input.createTargetChat) {
      if (typeof options.chatPort.createChat !== 'function') {
        throw badRequest('Target chat creation is unavailable', 'target_chat_unavailable');
      }
      const directory = input.createTargetChat.directory;
      const created = await options.chatPort.createChat({
        ...(input.createTargetChat.roleId
          ? { profileId: input.createTargetChat.roleId }
          : {}),
        ...(typeof directory === 'string' && directory.trim().length > 0
          ? { cwd: directory.trim(), unbound: false }
          : { unbound: true }),
        title
      });
      targetChatId = created.chatId;
    }
    if (targetKind === 'chat' && (!targetChatId || targetChatId.length === 0)) {
      throw badRequest('targetChatId is required for targetKind chat');
    }
    if (targetKind === 'demand_brief' && (!demandId || demandId.length === 0)) {
      throw badRequest('demandId is required for targetKind demand_brief');
    }
    if (targetKind === 'task' && !taskId) {
      if (!input.createTask || !project) {
        throw badRequest('taskId or createTask with project is required for targetKind task');
      }
      if (!options.taskSharePort) {
        throw badRequest('Task share delivery is not configured', 'task_share_unavailable');
      }
      const createdTask = await options.taskSharePort.createTaskFromShare({
        project,
        title: input.createTask.title || title,
        ...(input.createTask.category ? { category: input.createTask.category } : {}),
        ...(input.createTask.goalSummary !== undefined
          ? { goalSummary: input.createTask.goalSummary }
          : {}),
        sourceChatId: input.chatId,
        shareId,
        envelope
      });
      taskId =
        typeof createdTask.taskId === 'string'
          ? createdTask.taskId
          : typeof (createdTask.task as Record<string, unknown> | undefined)?.taskId === 'string'
            ? String((createdTask.task as Record<string, unknown>).taskId)
            : null;
      if (!taskId) {
        throw badRequest('Task creation did not return a taskId', 'task_share_unavailable');
      }
    }
    if (targetKind === 'blackboard' && !project) {
      throw badRequest('project is required for targetKind blackboard');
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
    let deliveredChatId: string | null = null;
    let taskResult: Record<string, unknown> | undefined;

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
      await options.chatMetadataStore.flush?.();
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
        deliveredChatId = targetChatId;
        target = { chatId: targetChatId, result: sendResult };
      } else {
        delivered = false;
        staged = true;
        target = { chatId: targetChatId, staged: true };
      }
    } else if (targetKind === 'demand_brief') {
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
    } else if (targetKind === 'task') {
      delivered = true;
      staged = false;
      target = {
        taskId,
        ...(project ? { project } : {}),
        ...(input.createTask ? { created: true } : {})
      };
      taskResult = {
        taskId,
        ...(project ? { project } : {}),
        ...(input.createTask
          ? {
              title: input.createTask.title ?? title,
              ...(input.createTask.category ? { category: input.createTask.category } : {}),
              ...(input.createTask.goalSummary !== undefined
                ? { goalSummary: input.createTask.goalSummary }
                : {})
            }
          : {})
      };
    } else {
      delivered = true;
      staged = false;
      target = { project, blackboard: true };
    }

    const shareRecord: StoredShare = {
      shareId,
      id: shareId,
      chatId: input.chatId,
      sourceChatId: input.chatId,
      sourceTitle,
      mode,
      targetKind,
      targetId:
        targetKind === 'chat'
          ? targetChatId!
          : targetKind === 'demand_brief'
            ? demandId!
            : targetKind === 'task'
              ? taskId!
              : project!,
      targetChatId,
      demandId,
      spaceId: input.spaceId ?? null,
      deliveryMode,
      title,
      envelope,
      turnNumbers,
      summaryMarkdown,
      turns: turnsForShare,
      searchable,
      snapshotTurnCount: turnsForShare.length,
      ...(input.note !== undefined ? { note: input.note } : {}),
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
      ...(target !== null ? { target } : {}),
      ...(targetChatId !== null ? { targetChatId } : {}),
      ...(deliveredChatId !== null ? { deliveredChatId } : {}),
      ...(staged ? { stagedEnvelopeMarkdown: envelope } : {}),
      ...(taskResult ? { task: taskResult } : {})
    };
  };

  const getShareDetails = (shareId: string): Record<string, unknown> => {
    const share = requireShare(shareId);
    return {
      share,
      shareId: share.shareId,
      id: share.shareId,
      chatId: share.chatId,
      sourceChatId: share.sourceChatId,
      sourceTitle: share.sourceTitle,
      mode: share.mode,
      targetKind: share.targetKind,
      targetId: share.targetId,
      deliveryMode: share.deliveryMode,
      title: share.title,
      envelope: share.envelope,
      turnNumbers: share.turnNumbers,
      turns: share.turns,
      selectedTurns: share.turns.map((turn) => ({
        ...turn,
        turnIndex: turn.turnNumber
      })),
      summaryMarkdown: share.summaryMarkdown,
      searchable: share.searchable,
      snapshotTurnCount: share.snapshotTurnCount,
      revoked: share.revoked,
      revokedAt: share.revokedAt,
      createdAt: share.createdAt
    };
  };

  const getTaskShareDetails = (shareId: string): Record<string, unknown> => {
    const share = shares[shareId];
    if (!share) throw notFound(`Share not found: ${shareId}`, 'share_not_found');
    return {
      shareId: share.shareId,
      id: share.shareId,
      sourceChatId: share.sourceChatId,
      sourceTitle: share.sourceTitle,
      title: share.title,
      mode: share.mode,
      targetKind: share.targetKind,
      targetId: share.targetId,
      targetChatId: share.targetChatId,
      demandId: share.demandId,
      deliveryMode: share.deliveryMode,
      searchable: share.searchable,
      snapshotTurnCount: share.snapshotTurnCount,
      revoked: share.revoked,
      revokedAt: share.revokedAt,
      createdAt: share.createdAt,
      summaryMarkdown: share.summaryMarkdown,
      envelope: share.envelope,
      selectedTurns: share.turns.map((turn) => ({
        ...turn,
        turnIndex: turn.turnNumber
      })),
      turns: share.turns
    };
  };

  const getShareTurns = (
    shareId: string,
    turnNumber: number,
    windowSize: number
  ): Record<string, unknown> => {
    const share = requireShare(shareId);
    const turns = share.turns.map((turn) => ({
      ...turn,
      turnIndex: turn.turnNumber
    }));
    const index = turns.findIndex((turn) => turn.turnNumber === turnNumber);
    if (index === -1) return { shareId, turns: [] };
    const start = Math.max(0, index - windowSize);
    const end = Math.min(turns.length - 1, index + windowSize);
    return { shareId, turns: turns.slice(start, end + 1) };
  };

  const searchShare = (
    shareId: string,
    rawQuery: string
  ): Record<string, unknown> => {
    const share = requireShare(shareId);
    const query = rawQuery.trim();
    if (query.length === 0) {
      return { shareId, query, hits: [], total: 0, totalHits: 0 };
    }
    const needle = query.toLowerCase();
    const hits: Array<Record<string, unknown>> = [];
    for (const turn of share.turns) {
      const userIndex = turn.userText.toLowerCase().indexOf(needle);
      if (userIndex >= 0) {
        hits.push({
          turnNumber: turn.turnNumber,
          turnIndex: turn.turnNumber,
          field: 'user',
          snippet: makeSnippet(turn.userText, userIndex, query.length),
          userText: turn.userText,
          assistantText: turn.assistantText
        });
      }
      const assistantIndex = turn.assistantText.toLowerCase().indexOf(needle);
      if (assistantIndex >= 0) {
        hits.push({
          turnNumber: turn.turnNumber,
          turnIndex: turn.turnNumber,
          field: 'assistant',
          snippet: makeSnippet(turn.assistantText, assistantIndex, query.length),
          userText: turn.userText,
          assistantText: turn.assistantText
        });
      }
    }
    if (share.summaryMarkdown) {
      const summaryIndex = share.summaryMarkdown.toLowerCase().indexOf(needle);
      if (summaryIndex >= 0) {
        hits.push({
          turnNumber: null,
          turnIndex: null,
          field: 'summary',
          snippet: makeSnippet(share.summaryMarkdown, summaryIndex, query.length)
        });
      }
    }
    return { shareId, query, hits, total: hits.length, totalHits: hits.length };
  };

  const revokeShare = (shareId: string): Record<string, unknown> => {
    const share = requireShare(shareId);
    const revokedAt = new Date().toISOString();
    shares[shareId] = { ...share, revoked: true, revokedAt };
    save();
    return { revoked: true, shareId, revokedAt };
  };

  const revokeTaskShare = (shareId: string): Record<string, unknown> => {
    const share = shares[shareId];
    if (!share) throw notFound(`Share not found: ${shareId}`, 'share_not_found');
    const revokedAt = share.revokedAt ?? new Date().toISOString();
    if (!share.revoked) {
      shares[shareId] = { ...share, revoked: true, revokedAt };
      save();
    }
    return { revoked: true, shareId, revokedAt };
  };

  return {
    name: 'shares',
    previewShare,
    createShare,

    register(app: FastifyInstance): void {
      // ---- L4 UI U2 task-space share bridge ----
      app.post('/api/task-space/shares/preview', async (request) => {
        const body = asRecord(request.body);
        if (typeof body.chatId !== 'string' || body.chatId.trim().length === 0) {
          throw badRequest('chatId must be a non-empty string');
        }
        if (body.generateSummary !== undefined && typeof body.generateSummary !== 'boolean') {
          throw badRequest('generateSummary must be a boolean');
        }
        const result = await previewShare({
          chatId: body.chatId.trim(),
          ...(typeof body.generateSummary === 'boolean'
            ? { generateSummary: body.generateSummary }
            : {})
        });
        return { ok: true, data: result };
      });

      app.post('/api/task-space/shares', async (request) => {
        const result = await createShare(parseCreateInput(request.body));
        return { ok: true, data: result };
      });

      app.get('/api/task-space/shares/:shareId', async (request) => {
        const shareId = requireParam(request.params, 'shareId');
        return { ok: true, data: getTaskShareDetails(shareId) };
      });

      app.get('/api/task-space/shares/:shareId/search', async (request) => {
        const shareId = requireParam(request.params, 'shareId');
        const query = optionalRecord(request.query, 'Query parameters');
        const q = typeof query.q === 'string' ? query.q : '';
        const result = searchShare(shareId, q);
        return {
          ok: true,
          data: {
            ...result,
            totalHits: typeof result.totalHits === 'number' ? result.totalHits : result.total
          }
        };
      });

      app.get('/api/task-space/shares/:shareId/turns', async (request) => {
        const shareId = requireParam(request.params, 'shareId');
        const query = optionalRecord(request.query, 'Query parameters');
        const turnRaw = Number(query.turn);
        if (!Number.isInteger(turnRaw) || turnRaw < 1) {
          throw badRequest('turn must be a positive integer');
        }
        const windowRaw = query.window === undefined ? 1 : Number(query.window);
        if (!Number.isInteger(windowRaw) || windowRaw < 0 || windowRaw > 10) {
          throw badRequest('window must be an integer between 0 and 10');
        }
        return { ok: true, data: getShareTurns(shareId, turnRaw, windowRaw) };
      });

      app.post('/api/task-space/shares/:shareId/revoke', async (request) => {
        const shareId = requireParam(request.params, 'shareId');
        return { ok: true, data: revokeTaskShare(shareId) };
      });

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
