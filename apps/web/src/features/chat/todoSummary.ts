import type {
  ChatTodoItem,
  ChatTodoItemStatus,
  ChatTodoSummary
} from './types.js';

export type ChatTodoSummarySource = 'tool' | 'markdown';

export type ChatTodoSummaryState = ChatTodoSummary & {
  readonly source: ChatTodoSummarySource;
};

const MAX_ITEMS = 24;
const MAX_TEXT = 160;

/**
 * Strips inline GFM wrappers (`[label](url)`, `` `code` ``, paired `**bold**`,
 * `__bold__`, `~~strike~~`) while preserving literal single asterisks such as `*.ts`.
 */
export function stripTodoInlineMarkdown(raw: string): string {
  const unlinked = raw.replace(/\[([^\]\r\n]+)\]\([^)\r\n]*\)/g, '$1');
  const stripTextWrappers = (input: string): string =>
    input.replace(
      /`([^`\r\n]+)`|\*\*([^*\r\n]+(?:\*[^*\r\n]+)*)\*\*|(?<![A-Za-z0-9_/\\])__(?!_)([^_\r\n]+(?:_[^_\r\n]+)*)__(?![A-Za-z0-9_]|\.[A-Za-z0-9])|~~([^~\r\n]+)~~/g,
      (
        _match,
        code: string | undefined,
        boldStar: string | undefined,
        boldUnder: string | undefined,
        strike: string | undefined
      ) => {
        if (code !== undefined) return code;
        return stripTextWrappers(boldStar ?? boldUnder ?? strike ?? '');
      }
    );
  return stripTextWrappers(unlinked).replace(/\s+/g, ' ').trim();
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = stripTodoInlineMarkdown(value);
  return cleaned === '' ? undefined : cleaned.slice(0, MAX_TEXT);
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

function todoItemsFromPayload(payload: unknown): readonly ChatTodoItem[] {
  let rawItems: unknown;
  if (Array.isArray(payload)) {
    rawItems = payload;
  } else if (typeof payload === 'object' && payload !== null) {
    const record = payload as Record<string, unknown>;
    rawItems = record.todos ?? record.plan ?? record.steps;
  }
  return normalizeItems(rawItems);
}

export function isTodoToolName(name: string): boolean {
  const normalized = normalizeToolName(name);
  return (
    normalized.includes('todowrite') ||
    normalized.includes('todo_write') ||
    normalized === 'update_plan' ||
    normalized === 'update_steps'
  );
}

function extractTodoSummaryFromInput(
  name: string,
  inputText: string,
  updatedAt: string
): ChatTodoSummaryState | undefined {
  if (inputText.trim() === '') return undefined;
  if (!isTodoToolName(name)) return undefined;
  const payload = parsePayload(inputText);
  return buildTodoSummary(todoItemsFromPayload(payload), updatedAt, 'tool');
}

export function extractTodoSummaryFromToolEvent(
  data: Readonly<Record<string, unknown>>,
  updatedAt: string
): ChatTodoSummaryState | undefined {
  const name =
    typeof data.name === 'string'
      ? data.name
      : typeof data.tool === 'string'
        ? data.tool
        : '';
  const input = data.input ?? data.toolInput ?? data.rawInput;
  const inputText = typeof input === 'string' ? input : JSON.stringify(input ?? '');
  return extractTodoSummaryFromInput(name, inputText, updatedAt);
}

export interface TodoToolEvent {
  readonly kind: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly executionId?: string;
}

export interface TodoToolTracker {
  ingest(event: TodoToolEvent, updatedAt: string): ChatTodoSummaryState | undefined;
}

interface TrackedTool {
  name: string;
  inputText: string;
}

export function createTodoToolTracker(): TodoToolTracker {
  const tools = new Map<string, TrackedTool>();
  return {
    ingest(event, updatedAt) {
      if (event.kind !== 'tool.start' && event.kind !== 'tool.update') {
        return undefined;
      }
      const data = event.data;
      const toolCallId =
        typeof data.toolCallId === 'string' && data.toolCallId !== ''
          ? data.toolCallId
          : undefined;
      if (toolCallId === undefined) return undefined;
      let tool = tools.get(toolCallId);
      if (tool === undefined) {
        tool = { name: '', inputText: '' };
        tools.set(toolCallId, tool);
      }
      const name = data.name ?? data.tool;
      if (typeof name === 'string' && name.trim() !== '') tool.name = name;
      const input = data.input ?? data.toolInput ?? data.rawInput;
      if (typeof input === 'string') {
        tool.inputText = input;
      } else if (input !== undefined && input !== null) {
        try {
          tool.inputText = JSON.stringify(input);
        } catch {
          // Ignore non-JSON input shapes.
        }
      }
      if (typeof data.inputDelta === 'string') {
        tool.inputText += data.inputDelta;
      }
      if (tool.name === '' || tool.inputText.trim() === '') return undefined;
      return extractTodoSummaryFromInput(tool.name, tool.inputText, updatedAt);
    }
  };
}

export function extractTodoSummaryFromRecords(
  records: readonly TodoToolEvent[],
  updatedAt: string
): ChatTodoSummaryState | undefined {
  // Tool-call ids are only unique within one execution; keep trackers isolated
  // exactly like the Chat service so replaying records cannot merge deltas
  // across turns that happened to reuse a short id.
  const trackers = new Map<string, TodoToolTracker>();
  let latest: ChatTodoSummaryState | undefined;
  for (const record of records) {
    if (record.kind === 'chat.todo_updated') {
      const items = normalizeItems(record.data.items);
      latest =
        items.length === 0 ? undefined : buildTodoSummary(items, updatedAt, 'tool');
      trackers.clear();
      continue;
    }
    const executionId = record.executionId ?? '__default__';
    let tracker = trackers.get(executionId);
    if (tracker === undefined) {
      tracker = createTodoToolTracker();
      trackers.set(executionId, tracker);
    }
    const summary = tracker.ingest(record, updatedAt);
    if (summary !== undefined) latest = summary;
    if (record.kind === 'terminal') trackers.delete(executionId);
  }
  return latest;
}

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
  const items: ChatTodoItem[] = [];
  for (const item of summary.items) {
    const content = text(item.content);
    if (content === undefined) continue;
    const activeForm = text(item.activeForm);
    items.push({
      content,
      status: item.status,
      ...(activeForm === undefined ? {} : { activeForm })
    });
  }
  if (items.length === 0) return undefined;
  const activeText = text(summary.activeText);
  return {
    total: summary.total,
    completed: summary.completed,
    inProgress: summary.inProgress,
    ...(activeText === undefined ? {} : { activeText }),
    items,
    updatedAt: summary.updatedAt
  };
}
