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
  '未命名聊天'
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
  if (path === null) return '临时对话';
  const trimmed = path.replace(/[\\/]+$/, '');
  if (trimmed === '') return '/';
  const sepIndex = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return sepIndex >= 0 ? trimmed.slice(sepIndex + 1) : trimmed;
}

export function deriveChatTaskTitle(
  chat: ChatSummary,
  roleName: string | undefined,
  firstUserMessage: string | undefined
): string {
  const current = chat.title.trim();
  const roleDefault = roleName?.trim() ?? '';
  const looksDefault =
    DEFAULT_TITLES.has(current) || (roleDefault !== '' && current === roleDefault);
  if (!looksDefault) return current;
  const message = firstUserMessage?.replace(/\s+/g, ' ').trim() ?? '';
  if (message === '') return current === '' ? '未命名任务' : current;
  return message.slice(0, 28);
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
