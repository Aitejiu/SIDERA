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

function truncateTaskTitle(value: string, max = 34): string {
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

/** Cleans a first user message into a short, human task title. */
export function cleanChatTaskTitle(raw: string): string {
  const bodyLines: string[] = [];
  let started = false;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.replace(SKILL_PREFIX, '');
    if (!started) {
      if (line.trim() === '') continue;
      if (QUOTE_PREFIX.test(line)) continue;
      if (MENTION_ONLY.test(line)) continue;
      started = true;
    }
    bodyLines.push(line);
  }
  let text = bodyLines.join(' ').replace(/\s+/g, ' ').trim();
  text = text.replace(/^!\s*/, '').replace(/^\/cd\b\s*/i, '');
  while (SKILL_PREFIX.test(text)) text = text.replace(SKILL_PREFIX, '');
  return trimTaskPunctuation(text);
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
    const cleaned = cleanChatTaskTitle(firstUserMessage);
    if (cleaned !== '') return truncateTaskTitle(cleaned);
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
