/**
 * W12-M1 read-only projection for one Chat execution.
 *
 * Adapted from SIDERA 5d9e7619 (apps/web/src/features/trace/toolTrace.ts):
 * real-identity reduction, persisted order, terminal/legacy handling and
 * bounded preview states. This is a Workbench display projection, not a new
 * wire contract and not an execution/runtime authority.
 */
import type { ChatRecord, ExecutionSnapshot, ModelSelection } from './types.js';

const MAX_PREVIEW_BYTES = 8192;
const TRUNCATED_TEXT_SUFFIX = '…[truncated]';

export type TracePreviewState =
  | 'available'
  | 'truncated'
  | 'omitted'
  | 'redacted'
  | 'missing';

export interface TracePreview {
  readonly state: TracePreviewState;
  readonly format: 'text' | 'json';
  readonly text: string | null;
  readonly reason: string | null;
}

export type TraceToolStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'unknown';

export type TraceToolIdentity = 'exact' | 'ambiguous' | 'missing';

export interface TraceToolFragment {
  readonly sequence: number;
  readonly kind: string;
  readonly label: string;
  readonly preview: TracePreview | null;
}

export interface TraceTool {
  readonly key: string;
  readonly executionId: string;
  readonly toolCallId: string | null;
  readonly assistantMessageId: string | null;
  readonly identity: TraceToolIdentity;
  readonly name: string;
  readonly server?: string | null;
  readonly status: TraceToolStatus;
  readonly ok: boolean | null;
  readonly input: TracePreview;
  readonly output: TracePreview;
  readonly error: TracePreview;
  readonly fragments: readonly TraceToolFragment[];
  readonly firstSequence: number;
  readonly lastSequence: number;
  readonly startMissing: boolean;
  readonly resultMissing: boolean;
}

export type TraceEventKind =
  | 'reply'
  | 'reasoning'
  | 'status'
  | 'approval'
  | 'terminal'
  | 'reconciled'
  | 'unknown';

export interface TraceEvent {
  readonly key: string;
  readonly kind: TraceEventKind;
  readonly order: number;
  readonly label: string;
  readonly detail: string | null;
  readonly preview: TracePreview | null;
  readonly recordCount: number;
}

export type TraceItem =
  | { readonly kind: 'event'; readonly event: TraceEvent }
  | { readonly kind: 'tool'; readonly tool: TraceTool };

export interface TraceUsage {
  readonly tokens: {
    readonly input?: number;
    readonly output?: number;
    readonly reasoning?: number;
    readonly cacheRead?: number;
    readonly cacheWrite?: number;
  } | null;
  readonly cost?: number;
  readonly source: 'reconciled' | 'usage' | 'status';
  readonly gap: boolean;
}

export interface ExecutionTrace {
  readonly executionId: string;
  readonly items: readonly TraceItem[];
  readonly events: readonly TraceEvent[];
  readonly tools: readonly TraceTool[];
  readonly usage: TraceUsage | null;
  readonly requestedModel?: ModelSelection;
  readonly reportedModel?: ModelSelection;
  readonly terminalOutcome: string | null;
  readonly hasGap: boolean;
  readonly hasUnknown: boolean;
  readonly recordCount: number;
}

function object(value: unknown): Readonly<Record<string, unknown>> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function nonEmptyText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function utf8Length(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

function boundText(
  value: string,
  maxBytes = MAX_PREVIEW_BYTES
): { readonly text: string; readonly truncated: boolean } {
  const budget = Math.max(0, maxBytes - byteLength(TRUNCATED_TEXT_SUFFIX));
  let total = 0;
  let end = 0;
  for (const character of value) {
    const length = utf8Length(character.codePointAt(0)!);
    if (total + length > maxBytes) {
      return {
        text: `${value.slice(0, end)}${TRUNCATED_TEXT_SUFFIX}`,
        truncated: true
      };
    }
    total += length;
    if (total <= budget) end += character.length;
  }
  return { text: value, truncated: false };
}

function preview(
  state: TracePreviewState,
  format: 'text' | 'json',
  value: string | null,
  reason: string | null
): TracePreview {
  return { state, format, text: value, reason };
}

function readableValue(value: unknown): { readonly text: string; readonly format: 'text' | 'json' } | null {
  if (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => {
      const entry = object(item);
      return entry?.type === 'text' && typeof entry.text === 'string';
    })
  ) {
    return {
      text: value.map((item) => String((object(item) as { text: string }).text)).join('\n'),
      format: 'text'
    };
  }
  if (typeof value === 'string') return { text: value, format: 'text' };
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return { text: String(value), format: 'json' };
  }
  try {
    return { text: JSON.stringify(value, null, 2), format: 'json' };
  } catch {
    return null;
  }
}

export function previewOf(value: unknown): TracePreview {
  if (value === undefined) return preview('missing', 'text', null, null);
  if (value === '[OMITTED]') {
    return preview('omitted', 'text', null, 'content_omitted');
  }
  if (value === '[REDACTED]') {
    return preview('redacted', 'text', '[REDACTED]', 'redacted');
  }
  if (typeof value === 'string') {
    const bounded = boundText(value);
    return value.endsWith(TRUNCATED_TEXT_SUFFIX) || bounded.truncated
      ? preview('truncated', 'text', bounded.text, 'content_truncated')
      : preview('available', 'text', value, null);
  }
  const data = object(value);
  if (
    data !== null &&
    Object.keys(data).length === 2 &&
    Object.hasOwn(data, 'truncated') &&
    Object.hasOwn(data, 'preview') &&
    data.truncated === true &&
    typeof data.preview === 'string'
  ) {
    const isJson = data.preview.trimStart().startsWith('{') || data.preview.trimStart().startsWith('[');
    return preview(
      'truncated',
      isJson ? 'json' : 'text',
      boundText(data.preview).text,
      'content_truncated'
    );
  }
  const readable = readableValue(value);
  if (readable === null) {
    return preview('omitted', 'json', null, 'invalid_json_content');
  }
  const bounded = boundText(readable.text);
  return bounded.truncated
    ? preview('truncated', readable.format, bounded.text, 'content_truncated')
    : preview('available', readable.format, readable.text, null);
}

function recordData(record: ChatRecord): Readonly<Record<string, unknown>> {
  return record.data && typeof record.data === 'object' ? record.data : {};
}

function runtimeSequence(record: ChatRecord): number | null {
  return Number.isSafeInteger(record.runtimeSequence) && (record.runtimeSequence ?? 0) > 0
    ? record.runtimeSequence!
    : null;
}

function assistantId(record: ChatRecord): string | null {
  const value = text(recordData(record).assistantMessageId);
  return value === undefined || value === '' ? null : value;
}

function toolId(record: ChatRecord): string | null {
  const value = text(recordData(record).toolCallId);
  return value === undefined || value === '' ? null : value;
}

function lastFieldFor(
  records: readonly ChatRecord[],
  key: string,
  kinds: readonly string[]
): unknown {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index]!;
    if (!kinds.includes(record.kind)) continue;
    const data = recordData(record);
    if (data[key] !== undefined) return data[key];
  }
  return undefined;
}

function toolStatus(
  records: readonly ChatRecord[],
  executionTerminal: boolean
): {
  readonly status: TraceToolStatus;
  readonly ok: boolean | null;
  readonly resultMissing: boolean;
  readonly startMissing: boolean;
} {
  const result = [...records].reverse().find((record) => record.kind === 'tool.result');
  const started = records.some((record) => record.kind === 'tool.start');
  if (result !== undefined) {
    const ok = recordData(result).ok;
    return {
      status: ok === true ? 'completed' : ok === false ? 'failed' : 'unknown',
      ok: ok === true ? true : ok === false ? false : null,
      resultMissing: false,
      startMissing: !started
    };
  }
  return {
    status: executionTerminal ? 'unknown' : 'in_progress',
    ok: null,
    resultMissing: true,
    startMissing: !started
  };
}

function fragmentSummary(record: ChatRecord): TraceToolFragment {
  const data = recordData(record);
  if (record.kind === 'tool.result') {
    const ok = data.ok;
    return {
      sequence: record.sequence,
      kind: record.kind,
      label:
        ok === true
          ? '结果（成功）'
          : ok === false
            ? '结果（失败）'
            : '结果（状态未提供）',
      preview: previewOf(data.error !== undefined ? data.error : data.content)
    };
  }
  if (record.kind === 'tool.update') {
    return {
      sequence: record.sequence,
      kind: record.kind,
      label: '更新',
      preview: data.input === undefined ? null : previewOf(data.input)
    };
  }
  if (record.kind === 'tool.start') {
    return {
      sequence: record.sequence,
      kind: record.kind,
      label: '开始',
      preview: data.input === undefined ? null : previewOf(data.input)
    };
  }
  return {
    sequence: record.sequence,
    kind: record.kind,
    label: '工具记录',
    preview: null
  };
}

function makeTool(
  executionId: string,
  fragments: readonly ChatRecord[],
  toolCallId: string | null,
  uniqueAssistant: string | null,
  identity: TraceToolIdentity,
  key: string,
  executionTerminal: boolean
): TraceTool {
  const sorted = [...fragments].sort((left, right) => left.sequence - right.sequence);
  const state = toolStatus(sorted, executionTerminal);
  const first = sorted[0]!;
  const last = sorted[sorted.length - 1]!;
  const names = sorted.map(
    (record) => text(recordData(record).name) ?? text(recordData(record).tool)
  );
  const generic = new Set(['execute', 'other', 'tool', 'fetch']);
  const initial = names.find((value): value is string => value !== undefined && value !== '');
  const upgraded =
    initial !== undefined && generic.has(initial.toLowerCase())
      ? names.find(
          (value): value is string =>
            value !== undefined && value !== '' && !generic.has(value.toLowerCase())
        )
      : undefined;
  const name = upgraded ?? initial ?? '工具';
  const server =
    sorted
      .map((record) => text(recordData(record).server))
      .find((value): value is string => value !== undefined && value.trim() !== '') ?? null;
  return {
    key,
    executionId,
    toolCallId,
    assistantMessageId: uniqueAssistant,
    identity,
    name,
    ...(server === null ? {} : { server }),
    status: state.status,
    ok: state.ok,
    input: previewOf(lastFieldFor(sorted, 'input', ['tool.start', 'tool.update'])),
    output: previewOf(lastFieldFor(sorted, 'content', ['tool.result'])),
    error: previewOf(lastFieldFor(sorted, 'error', ['tool.result'])),
    fragments: sorted.map(fragmentSummary),
    firstSequence: first.sequence,
    lastSequence: last.sequence,
    startMissing: state.startMissing,
    resultMissing: state.resultMissing
  };
}

function toolRowKey(
  executionId: string,
  identity: TraceToolIdentity,
  assistantMessageId: string | null,
  toolCallId: string | null,
  sequence: number | null
): string {
  return `tool:${JSON.stringify([
    executionId,
    identity,
    assistantMessageId,
    toolCallId,
    sequence
  ])}`;
}

function groupTools(
  executionId: string,
  records: readonly ChatRecord[],
  executionTerminal: boolean
): readonly TraceTool[] {
  const byId = new Map<string, ChatRecord[]>();
  const missing: ChatRecord[] = [];
  for (const record of records) {
    if (!record.kind.startsWith('tool.')) continue;
    const id = toolId(record);
    if (id === null) {
      missing.push(record);
      continue;
    }
    const list = byId.get(id);
    if (list === undefined) byId.set(id, [record]);
    else list.push(record);
  }

  const tools: TraceTool[] = [];
  for (const [id, fragments] of byId) {
    const assistants = [
      ...new Set(
        fragments
          .map(assistantId)
          .filter((value): value is string => value !== null)
      )
    ];
    if (assistants.length <= 1) {
      tools.push(
        makeTool(
          executionId,
          fragments,
          id,
          assistants[0] ?? null,
          'exact',
          toolRowKey(executionId, 'exact', assistants[0] ?? null, id, null),
          executionTerminal
        )
      );
      continue;
    }
    for (const assistant of assistants) {
      const scoped = fragments.filter((record) => assistantId(record) === assistant);
      tools.push(
        makeTool(
          executionId,
          scoped,
          id,
          assistant,
          'exact',
          toolRowKey(executionId, 'exact', assistant, id, null),
          executionTerminal
        )
      );
    }
    for (const fragment of fragments.filter((record) => assistantId(record) === null)) {
      tools.push(
        makeTool(
          executionId,
          [fragment],
          id,
          null,
          'ambiguous',
          toolRowKey(executionId, 'ambiguous', null, id, fragment.sequence),
          executionTerminal
        )
      );
    }
  }
  for (const fragment of missing) {
    tools.push(
      makeTool(
        executionId,
        [fragment],
        null,
        null,
        'missing',
        toolRowKey(executionId, 'missing', null, null, fragment.sequence),
        executionTerminal
      )
    );
  }
  return tools.sort((left, right) => left.firstSequence - right.firstSequence);
}

function phaseLabel(value: string): string | null {
  switch (value) {
    case 'running':
      return '执行中';
    case 'text':
      return '正文开始';
    case 'text.ended':
      return '正文结束';
    case 'reasoning':
      return '思考开始';
    case 'reasoning.ended':
      return '思考结束';
    case 'idle':
      return '空闲';
    case 'permissions':
      return '权限更新';
    case 'succeeded':
      return '执行成功';
    case 'failed':
      return '执行失败';
    case 'interrupted':
      return '执行中断';
    default:
      return null;
  }
}

function approvalLabel(value: unknown): string {
  switch (value) {
    case 'pending':
      return '权限请求等待决定';
    case 'replied':
      return '权限请求已回复';
    case 'rejected':
      return '权限请求已拒绝';
    default:
      return '权限请求状态未确认';
  }
}

function buildEvents(executionId: string, records: readonly ChatRecord[]): {
  readonly events: readonly TraceEvent[];
  readonly hasGap: boolean;
  readonly hasUnknown: boolean;
  readonly terminalOutcome: string | null;
} {
  const events: TraceEvent[] = [];
  let hasGap = false;
  let hasUnknown = false;
  let terminalOutcome: string | null = null;
  const reply = new Map<string, { order: number; text: string; count: number }>();
  const reasoning = new Map<string, { order: number; text: string; count: number }>();

  for (const record of records) {
    const data = recordData(record);
    const order = record.sequence;
    if (record.kind === 'reply.delta') {
      const key = assistantId(record) ?? '__unscoped__';
      const delta = text(data.delta) ?? '';
      const current = reply.get(key);
      if (current === undefined) {
        reply.set(key, { order, text: delta, count: 1 });
      } else {
        current.text += delta;
        current.count += 1;
      }
      continue;
    }
    if (record.kind === 'reasoning.delta') {
      const key = assistantId(record) ?? '__unscoped__';
      const delta = text(data.delta) ?? '';
      const current = reasoning.get(key);
      if (current === undefined) {
        reasoning.set(key, { order, text: delta, count: 1 });
      } else {
        current.text += delta;
        current.count += 1;
      }
      continue;
    }
    if (record.kind.startsWith('tool.')) continue;
    if (record.kind === 'usage') continue;
    if (record.kind === 'terminal') {
      const outcome =
        nonEmptyText(data.outcome) ?? nonEmptyText(data.state) ?? null;
      terminalOutcome = outcome;
      events.push({
        key: `event:${executionId}:${order}:terminal`,
        kind: 'terminal',
        order,
        label: outcome === null ? '执行终止（结果未提供）' : `执行终止：${outcome}`,
        detail: null,
        preview: null,
        recordCount: 1
      });
      continue;
    }
    if (record.kind === 'approval') {
      events.push({
        key: `event:${executionId}:${order}:approval`,
        kind: 'approval',
        order,
        label: approvalLabel(data.status),
        detail: null,
        preview: null,
        recordCount: 1
      });
      continue;
    }
    if (record.kind === 'unknown' || record.kind.trim() === '') {
      hasUnknown = true;
      events.push({
        key: `event:${executionId}:${order}:unknown`,
        kind: 'unknown',
        order,
        label: '未识别执行记录',
        detail: null,
        preview: null,
        recordCount: 1
      });
      continue;
    }
    if (record.kind === 'status') {
      if (data.reconciled === true || data.gap === 'stream_gap') {
        hasGap = true;
        const finalText = text(data.finalText);
        events.push({
          key: `event:${executionId}:${order}:reconciled`,
          kind: 'reconciled',
          order,
          label: '对账补全（记录可能有缺口）',
          detail: null,
          preview: finalText === undefined ? null : previewOf(finalText),
          recordCount: 1
        });
        continue;
      }
      const phase = text(data.phase);
      const label = phase === undefined ? null : phaseLabel(phase);
      if (label !== null) {
        events.push({
          key: `event:${executionId}:${order}:status`,
          kind: 'status',
          order,
          label,
          detail: null,
          preview: null,
          recordCount: 1
        });
      }
      continue;
    }
    events.push({
      key: `event:${executionId}:${order}:other`,
      kind: 'unknown',
      order,
      label: '其他执行记录',
      detail: null,
      preview: null,
      recordCount: 1
    });
  }

  for (const [key, value] of reply) {
    events.push({
      key: `event:${executionId}:reply:${key}`,
      kind: 'reply',
      order: value.order,
      label: '助手正文',
      detail: null,
      preview: previewOf(value.text),
      recordCount: value.count
    });
  }
  for (const [key, value] of reasoning) {
    events.push({
      key: `event:${executionId}:reasoning:${key}`,
      kind: 'reasoning',
      order: value.order,
      label: '公开思考',
      detail: null,
      preview: previewOf(value.text),
      recordCount: value.count
    });
  }

  return {
    events: events.sort((left, right) => left.order - right.order),
    hasGap,
    hasUnknown,
    terminalOutcome
  };
}

function buildUsage(records: readonly ChatRecord[]): TraceUsage | null {
  const record = [...records]
    .reverse()
    .find(
      (candidate) =>
        candidate.kind === 'usage' ||
        (candidate.kind === 'status' && recordData(candidate).usage !== undefined)
    );
  if (record === undefined) return null;
  const data = recordData(record);
  const usage = object(data.usage);
  if (usage === undefined || usage === null) return null;
  const rawTokens = object(usage.tokens);
  const tokens: {
    input?: number;
    output?: number;
    reasoning?: number;
    cacheRead?: number;
    cacheWrite?: number;
  } = {};
  const cache = rawTokens === null ? null : object(rawTokens.cache);
  for (const key of ['input', 'output', 'reasoning'] as const) {
    const value = finiteNumber(rawTokens?.[key]);
    if (value !== undefined) tokens[key] = value;
  }
  for (const [key, source] of [
    ['cacheRead', 'read'],
    ['cacheWrite', 'write']
  ] as const) {
    const value =
      finiteNumber(rawTokens?.[key]) ?? finiteNumber(cache?.[source]);
    if (value !== undefined) tokens[key] = value;
  }
  const cost = finiteNumber(usage.cost);
  if (Object.keys(tokens).length === 0 && cost === undefined) return null;
  return {
    tokens: Object.keys(tokens).length === 0 ? null : tokens,
    ...(cost === undefined ? {} : { cost }),
    source:
      record.kind === 'usage'
        ? 'usage'
        : data.reconciled === true
          ? 'reconciled'
          : 'status',
    gap: data.gap === 'stream_gap' || data.reconciled === true
  };
}

export function buildExecutionTrace(
  records: readonly ChatRecord[],
  executionId: string,
  snapshot?: ExecutionSnapshot,
  chatId?: string
): ExecutionTrace {
  const seen = new Set<string>();
  const ordered: ChatRecord[] = [];
  for (const record of records) {
    if (record.executionId !== executionId) continue;
    if (chatId !== undefined && record.chatId !== chatId) continue;
    const identity =
      runtimeSequence(record) === null
        ? `record:${record.sequence}`
        : `runtime:${record.runtimeSequence}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    ordered.push(record);
  }
  ordered.sort((left, right) => left.sequence - right.sequence);
  const built = buildEvents(executionId, ordered);
  const snapshotTerminal =
    snapshot !== undefined &&
    ['succeeded', 'failed', 'interrupted'].includes(snapshot.state);
  const tools = groupTools(
    executionId,
    ordered,
    built.terminalOutcome !== null || snapshotTerminal
  );
  const items: TraceItem[] = [
    ...built.events.map((event) => ({ kind: 'event' as const, event })),
    ...tools.map((tool) => ({ kind: 'tool' as const, tool }))
  ].sort((left, right) => {
    const leftOrder =
      left.kind === 'event' ? left.event.order : left.tool.firstSequence;
    const rightOrder =
      right.kind === 'event' ? right.event.order : right.tool.firstSequence;
    if (leftOrder !== rightOrder) return leftOrder - rightOrder;
    return (left.kind === 'event' ? left.event.key : left.tool.key).localeCompare(
      right.kind === 'event' ? right.event.key : right.tool.key
    );
  });
  return {
    executionId,
    items,
    events: built.events,
    tools,
    usage: buildUsage(ordered),
    ...(snapshot === undefined ? {} : { requestedModel: snapshot.requestedModel }),
    ...(snapshot?.reportedModel === undefined
      ? {}
      : { reportedModel: snapshot.reportedModel }),
    terminalOutcome: built.terminalOutcome,
    hasGap: built.hasGap,
    hasUnknown: built.hasUnknown,
    recordCount: ordered.length
  };
}

/** Apply the already loaded execution snapshot without adding a read. */
export function applyExecutionSnapshot(
  trace: ExecutionTrace,
  snapshot: ExecutionSnapshot | undefined
): ExecutionTrace {
  if (
    snapshot === undefined ||
    !['succeeded', 'failed', 'interrupted'].includes(snapshot.state)
  ) {
    return trace;
  }
  const byOriginal = new Map<TraceTool, TraceTool>();
  const tools = trace.tools.map((tool) => {
    const next =
      tool.resultMissing && (tool.status === 'in_progress' || tool.status === 'pending')
        ? { ...tool, status: 'unknown' as const }
        : tool;
    byOriginal.set(tool, next);
    return next;
  });
  if (tools.every((tool, index) => tool === trace.tools[index])) return trace;
  return {
    ...trace,
    tools,
    items: trace.items.map((item) =>
      item.kind === 'tool'
        ? { kind: 'tool' as const, tool: byOriginal.get(item.tool) ?? item.tool }
        : item
    )
  };
}
