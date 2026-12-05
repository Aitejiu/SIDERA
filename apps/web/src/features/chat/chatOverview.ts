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

export function chatProjectPath(
  chat: ChatSummary,
  workspace?: ChatWorkspaceSummary
): string | null {
  const repoRoot = workspace?.git?.repoRoot;
  if (typeof repoRoot === 'string' && repoRoot !== '') return repoRoot;
  if (typeof workspace?.workspaceDirectory === 'string' && workspace.workspaceDirectory !== '') {
    return workspace.workspaceDirectory;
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

export function chatBranchLabel(
  workspace: ChatWorkspaceSummary | undefined
): string | null {
  if (workspace?.git === null || workspace?.git === undefined) return null;
  const branch = workspace.git.branch;
  if (branch !== null && branch !== '') return branch;
  if (workspace.git.detached && workspace.git.headShortSha !== null) {
    return `HEAD@${workspace.git.headShortSha}`;
  }
  return null;
}

export function chatIsWorktree(workspace: ChatWorkspaceSummary | undefined): boolean {
  return workspace?.git?.isWorktree === true;
}
