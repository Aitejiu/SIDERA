import type {
  ChatTodoItem,
  ChatTodoItemStatus,
  ChatTodoSummary
} from './contracts.js';

export type ChatTodoSummarySource = 'tool' | 'markdown';

export type ChatTodoSummaryState = ChatTodoSummary & {
  readonly source: ChatTodoSummarySource;
};

const MAX_ITEMS = 24;
const MAX_TEXT = 160;

function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed.slice(0, MAX_TEXT);
}

function statusOf(value: unknown): ChatTodoItemStatus | undefined {
  if (typeof value !== 'string') return 'pending';
  const normalized = value.toLowerCase();
  if (normalized === 'completed' || normalized === 'done') return 'completed';
  if (
    normalized === 'in_progress' ||
    normalized === 'inprogress' ||
    normalized === 'in-progress' ||
    normalized === 'active' ||
    normalized === 'running'
  ) {
    return 'in_progress';
  }
  if (normalized === 'cancelled' || normalized === 'canceled' || normalized === 'skipped') {
    return undefined;
  }
  return 'pending';
}

function normalizeItems(raw: unknown): readonly ChatTodoItem[] {
  if (!Array.isArray(raw)) return [];
  const items: ChatTodoItem[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) continue;
    const row = entry as Record<string, unknown>;
    const content =
      text(row.content) ?? text(row.step) ?? text(row.title) ?? text(row.text);
    if (content === undefined) continue;
    const status = statusOf(row.status);
    if (status === undefined) continue;
    const activeForm = text(row.activeForm);
    items.push({
      content,
      status,
      ...(activeForm === undefined ? {} : { activeForm })
    });
    if (items.length >= MAX_ITEMS) break;
  }
  return items;
}

export function buildTodoSummary(
  items: readonly ChatTodoItem[],
  updatedAt: string,
  source: ChatTodoSummarySource
): ChatTodoSummaryState | undefined {
  if (items.length === 0) return undefined;
  const completed = items.filter((item) => item.status === 'completed').length;
  const inProgress = items.filter((item) => item.status === 'in_progress').length;
  const active =
    items.find((item) => item.status === 'in_progress') ??
    items.find((item) => item.status === 'pending');
  return {
    total: items.length,
    completed,
    inProgress,
    ...(active === undefined
      ? {}
      : { activeText: active.activeForm ?? active.content }),
    items,
    updatedAt,
    source
  };
}

function parsePayload(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function normalizeToolName(value: string): string {
  const lower = value.toLowerCase();
  const colon = lower.lastIndexOf(':');
  const dot = lower.lastIndexOf('.');
  const cut = Math.max(colon, dot);
  return cut >= 0 ? lower.slice(cut + 1) : lower;
}

/** Parses a persisted tool.start/tool.update record data payload. */
export function extractTodoSummaryFromToolEvent(
  data: Readonly<Record<string, unknown>>,
  updatedAt: string
): ChatTodoSummaryState | undefined {
  const name = normalizeToolName(
    typeof data.name === 'string'
      ? data.name
      : typeof data.tool === 'string'
        ? data.tool
        : ''
  );
  if (
    !name.includes('todowrite') &&
    !name.includes('todo_write') &&
    name !== 'update_plan' &&
    name !== 'update_steps'
  ) {
    return undefined;
  }
  const payload = parsePayload(data.input ?? data.toolInput ?? data.rawInput);
  let rawItems: unknown;
  if (Array.isArray(payload)) {
    rawItems = payload;
  } else if (typeof payload === 'object' && payload !== null) {
    const record = payload as Record<string, unknown>;
    rawItems = record.todos ?? record.plan ?? record.steps;
  }
  const items = normalizeItems(rawItems);
  return buildTodoSummary(items, updatedAt, 'tool');
}

/** Extracts a GFM task list outside fenced code blocks. */
export function extractMarkdownTodoSummary(
  markdown: string,
  updatedAt: string
): ChatTodoSummaryState | undefined {
  const items: ChatTodoItem[] = [];
  let inFence = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^\s*[-*]\s+\[([ xX])\]\s+(.+)$/.exec(line);
    if (match === null) continue;
    const content = text(match[2]);
    if (content === undefined) continue;
    items.push({
      content,
      status: match[1]?.toLowerCase() === 'x' ? 'completed' : 'pending'
    });
    if (items.length >= MAX_ITEMS) break;
  }
  if (items.length < 2) return undefined;
  return buildTodoSummary(items, updatedAt, 'markdown');
}

export function publicTodoSummary(
  summary: ChatTodoSummaryState | undefined
): ChatTodoSummary | undefined {
  if (summary === undefined || summary.total === 0) return undefined;
  return {
    total: summary.total,
    completed: summary.completed,
    inProgress: summary.inProgress,
    ...(summary.activeText === undefined ? {} : { activeText: summary.activeText }),
    items: summary.items,
    updatedAt: summary.updatedAt
  };
}
