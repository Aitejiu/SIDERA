import type { ChatInput, ChatRecord } from './types.js';

export interface ToolActivity {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly ok: boolean | null;
}

export type ApprovalRecordStatus = 'pending' | 'replied' | 'rejected' | 'unknown';

export interface ApprovalPrompt {
  readonly requestId: string;
  readonly status: ApprovalRecordStatus;
  readonly action: string | null;
  readonly resources: readonly string[];
  readonly message: string | null;
}

export interface AssistantTurn {
  readonly executionId: string;
  readonly text: string;
  readonly fromStreamGap: boolean;
  readonly reasoning: string;
  readonly tools: readonly ToolActivity[];
  readonly approval: ApprovalPrompt | null;
  readonly approvalRecord: ApprovalPrompt | null;
  readonly terminalOutcome: string | null;
  readonly usage: Readonly<Record<string, unknown>> | null;
  readonly isRunning: boolean;
}

export interface ChatTurn {
  readonly input: ChatInput;
  readonly assistant: AssistantTurn | null;
}

export interface ChatTimeline {
  readonly turns: readonly ChatTurn[];
  readonly pausedReason: string | null;
  readonly hasUnknown: boolean;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function recordData(record: ChatRecord): Readonly<Record<string, unknown>> {
  return record.data && typeof record.data === 'object' ? record.data : {};
}

function byRuntimeOrder(left: ChatRecord, right: ChatRecord): number {
  const leftSequence = left.runtimeSequence ?? left.sequence;
  const rightSequence = right.runtimeSequence ?? right.sequence;
  return leftSequence - rightSequence;
}

function approvalPrompt(record: ChatRecord): ApprovalPrompt | null {
  const data = recordData(record);
  const requestId = text(data.requestId);
  if (requestId.trim() === '') return null;
  const rawStatus = text(data.status);
  const status: ApprovalRecordStatus =
    rawStatus === 'pending' || rawStatus === 'replied' || rawStatus === 'rejected'
      ? rawStatus
      : 'unknown';
  const action =
    data.action === undefined
      ? null
      : typeof data.action === 'string'
        ? text(data.action)
        : undefined;
  const resources =
    data.resources === undefined
      ? []
      : Array.isArray(data.resources) &&
          data.resources.every((item) => typeof item === 'string')
        ? data.resources
        : undefined;
  const message =
    data.message === undefined
      ? null
      : typeof data.message === 'string'
        ? text(data.message)
        : undefined;
  if (action === undefined || resources === undefined || message === undefined) return null;
  return { requestId, status, action, resources, message };
}

export function approvalRecordFor(
  records: readonly ChatRecord[],
  executionId: string,
  requestId: string
): ApprovalPrompt | null {
  const record = records
    .filter(
      (candidate) =>
        candidate.executionId === executionId &&
        candidate.kind === 'approval' &&
        text(recordData(candidate).requestId) === requestId
    )
    .sort(byRuntimeOrder)
    .at(-1);
  return record === undefined ? null : approvalPrompt(record);
}

export function approvalStatusFor(
  records: readonly ChatRecord[],
  executionId: string,
  requestId: string
): ApprovalRecordStatus | null {
  const record = records
    .filter(
      (candidate) =>
        candidate.executionId === executionId &&
        candidate.kind === 'approval' &&
        text(recordData(candidate).requestId) === requestId
    )
    .sort(byRuntimeOrder)
    .at(-1);
  if (record === undefined) return null;
  const raw = text(recordData(record).status);
  return raw === 'pending' || raw === 'replied' || raw === 'rejected' ? raw : 'unknown';
}

function buildAssistant(input: ChatInput, records: readonly ChatRecord[]): AssistantTurn | null {
  if (!input.executionId) return null;
  const executionRecords = records
    .filter((record) => record.executionId === input.executionId)
    .sort(byRuntimeOrder);
  if (executionRecords.length === 0) return null;

  const replySegments: string[] = [];
  const replyById = new Map<string, string>();
  for (const record of executionRecords) {
    if (record.kind !== 'reply.delta') continue;
    const messageId = text(recordData(record).assistantMessageId) || '__reply__';
    if (!replyById.has(messageId)) replySegments.push(messageId);
    replyById.set(messageId, (replyById.get(messageId) ?? '') + text(recordData(record).delta));
  }
  const reasoning = executionRecords
    .filter((record) => record.kind === 'reasoning.delta')
    .map((record) => text(recordData(record).delta))
    .join('');

  const finalStatus = [...executionRecords]
    .reverse()
    .find(
      (record) =>
        record.kind === 'status' &&
        (typeof recordData(record).finalText === 'string' ||
          recordData(record).gap === 'stream_gap')
    );
  const finalText = finalStatus ? text(recordData(finalStatus).finalText) : '';
  const fromStreamGap =
    finalStatus !== undefined &&
    recordData(finalStatus).gap === 'stream_gap' &&
    finalText !== '';
  if (fromStreamGap) {
    const finalMessageId = finalStatus ? text(recordData(finalStatus).assistantMessageId) : '';
    if (finalMessageId !== '') {
      if (!replyById.has(finalMessageId)) {
        if (replySegments.length === 1 && replySegments[0] === '__reply__') {
          replyById.set('__reply__', finalText);
        } else {
          replySegments.push(finalMessageId);
          replyById.set(finalMessageId, finalText);
        }
      } else {
        replyById.set(finalMessageId, finalText);
      }
    } else if (replySegments.length > 1) {
      replyById.set(replySegments[replySegments.length - 1]!, finalText);
    } else {
      const key = replySegments[0] ?? '__reply_gap__';
      if (replySegments.length === 0) replySegments.push(key);
      replyById.set(key, finalText);
    }
  }
  const reply = replySegments.map((key) => replyById.get(key) ?? '').join('');

  const tools = new Map<string, ToolActivity>();
  for (const record of executionRecords) {
    if (!record.kind.startsWith('tool.')) continue;
    const data = recordData(record);
    const id =
      text(data.toolCallId) ||
      text(data.callId) ||
      text(data.id) ||
      `${record.kind}:${record.sequence}`;
    const existing = tools.get(id);
    const name = text(data.name) || text(data.tool) || existing?.name || '工具';
    if (record.kind === 'tool.result') {
      const ok = data.ok === true ? true : data.ok === false ? false : null;
      tools.set(id, {
        id,
        name,
        status: ok === true ? 'ok' : ok === false ? 'failed' : 'result',
        ok
      });
    } else {
      tools.set(id, {
        id,
        name,
        status: existing?.status === 'ok' || existing?.status === 'failed'
          ? existing.status
          : 'running',
        ok: existing?.ok ?? null
      });
    }
  }

  const latestApproval = [...executionRecords]
    .reverse()
    .find((record) => record.kind === 'approval');
  const approvalRecord = latestApproval ? approvalPrompt(latestApproval) : null;
  const approval = approvalRecord?.status === 'pending' ? approvalRecord : null;

  const terminal = [...executionRecords]
    .reverse()
    .find((record) => record.kind === 'terminal');
  const terminalOutcome = terminal ? text(recordData(terminal).outcome) || null : null;

  const usageRecord = [...executionRecords]
    .reverse()
    .find(
      (record) =>
        record.kind === 'usage' ||
        (record.kind === 'status' && recordData(record).usage !== undefined)
    );
  const usageValue = usageRecord ? recordData(usageRecord).usage : undefined;
  const usage =
    usageValue && typeof usageValue === 'object'
      ? (usageValue as Readonly<Record<string, unknown>>)
      : null;

  const isRunning =
    terminalOutcome === null &&
    ['accepted', 'preparing', 'waiting', 'running'].includes(input.status);

  return {
    executionId: input.executionId,
    text: reply || finalText,
    fromStreamGap,
    reasoning,
    tools: [...tools.values()],
    approval,
    approvalRecord,
    terminalOutcome,
    usage,
    isRunning
  };
}

export function buildChatTimeline(
  inputs: readonly ChatInput[],
  records: readonly ChatRecord[]
): ChatTimeline {
  const turns = [...inputs]
    .filter((input) => input.status !== 'withdrawn')
    .sort((left, right) => left.queueOrder - right.queueOrder)
    .map((input) => ({ input, assistant: buildAssistant(input, records) }));

  const pauseState = [...records]
    .reverse()
    .find((record) => record.kind === 'queue.paused' || record.kind === 'queue.resumed');
  const pausedReason =
    pauseState?.kind === 'queue.paused'
      ? text(recordData(pauseState).reasonCode) || 'paused'
      : null;
  const hasUnknown = inputs.some((input) => input.status === 'unknown');

  return { turns, pausedReason, hasUnknown };
}

export function mergeInputs(
  existing: readonly ChatInput[],
  incoming: readonly ChatInput[]
): readonly ChatInput[] {
  const byId = new Map<string, ChatInput>();
  for (const row of [...existing, ...incoming]) {
    const current = byId.get(row.inputId);
    if (current === undefined || row.revision >= current.revision) byId.set(row.inputId, row);
  }
  return [...byId.values()].sort((left, right) => left.queueOrder - right.queueOrder);
}

export function mergeRecords(
  existing: readonly ChatRecord[],
  incoming: readonly ChatRecord[]
): readonly ChatRecord[] {
  const bySequence = new Map<number, ChatRecord>();
  for (const record of [...existing, ...incoming]) {
    if (!Number.isInteger(record.sequence) || record.sequence < 1) continue;
    bySequence.set(record.sequence, record);
  }
  return [...bySequence.values()].sort((left, right) => left.sequence - right.sequence);
}

export interface SseFrame {
  readonly id: number | null;
  readonly data: ChatRecord | null;
}

export function parseSseFrames(text: string): { readonly frames: readonly SseFrame[]; readonly rest: string } {
  const normalized = text.replace(/\r\n/g, '\n');
  const blocks = normalized.split('\n\n');
  const rest = blocks.pop() ?? '';
  const frames: SseFrame[] = [];
  for (const block of blocks) {
    if (block.trim() === '') continue;
    let id: number | null = null;
    let data: ChatRecord | null = null;
    for (const line of block.split('\n')) {
      if (line.startsWith('id: ')) {
        const candidate = Number(line.slice(4));
        if (Number.isInteger(candidate)) id = candidate;
      } else if (line.startsWith('data: ')) {
        try {
          const parsed = JSON.parse(line.slice(6)) as ChatRecord;
          if (parsed && typeof parsed === 'object' && Number.isInteger(parsed.sequence)) {
            data = parsed;
          }
        } catch {
          data = null;
        }
      }
    }
    if (id !== null || data !== null) frames.push({ id, data });
  }
  return { frames, rest };
}
