import type {
  ChatSummary,
  ChatWorkspaceSummary,
  ExecutionState
} from './types.js';

const RUNNING_STATES: ReadonlySet<ExecutionState> = new Set([
  'preparing',
  'waiting',
  'running'
]);

const DEFAULT_TITLES: ReadonlySet<string> = new Set([
  '',
  'Untitled chat',
  '未命名聊天',
  '未命名任务',
  '新对话'
]);

const SKILL_PREFIX = /^\s*\[Skill:\s*[^\]]+\]\s*/i;
const QUOTE_PREFIX = /^\s*>\s?/;
const MENTION_ONLY = /^\s*@\S+\s*$/;
const LEADING_MENTION = /^@[^\s]+\s*/;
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

export function isChatRunning(chat: ChatSummary): boolean {
  return chat.currentExecutionState !== undefined && RUNNING_STATES.has(chat.currentExecutionState);
}

export function isChatAttention(chat: ChatSummary): boolean {
  return (
    chat.currentExecutionState === 'failed' ||
    chat.currentExecutionState === 'unknown' ||
    chat.queuePaused
  );
}

export function workspaceForChat(
  chat: ChatSummary,
  workspace: ChatWorkspaceSummary | undefined
): ChatWorkspaceSummary | undefined {
  if (workspace === undefined) return undefined;
  if (workspace.chatId !== chat.chatId) return undefined;
  if (chat.directory === undefined) return undefined;
  if (workspace.workspaceDirectory !== chat.directory) return undefined;
  return workspace;
}

export function chatProjectPath(
  chat: ChatSummary,
  workspace?: ChatWorkspaceSummary
): string | null {
  const matched = workspaceForChat(chat, workspace);
  const repoRoot = matched?.git?.repoRoot;
  if (typeof repoRoot === 'string' && repoRoot !== '') return repoRoot;
  if (typeof matched?.workspaceDirectory === 'string' && matched.workspaceDirectory !== '') {
    return matched.workspaceDirectory;
  }
  return chat.directory !== undefined && chat.directory !== '' ? chat.directory : null;
}

export function projectNameFromPath(path: string | null): string {
  if (path === null) return '日常对话';
  const trimmed = path.replace(/[\\/]+$/, '');
  if (trimmed === '') return '/';
  const sepIndex = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return sepIndex >= 0 ? trimmed.slice(sepIndex + 1) : trimmed;
}

export function isDefaultChatTitle(
  chat: ChatSummary,
  roleName: string | undefined
): boolean {
  const current = chat.title.trim();
  const roleDefault = roleName?.trim() ?? '';
  return DEFAULT_TITLES.has(current) || (roleDefault !== '' && current === roleDefault);
}

function trimTaskPunctuation(value: string): string {
  return value
    .replace(/^[\s"'“”‘’、，。！？!?；;：:.,\-—]+/, '')
    .replace(/[\s"'“”‘’、，。！？!?；;：:.,\-—]+$/, '')
    .trim();
}

function stripInlineMarkdown(raw: string): string {
  const unlinked = raw.replace(/\[([^\]\r\n]+)\]\([^)\r\n]*\)/g, '$1');
  const stripWrappers = (input: string): string =>
    input.replace(
      /`([^`\r\n]+)`|\*\*([^*\r\n]+(?:\*[^*\r\n]+)*)\*\*|(?<![A-Za-z0-9_])__(?!_)([^_\r\n]+(?:_[^_\r\n]+)*)__(?![A-Za-z0-9_])|~~([^~\r\n]+)~~/g,
      (
        _match,
        code: string | undefined,
        boldStar: string | undefined,
        boldUnder: string | undefined,
        strike: string | undefined
      ) => {
        if (code !== undefined) return code;
        return stripWrappers(boldStar ?? boldUnder ?? strike ?? '');
      }
    );
  return stripWrappers(unlinked);
}

function stripSpokenPrefixes(value: string): string {
  let text = trimTaskPunctuation(value);
  const unconditional = trimTaskPunctuation(text.replace(UNCONDITIONAL_SPOKEN_PREFIX, ''));
  if (unconditional !== text && Array.from(unconditional).length >= 6) {
    text = unconditional;
  } else {
    const withoutGreeting = trimTaskPunctuation(text.replace(GREETING_PREFIX, ''));
    if (withoutGreeting !== text && Array.from(withoutGreeting).length >= 6) {
      text = withoutGreeting;
    }
  }
  if (Array.from(text).length > 36) {
    const withoutHelp = trimTaskPunctuation(text.replace(BARE_HELP_PREFIX, ''));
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

function truncatePlainTaskTitle(value: string, max: number): string {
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
  return `${trimTaskPunctuation(sliced)}…`;
}

export function formatChatTaskTitle(
  rawBody: string,
  cleaned: string,
  max = 34
): string {
  const chars = Array.from(cleaned);
  if (chars.length <= max) return cleaned;
  const normalized = rawBody.replace(/^\/(?:\s+)+/, '');
  const backticked = extractBacktickedSubjects(normalized);
  const subject = extractCoreSubject(cleaned, backticked, max);
  if (subject !== null) {
    const prefixBudget = max - Array.from(subject).length - 3;
    if (prefixBudget >= 6) {
      return `${subject} · ${truncatePlainTaskTitle(cleaned, prefixBudget)}`;
    }
  }
  return truncatePlainTaskTitle(cleaned, max);
}

function extractBodyText(raw: string): string {
  const bodyLines: string[] = [];
  let started = false;
  for (const rawLine of raw.split(/\r?\n/)) {
    let line = rawLine.replace(SKILL_PREFIX, '');
    if (!started) {
      if (line.trim() === '') continue;
      if (QUOTE_PREFIX.test(line)) continue;
      if (MENTION_ONLY.test(line)) continue;
      started = true;
      line = line.replace(LEADING_MENTION, '');
    }
    bodyLines.push(line);
  }
  let text = bodyLines.join(' ').replace(/\s+/g, ' ').trim();
  text = text.replace(/^!\s*/, '').replace(/^\/cd\b\s*/i, '').replace(/^\/(?:\s+)+/, '');
  while (SKILL_PREFIX.test(text)) text = text.replace(SKILL_PREFIX, '');
  return text;
}

/** Cleans a first user message into a short, human task title. */
export function cleanChatTaskTitle(raw: string): string {
  const extracted = extractBodyText(raw);
  return stripSpokenPrefixes(stripInlineMarkdown(extracted));
}

export function deriveChatTaskTitle(
  chat: ChatSummary,
  roleName: string | undefined,
  firstUserMessage: string | undefined
): string {
  const current = chat.title.trim();
  const roleDefault = roleName?.trim() ?? '';
  if (!isDefaultChatTitle(chat, roleName)) return current;
  if (firstUserMessage !== undefined) {
    const extracted = extractBodyText(firstUserMessage);
    const cleaned = stripSpokenPrefixes(stripInlineMarkdown(extracted));
    if (cleaned !== '') return formatChatTaskTitle(extracted, cleaned, 34);
    return roleDefault !== '' ? `新对话 · ${roleDefault}` : '新对话';
  }
  return current === '' ? '未命名任务' : current;
}

/** True only after the first-message probe confirmed the chat has no message. */
export function isConfirmedEmptyDraft(
  chat: ChatSummary,
  roleName: string | undefined,
  firstUserMessage: string | undefined
): boolean {
  return isDefaultChatTitle(chat, roleName) && firstUserMessage === '';
}

export function chatStatusLabel(chat: ChatSummary): string {
  if (chat.currentExecutionState === 'failed') return '失败';
  if (chat.currentExecutionState === 'unknown') return '结果未确认';
  if (chat.currentExecutionState === 'preparing') return '准备中';
  if (chat.currentExecutionState === 'waiting') return '等待执行';
  if (chat.currentExecutionState === 'running') return '运行中';
  if (chat.queuePaused) return '队列暂停';
  if (chat.currentExecutionState === 'succeeded') return '已完成';
  if (chat.currentExecutionState === 'interrupted') return '已停止';
  return '空闲';
}

export function chatNeedsWorkspaceSummary(
  chat: ChatSummary,
  summary: ChatWorkspaceSummary | undefined,
  inFlightDirectory?: string
): boolean {
  if (chat.status !== 'active' || chat.directory === undefined) return false;
  if (summary?.workspaceDirectory === chat.directory) return false;
  if (inFlightDirectory === chat.directory) return false;
  return true;
}

export function chatBranchLabel(
  chat: ChatSummary,
  workspace: ChatWorkspaceSummary | undefined
): string | null {
  const matched = workspaceForChat(chat, workspace);
  if (matched?.git === null || matched?.git === undefined) return null;
  const branch = matched.git.branch;
  if (branch !== null && branch !== '') return branch;
  if (matched.git.detached && matched.git.headShortSha !== null) {
    return `HEAD@${matched.git.headShortSha}`;
  }
  return null;
}

export function chatIsWorktree(
  chat: ChatSummary,
  workspace: ChatWorkspaceSummary | undefined
): boolean {
  return workspaceForChat(chat, workspace)?.git?.isWorktree === true;
}
