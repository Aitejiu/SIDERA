import type { ChatInput, ChatRecord } from './types.js';

export interface ToolActivity {
  readonly id: string;
  readonly name: string;
  readonly status: string;
}

export interface ApprovalPrompt {
  readonly requestId: string;
  readonly status: string;
}

export interface AssistantTurn {
  readonly executionId: string;
  readonly text: string;
  readonly fromStreamGap: boolean;
  readonly reasoning: string;
  readonly tools: readonly ToolActivity[];
  readonly approval: ApprovalPrompt | null;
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

function buildAssistant(input: ChatInput, records: readonly ChatRecord[]): AssistantTurn | null {
  if (!input.executionId) return null;
  const executionRecords = records
    .filter((record) => record.executionId === input.executionId)
    .sort(byRuntimeOrder);
  if (executionRecords.length === 0) return null;

  const reply = executionRecords
    .filter((record) => record.kind === 'reply.delta')
    .map((record) => text(recordData(record).delta))
    .join('');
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
  const fromStreamGap = finalText !== '' && reply === '';

  const tools = new Map<string, ToolActivity>();
  for (const record of executionRecords) {
    if (!record.kind.startsWith('tool.')) continue;
    const data = recordData(record);
    const name = text(data.name) || text(data.tool) || '工具';
    const id = text(data.callId) || text(data.id) || `${record.kind}:${record.sequence}`;
    const status = text(data.status) || (record.kind === 'tool.result' ? 'result' : 'running');
    tools.set(id, { id, name, status });
  }

  const approvalRecord = [...executionRecords]
    .reverse()
    .find((record) => record.kind === 'approval' && typeof recordData(record).requestId === 'string');
  const approvalData = approvalRecord ? recordData(approvalRecord) : null;
  const approval =
    approvalData && text(approvalData.status) !== 'replied' && text(approvalData.status) !== 'rejected'
      ? { requestId: text(approvalData.requestId), status: text(approvalData.status) || 'pending' }
      : null;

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
    text: fromStreamGap ? finalText : reply || finalText,
    fromStreamGap,
    reasoning,
    tools: [...tools.values()],
    approval,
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

  const paused = [...records]
    .reverse()
    .find((record) => record.kind === 'queue.paused');
  const pausedReason = paused ? text(recordData(paused).reasonCode) || 'paused' : null;
  const hasUnknown = inputs.some((input) => input.status === 'unknown');

  return { turns, pausedReason, hasUnknown };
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
