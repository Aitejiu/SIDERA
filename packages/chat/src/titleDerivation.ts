import { stripTodoInlineMarkdown } from './todoSummary.js';

const DEFAULT_TITLES: ReadonlySet<string> = new Set([
  '',
  '未命名聊天',
  '未命名任务',
  '新对话',
  'Untitled chat'
]);

const LEADING_SKILL = /^\s*\[Skill:\s*[^\]]+\]\s*/i;
const LEADING_MENTION = /^@[^\s]+\s*/;
const LEADING_SHARE_BLOCK =
  /^\s*<sidera_conversation_share\b([^>]*)>[\s\S]*?<\/sidera_conversation_share>(?:\s*\n?([\s\S]*))?$/i;
const LEADING_WAKEUP_BLOCK =
  /^\s*<sidera_dispatch_wakeup\b[^>]*>([\s\S]*?)<\/sidera_dispatch_wakeup\s*>(?:\s*\n?([\s\S]*))?$/i;
const WAKEUP_ITEM_TITLE_PATTERN =
  /^\s*\[\d+\]\s+(?:\[DONE\s*·\s*auto_readonly_turn\]|DONE(?:\s*·\s*auto_readonly_turn)?|WAITING_ANSWER|ASK|ESCALATED)\s*·\s*dsp_\S+(?:\s*\([^)]*\))?\s*(?:—|--|-)\s*(.+?)(?:\s*\(branch:\s*[^)]*\))?\s*$/i;
const LEADING_LEGACY_SHARE_HEADER = /^\[SIDERA Shared Conversation:\s*([^\]]+)\]\s*$/;
const LEGACY_SHARE_SOURCE_LINE = /^-\s*Source:\s*(.+?)\s*\([^)]+\)\s*$/i;
const LEGACY_SHARE_ID_LINE = /^-\s*Share ID:\s*\S+/i;
const LEGACY_SHARE_SEARCH_HEADER = /^Retrieve detailed turns from the previous conversation on demand/i;
const LEGACY_SHARE_CLI_LINE = /^-\s*`?sidera\s+task\s+(?:search-shared|read-shared)\b/i;

function decodeXmlEntities(value: string): string {
  return value.replace(/&(quot|apos|#39|lt|gt|amp);/g, (full, entity: string) => {
    switch (entity) {
      case 'quot':
        return '"';
      case 'apos':
      case '#39':
        return "'";
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'amp':
        return '&';
      default:
        return full;
    }
  });
}

function extractShareTitleFromAttrs(attrsRaw: string): string {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(attrsRaw)) !== null) {
    attrs[match[1]!.toLowerCase()] = decodeXmlEntities(match[2] ?? match[3] ?? '');
  }
  const sourceTitle = attrs.source_title?.trim() ?? '';
  if (sourceTitle !== '') return sourceTitle;
  return attrs.title?.trim() ?? '';
}

function parseLegacyShareBlock(
  text: string
): { readonly sourceTitle: string; readonly restLines: readonly string[] } | null {
  const trimmedStart = text.trimStart();
  if (!trimmedStart.startsWith('[SIDERA Shared Conversation:')) return null;
  const lines = trimmedStart.split(/\r?\n/);
  const header = LEADING_LEGACY_SHARE_HEADER.exec(lines[0] ?? '');
  if (header === null) return null;
  let sourceTitle = header[1]!.trim();
  let idx = 1;
  while (idx < lines.length && idx < 6) {
    const line = (lines[idx] ?? '').trim();
    if (line === '') {
      idx += 1;
      break;
    }
    const src = LEGACY_SHARE_SOURCE_LINE.exec(line);
    if (src !== null) {
      if (src[1]!.trim() !== '') sourceTitle = src[1]!.trim();
      idx += 1;
      continue;
    }
    if (LEGACY_SHARE_ID_LINE.test(line)) {
      idx += 1;
      continue;
    }
    break;
  }
  return { sourceTitle, restLines: lines.slice(idx) };
}

function extractFirstWakeupTitle(body: string): string {
  for (const rawLine of body.split(/\r?\n/)) {
    const match = WAKEUP_ITEM_TITLE_PATTERN.exec(rawLine);
    const title = match?.[1]?.trim();
    if (title !== undefined && title !== '') return title;
  }
  return '';
}

function parseLeadingWakeupEnvelope(
  rawText: string
): { readonly firstTitle: string; readonly trailingNote: string } | null {
  let withoutSkill = rawText;
  while (LEADING_SKILL.test(withoutSkill)) {
    withoutSkill = withoutSkill.replace(LEADING_SKILL, '');
  }
  if (!withoutSkill.trimStart().startsWith('<')) return null;
  const match = LEADING_WAKEUP_BLOCK.exec(withoutSkill);
  if (match === null) return null;
  return {
    firstTitle: extractFirstWakeupTitle(match[1] ?? ''),
    trailingNote: (match[2] ?? '').trim()
  };
}

function parseLeadingShareEnvelope(
  rawText: string
): { readonly sourceTitle: string; readonly trailingNote: string } | null {
  let withoutSkill = rawText;
  while (LEADING_SKILL.test(withoutSkill)) {
    withoutSkill = withoutSkill.replace(LEADING_SKILL, '');
  }
  const trimmedStart = withoutSkill.trimStart();
  if (trimmedStart.startsWith('<')) {
    const match = LEADING_SHARE_BLOCK.exec(withoutSkill);
    if (match !== null) {
      return {
        sourceTitle: extractShareTitleFromAttrs(match[1] ?? ''),
        trailingNote: (match[2] ?? '').trim()
      };
    }
  }
  const legacy = parseLegacyShareBlock(trimmedStart);
  if (legacy !== null) {
    return { sourceTitle: legacy.sourceTitle, trailingNote: '' };
  }
  return null;
}
const UNCONDITIONAL_SPOKEN_PREFIX =
  /^(?:(?:你好|您好|嗨|hi|hello)[，,！!\s]*)?(?:我想要做一个|我想做一个|我想开发一个|我想写一个|帮我做一个|帮我写一个|帮我建一个|帮我实现一个|帮我开发一个|请帮我(?:在当前)?|麻烦帮我(?:在当前)?|请在当前)(?:[\s，,：:]+)?/i;
const GREETING_PREFIX = /^(?:你好|您好|嗨)[，,！!\s]+/;
const BARE_HELP_PREFIX = /^帮我(?:[\s，,：:]+)?/;

const GENERIC_SUBJECT_WORDS: ReadonlySet<string> = new Set([
  'agent', 'api', 'app', 'async', 'await', 'bash', 'branch', 'build', 'chat',
  'checkpoint', 'cli', 'client', 'code', 'commit', 'config', 'const', 'css',
  'data', 'default', 'diff', 'doc', 'docs', 'dom', 'env', 'error', 'esm',
  'export', 'false', 'feat', 'feature', 'file', 'files', 'fix', 'from',
  'function', 'git', 'github', 'go', 'golang', 'hello', 'help', 'html', 'http',
  'https', 'import', 'index', 'info', 'init', 'input', 'item', 'items', 'java',
  'javascript', 'js', 'json', 'jsx', 'let', 'list', 'local', 'log', 'logs',
  'main', 'make', 'markdown', 'md', 'mcp', 'mjs', 'mock', 'mode', 'model',
  'models', 'module', 'name', 'new', 'node', 'nodejs', 'npm', 'null', 'open',
  'output', 'page', 'patch', 'path', 'plan', 'pnpm', 'port', 'project',
  'prompt', 'prompts', 'python', 'react', 'read', 'readme', 'record', 'records',
  'repo', 'report', 'resume', 'return', 'role', 'roles', 'route', 'run',
  'runtime', 'rust', 'script', 'sdk', 'search', 'server', 'session', 'shell',
  'skill', 'skills', 'sql', 'sqlite', 'src', 'sse', 'state', 'status', 'step',
  'steps', 'store', 'string', 'style', 'summary', 'sync', 'system', 'task',
  'tasks', 'test', 'tests', 'text', 'this', 'thread', 'time', 'title', 'todo',
  'todos', 'toml', 'tool', 'tools', 'trace', 'true', 'ts', 'tsx', 'type',
  'types', 'typescript', 'ui', 'undefined', 'update', 'url', 'user', 'utf8',
  'ux', 'var', 'view', 'vite', 'warn', 'warning', 'web', 'with', 'work',
  'workbench', 'worker', 'workspace', 'worktree', 'write', 'yaml', 'yml', 'zsh'
]);

function basename(value: string): string {
  const parts = value.split(/[/\\]+/).filter(Boolean);
  return parts.at(-1) ?? value;
}

function trimPunctuation(value: string): string {
  return value
    .replace(/^[\s"'“”‘’、，。！？!?；;：:.,\-—]+/, '')
    .replace(/[\s"'“”‘’、，。！？!?；;：:.,\-—]+$/, '')
    .trim();
}

function stripSpokenPrefixes(value: string): string {
  let text = trimPunctuation(value);
  const unconditional = trimPunctuation(text.replace(UNCONDITIONAL_SPOKEN_PREFIX, ''));
  if (unconditional !== text && Array.from(unconditional).length >= 6) {
    text = unconditional;
  } else {
    const withoutGreeting = trimPunctuation(text.replace(GREETING_PREFIX, ''));
    if (withoutGreeting !== text && Array.from(withoutGreeting).length >= 6) {
      text = withoutGreeting;
    }
  }
  if (Array.from(text).length > 36) {
    const withoutHelp = trimPunctuation(text.replace(BARE_HELP_PREFIX, ''));
    if (withoutHelp !== text && Array.from(withoutHelp).length >= 6) {
      text = withoutHelp;
    }
  }
  return text;
}

function extractBacktickedSubjects(rawBody: string): readonly string[] {
  const results: string[] = [];
  const head = Array.from(rawBody).slice(0, 140).join('');
  for (const match of head.matchAll(/`([A-Za-z0-9][A-Za-z0-9._/-]{1,32})`/g)) {
    const token = match[1]?.trim();
    if (token !== undefined && token !== '') results.push(token);
  }
  return results;
}

function extractCoreSubject(
  cleaned: string,
  backticked: readonly string[],
  max: number
): string | null {
  const windowText = Array.from(cleaned).slice(0, 120).join('');
  const headSlice = Array.from(cleaned).slice(0, max - 1).join('');
  const candidates: string[] = [];

  for (const match of windowText.matchAll(
    /\b(?:feat|fix|chore|refactor|docs|test|perf|ci|build|release|hotfix)\/[A-Za-z0-9._-]+/g
  )) {
    candidates.push(match[0]);
  }
  for (const token of backticked) {
    candidates.push(token);
  }
  for (const match of windowText.matchAll(
    /\b[A-Za-z0-9._-]+\/[A-Za-z0-9._/-]+\.[A-Za-z0-9]{1,8}\b/g
  )) {
    candidates.push(match[0]);
  }
  for (const match of windowText.matchAll(/\b[A-Za-z][A-Za-z0-9_-]{3,28}\b/g)) {
    const word = match[0];
    if (GENERIC_SUBJECT_WORDS.has(word.toLowerCase())) continue;
    if (/^[a-z0-9_-]+$/.test(word) || /[A-Z][a-z]/.test(word)) {
      candidates.push(word);
    }
  }

  for (const candidate of candidates) {
    const chars = Array.from(candidate);
    if (chars.length < 3 || chars.length > Math.floor(max * 0.65)) continue;
    if (headSlice.includes(candidate)) return null;
    if (max - chars.length - 3 >= 6) return candidate;
  }
  return null;
}

function truncatePlain(value: string, max: number): string {
  const chars = Array.from(value);
  if (chars.length <= max) return value;
  const head = chars.slice(0, max - 1).join('');
  const boundary = Math.max(
    head.lastIndexOf(' '),
    head.lastIndexOf('，'),
    head.lastIndexOf('。'),
    head.lastIndexOf('、'),
    head.lastIndexOf('；'),
    head.lastIndexOf('：')
  );
  const sliced = boundary >= Math.floor(max / 2) ? head.slice(0, boundary) : head;
  return `${trimPunctuation(sliced)}…`;
}

function truncateTitle(value: string, backticked: readonly string[] = [], max = 36): string {
  const chars = Array.from(value);
  if (chars.length <= max) return value;
  const subject = extractCoreSubject(value, backticked, max);
  if (subject !== null) {
    const prefixBudget = max - Array.from(subject).length - 3;
    if (prefixBudget >= 6) {
      return `${subject} · ${truncatePlain(value, prefixBudget)}`;
    }
  }
  return truncatePlain(value, max);
}

/**
 * Derives a persisted task title from the first real message. It intentionally
 * never treats pure refs/attachments as text; those fall back to the first
 * referenced or attached filename.
 */
export function deriveAutoChatTitle(
  rawText: string,
  projectRefs: readonly { readonly relativePath: string }[] = [],
  attachments: readonly { readonly filename: string }[] = []
): string {
  const leadingWakeup = parseLeadingWakeupEnvelope(rawText);
  const leadingShare = leadingWakeup !== null ? null : parseLeadingShareEnvelope(rawText);
  const textToDerive =
    leadingWakeup !== null
      ? leadingWakeup.trailingNote
      : leadingShare !== null
        ? leadingShare.trailingNote
        : rawText;
  const bodyLines: string[] = [];
  const quoteLines: string[] = [];
  let started = false;
  for (const rawLine of textToDerive.split(/\r?\n/)) {
    let line = rawLine.replace(LEADING_SKILL, '');
    if (!started) {
      if (line.trim() === '') continue;
      if (/^\s*>/.test(line)) {
        quoteLines.push(line.replace(/^\s*>\s?/, ''));
        continue;
      }
      if (/^\s*@\S+\s*$/.test(line)) continue;
      started = true;
      line = line.replace(LEADING_MENTION, '');
    }
    bodyLines.push(line);
  }
  const rawBody = bodyLines.join(' ').replace(/\s+/g, ' ').trim();
  const normalizedBody = rawBody.replace(/^\/\s+/, '');
  const backticked = extractBacktickedSubjects(normalizedBody);
  const body = stripSpokenPrefixes(stripTodoInlineMarkdown(normalizedBody));
  if (body !== '') return truncateTitle(body, backticked, 36);
  if (leadingWakeup !== null) {
    const cleanTitle = leadingWakeup.firstTitle.replace(/\s+/g, ' ').trim();
    return cleanTitle !== '' ? truncateTitle(`子任务回调：${cleanTitle}`, [], 36) : '子任务回调';
  }
  if (leadingShare !== null) {
    const cleanSource = leadingShare.sourceTitle.replace(/\s+/g, ' ').trim();
    return cleanSource !== '' ? truncateTitle(`分享：${cleanSource}`, [], 36) : '对话分享';
  }
  // A referenced or attached file is the user's real subject when only a
  // leading quote block remains; the quoted text is the last fallback.
  const ref = projectRefs[0]?.relativePath;
  if (ref !== undefined && ref.trim() !== '') return truncateTitle(basename(ref), [], 36);
  const attachment = attachments[0]?.filename;
  if (attachment !== undefined && attachment.trim() !== '') {
    return truncateTitle(attachment.trim(), [], 36);
  }
  const quoted = trimPunctuation(
    stripTodoInlineMarkdown(quoteLines.join(' ').replace(/\s+/g, ' ').trim())
  );
  if (quoted !== '') return truncateTitle(quoted, [], 36);
  return '';
}

export function isDefaultChatTitle(title: string, roleName?: string): boolean {
  const normalized = title.trim();
  if (DEFAULT_TITLES.has(normalized)) return true;
  return roleName !== undefined && roleName.trim() !== '' && normalized === roleName.trim();
}

export const MAX_TITLE_SUMMARY_CONTEXT_CHARS = 4_000;
const TITLE_TRUNCATED_MARKER = '\n[Content truncated]\n';
const HANDOFF_BLOCK_PATTERN =
  /<sidera_conversation_handoff>[\s\S]*?<\/sidera_conversation_handoff>/gi;
const SHARE_BLOCK_PATTERN =
  /<sidera_conversation_share\b([^>]*)>[\s\S]*?<\/sidera_conversation_share>/gi;
const WAKEUP_BLOCK_PATTERN =
  /<sidera_dispatch_wakeup\b[^>]*>[\s\S]*?<\/sidera_dispatch_wakeup\s*>/gi;
const DISPATCH_PREAMBLE_SPLIT = /\n---\n## Task Specification\s*\n+/i;
const FENCED_CODE_BLOCK = /```[^\n]*\n[\s\S]*?```/g;
const TITLE_LABEL_PREFIX =
  /^(?:(?:title|chat\s*title|thread\s*title|subject|summary|标题|对话标题|会话标题|主题)\s*[:：]\s*)+/i;
const GENERIC_SUMMARIZED_TITLES: ReadonlySet<string> = new Set([
  'new thread',
  'new chat',
  'untitled',
  'untitled chat',
  'conversation',
  'chat',
  'summary',
  'title',
  '对话',
  '会话',
  '新对话',
  '未命名聊天',
  '未命名任务',
  '总结',
  '标题'
]);

const VAGUE_OPENING_PATTERNS: readonly RegExp[] = [
  /^(?:你好|您好|嗨|hi|hello|hey|在吗|哈喽|早上好|下午好|晚上好)$/i,
  /^(?:先)?(?:看下|看看|查看|了解|浏览|读一下|读下|熟悉一下)(?:一下)?(?:这个|当前)?(?:项目|仓库|代码|目录|工程|repo|project|codebase)?$/i,
  /^(?:帮我|请)?(?:排查|看下|看看|查一下|查下|分析|诊断)(?:一个|个)?(?:问题|bug|错误|情况)?$/i,
  /^(?:检查一下|分析一下|看一下|看下|帮忙看看|帮个忙|有个问题|问个问题|开始吧|继续)$/i,
  /^(?:take a look|look at this(?: repo| project)?|check this(?: repo| project)?|help me(?: debug| with a problem)?)$/i
];

export interface TitleSummaryTurnInput {
  readonly turnNumber: number;
  readonly userText: string;
  readonly assistantText: string;
}

export interface TitleSanitizeOptions {
  readonly projectName?: string;
  readonly topic?: string;
  readonly subtopic?: string;
  readonly maxChars?: number;
}

function safeSurrogateSliceHead(text: string, count: number): string {
  if (count <= 0) return '';
  if (count >= text.length) return text;
  let end = count;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function safeSurrogateSliceTail(text: string, count: number): string {
  if (count <= 0) return '';
  if (count >= text.length) return text;
  let start = text.length - count;
  const first = text.charCodeAt(start);
  if (first >= 0xdc00 && first <= 0xdfff) start += 1;
  return text.slice(start);
}

function limitSectionText(text: string, budget: number): string {
  if (text.length <= budget) return text;
  if (budget <= TITLE_TRUNCATED_MARKER.length + 4) {
    return safeSurrogateSliceHead(text, Math.max(0, budget));
  }
  const available = budget - TITLE_TRUNCATED_MARKER.length;
  const head = Math.ceil(available * 0.65);
  const tail = available - head;
  return `${safeSurrogateSliceHead(text, head)}${TITLE_TRUNCATED_MARKER}${safeSurrogateSliceTail(text, tail)}`;
}

function stripSyntheticContextNoise(raw: string): string {
  let cleaned = raw.replace(HANDOFF_BLOCK_PATTERN, '').replace(WAKEUP_BLOCK_PATTERN, '');
  cleaned = cleaned.replace(SHARE_BLOCK_PATTERN, (_full, attrsRaw: string) => {
    const title = extractShareTitleFromAttrs(attrsRaw);
    return title !== '' ? `[分享对话：${title}]` : '[分享对话]';
  });
  const legacy = parseLegacyShareBlock(cleaned);
  if (legacy !== null) {
    const rest = legacy.restLines
      .filter((line) => {
        const trimmed = line.trim();
        return !LEGACY_SHARE_SEARCH_HEADER.test(trimmed) && !LEGACY_SHARE_CLI_LINE.test(trimmed);
      })
      .join('\n')
      .trim();
    const marker = legacy.sourceTitle !== '' ? `[分享对话：${legacy.sourceTitle}]` : '[分享对话]';
    cleaned = rest !== '' ? `${marker}\n${rest}` : marker;
  }
  cleaned = cleaned.trim();
  if (cleaned.startsWith('[SIDERA Supervised Subtask Dispatch]')) {
    const parts = cleaned.split(DISPATCH_PREAMBLE_SPLIT);
    if (parts.length > 1) {
      cleaned = parts.slice(1).join('\n').trim();
    }
  }
  // Collapse huge code/log blocks so conversational subject stays within budget.
  cleaned = cleaned.replace(FENCED_CODE_BLOCK, (block) =>
    block.length > 320 ? '[code/output omitted]' : block
  );
  return cleaned.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Formats up to 3 chronological turns (anchored on turn 1 + latest turns) into
 * a bounded <= 4000-char plain user/assistant transcript suitable for lightweight
 * title summarization. Strips `<sidera_conversation_handoff>` blocks and large
 * fenced tool/code dumps.
 */
export function buildTitleSummaryContext(
  turns: readonly TitleSummaryTurnInput[],
  options: { readonly maxChars?: number; readonly maxTurns?: number } = {}
): string {
  const maxChars = Math.max(200, options.maxChars ?? MAX_TITLE_SUMMARY_CONTEXT_CHARS);
  const maxTurns = Math.max(1, options.maxTurns ?? 3);
  if (turns.length === 0) return '';

  const selected: TitleSummaryTurnInput[] =
    turns.length <= maxTurns
      ? [...turns]
      : [turns[0]!, ...turns.slice(-(maxTurns - 1))];

  const perTurnBudget = Math.max(200, Math.floor((maxChars - selected.length * 24) / selected.length));
  const userBudget = Math.max(120, Math.floor(perTurnBudget * 0.55));
  const assistantBudget = Math.max(80, perTurnBudget - userBudget);

  const blocks: string[] = [];
  let totalLength = 0;

  for (const turn of selected) {
    const userClean = stripSyntheticContextNoise(turn.userText);
    const assistantClean = stripSyntheticContextNoise(turn.assistantText);
    if (userClean === '' && assistantClean === '') continue;

    const lines = [`Turn ${turn.turnNumber}`];
    if (userClean !== '') {
      lines.push(`User: ${limitSectionText(userClean, userBudget)}`);
    }
    if (assistantClean !== '') {
      lines.push(`Assistant: ${limitSectionText(assistantClean, assistantBudget)}`);
    }
    const block = lines.join('\n');
    const separator = blocks.length > 0 ? 2 : 0;
    if (totalLength + separator + block.length > maxChars) {
      const remaining = maxChars - totalLength - separator;
      if (remaining > 60) {
        blocks.push(limitSectionText(block, remaining));
      }
      break;
    }
    blocks.push(block);
    totalLength += separator + block.length;
  }

  return blocks.join('\n\n');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripLeadingContextName(value: string, name: string | undefined): string {
  const trimmedName = name?.trim();
  if (trimmedName === undefined || trimmedName === '' || Array.from(trimmedName).length < 2) {
    return value;
  }
  const escaped = escapeRegExp(trimmedName);
  const patterns = [
    new RegExp(`^(?:\\[|【|\\(|（)?${escaped}(?:\\]|】|\\)|）)?\\s*[:：\\-—·/|]+\\s*`, 'i'),
    new RegExp(`^${escaped}\\s+`, 'i')
  ];
  for (const pattern of patterns) {
    const stripped = trimPunctuation(value.replace(pattern, ''));
    if (stripped !== value && Array.from(stripped).length >= 4) {
      return stripped;
    }
  }
  return value;
}

function extractTitleFromModelOutput(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  // Handle JSON outputs like {"title": "..."} (optionally wrapped in ```json fences).
  const unfenced = trimmed
    .replace(/^```(?:json|text|markdown)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  if (unfenced.startsWith('{') && unfenced.endsWith('}')) {
    try {
      const parsed = JSON.parse(unfenced) as { readonly title?: unknown };
      if (typeof parsed.title === 'string' && parsed.title.trim() !== '') {
        return parsed.title.trim();
      }
    } catch {
      // Fall through to plain line extraction.
    }
  }
  for (const line of unfenced.split(/\r?\n/)) {
    const clean = line.replace(/^[-*•\d.)\s]+/, '').trim();
    if (clean !== '') return clean;
  }
  return '';
}

/**
 * Cleans and bounds a summarized title: extracts JSON/first-line title, strips
 * quotes/labels/trailing punctuation/project-name prefix, rejects generic
 * placeholders, and truncates safely to <= 36 characters.
 */
export function sanitizeSummarizedTitle(
  raw: string,
  options: TitleSanitizeOptions = {}
): string {
  const maxChars = Math.max(8, options.maxChars ?? 36);
  let text = extractTitleFromModelOutput(raw);
  if (text === '') return '';

  text = text.replace(/\s+/g, ' ').trim();
  text = text.replace(TITLE_LABEL_PREFIX, '').trim();
  text = stripTodoInlineMarkdown(text);
  // Strip outer brackets/quotes repeatedly (e.g. "《标题》", "「标题」").
  let previous = '';
  while (text !== previous) {
    previous = text;
    text = text
      .replace(/^[\s"'`“”‘’「」『』《》【】[\]()（）]+/, '')
      .replace(/[\s"'`“”‘’「」『』《》【】[\]()（）]+$/, '')
      .trim();
    text = trimPunctuation(text);
  }

  for (const avoid of [options.projectName, options.topic, options.subtopic]) {
    text = stripLeadingContextName(text, avoid);
  }
  text = trimPunctuation(text);
  if (text === '') return '';
  if (isDefaultChatTitle(text) || GENERIC_SUMMARIZED_TITLES.has(text.toLowerCase())) {
    return '';
  }

  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  const head = chars.slice(0, maxChars - 1).join('');
  const boundary = Math.max(
    head.lastIndexOf(' '),
    head.lastIndexOf('，'),
    head.lastIndexOf('、'),
    head.lastIndexOf('·')
  );
  const sliced = boundary >= Math.floor(maxChars / 2) ? head.slice(0, boundary) : head;
  return `${trimPunctuation(sliced)}…`;
}

function isVagueOpeningText(cleaned: string): boolean {
  const normalized = trimPunctuation(cleaned).replace(/\s+/g, ' ');
  if (normalized === '') return true;
  if (VAGUE_OPENING_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return true;
  }
  const hasCjk = /[\u4e00-\u9fff]/.test(normalized);
  const len = Array.from(normalized).length;
  return hasCjk ? len <= 5 : len <= 9;
}

function extractAssistantTopicFallback(assistantText: string): string {
  const cleaned = stripSyntheticContextNoise(assistantText);
  if (cleaned === '') return '';
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const heading = rawLine.match(/^\s*#{1,3}\s+(.+)$/);
    if (heading?.[1]) {
      const candidate = trimPunctuation(stripTodoInlineMarkdown(heading[1]));
      if (Array.from(candidate).length >= 4) return candidate;
    }
  }
  return '';
}

/**
 * Multi-turn heuristic fallback title generator used when the model summarizer
 * is unavailable, busy, or offline. Skips vague opening greetings/exploratory
 * prompts (e.g. "先看下这个项目") to surface the substantive multi-turn topic.
 */
export function deriveMultiTurnFallbackTitle(
  turns: readonly TitleSummaryTurnInput[],
  options: TitleSanitizeOptions = {}
): string {
  if (turns.length === 0) return '';
  const candidates: Array<{ readonly text: string; readonly vague: boolean }> = [];

  for (const turn of turns.slice(0, 5)) {
    const cleanUser = stripSyntheticContextNoise(turn.userText);
    if (cleanUser === '') continue;
    const derived = deriveAutoChatTitle(cleanUser);
    const sanitized = sanitizeSummarizedTitle(derived, options);
    if (sanitized === '') continue;
    candidates.push({
      text: sanitized,
      vague: isVagueOpeningText(sanitized)
    });
  }

  const substantive = candidates.find((entry) => !entry.vague);
  if (substantive !== undefined) return substantive.text;

  // If all user turns were vague, try extracting a concise heading from assistant replies.
  for (const turn of turns.slice(0, 3)) {
    const fromAssistant = sanitizeSummarizedTitle(
      extractAssistantTopicFallback(turn.assistantText),
      options
    );
    if (fromAssistant !== '' && !isVagueOpeningText(fromAssistant)) {
      return fromAssistant;
    }
  }

  if (candidates.length > 0) {
    // Prefer the most informative (longest) candidate.
    const sorted = [...candidates].sort(
      (left, right) => Array.from(right.text).length - Array.from(left.text).length
    );
    return sorted[0]!.text;
  }

  return '';
}
