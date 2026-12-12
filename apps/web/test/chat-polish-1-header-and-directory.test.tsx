// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatHeaderBar } from '../src/features/chat/ChatHeaderBar.js';
import { clearLocalAppsCacheForTest } from '../src/features/chat/OpenInAppButton.js';
import { extractTodoSummaryFromRecords } from '../src/features/chat/todoSummary.js';
import type {
  ChatSummary,
  ChatWorkspaceSummary,
  RoleSummary,
  RuntimeInstallation
} from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  getLocalApps: vi.fn(),
  pickSystemPath: vi.fn(),
  pinChat: vi.fn(),
  browseWorkspaceDirectories: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      ...api
    }
  };
});

const at = '2026-12-11T00:00:00.000Z';
const chat: ChatSummary = {
  chatId: '11111111-1111-4111-8111-111111111111',
  roleId: '22222222-2222-4222-8222-222222222222',
  title: 'Polish 顶栏',
  directory: '/repo/polish',
  status: 'active',
  queuePaused: false,
  settings: {},
  revision: 3,
  createdAt: at,
  updatedAt: at
};
const role: RoleSummary = {
  roleId: chat.roleId,
  name: '开发助手',
  description: '',
  instructions: '',
  revision: 1,
  createdAt: at,
  updatedAt: at,
  archived: false,
  resources: [],
  missing: [],
  runnable: true
};
const runtime = {
  runtimeId: '33333333-3333-4333-8333-333333333333',
  kind: 'opencode',
  executablePath: '/bin/opencode',
  version: '1',
  capabilities: {},
  registeredAt: at
} as RuntimeInstallation;
const workspace: ChatWorkspaceSummary = {
  chatId: chat.chatId,
  status: 'ready',
  workspaceDirectory: '/repo/polish',
  directoryName: 'polish',
  projectContextAuthorized: true,
  isGitRepo: true,
  git: {
    isGitRepo: true,
    branch: 'main',
    detached: false,
    headShortSha: 'abc1234',
    ahead: 0,
    behind: 0,
    worktreeRoot: '/repo/polish',
    repoRoot: '/repo/polish',
    isWorktree: false,
    statusAvailable: true,
    dirtySummary: { modified: 2, added: 1, deleted: 0, renamed: 0, untracked: 0, conflicted: 0 },
    changedFiles: [],
    changedFilesTruncated: false
  }
} as ChatWorkspaceSummary;

beforeEach(() => {
  clearLocalAppsCacheForTest();
  for (const mock of Object.values(api)) mock.mockReset();
  api.getLocalApps.mockResolvedValue({
    apps: [
      { id: 'cursor', name: 'Cursor', kind: 'editor', available: true, supportsLine: true }
    ]
  });
  api.pinChat.mockResolvedValue({ ...chat, pinnedAt: at, revision: 4 });
  api.browseWorkspaceDirectories.mockResolvedValue({
    authorized: true,
    currentPath: '/repo/polish',
    parentPath: '/repo',
    roots: [{ path: '/repo/polish', name: 'polish' }],
    directories: [],
    quickLocations: []
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function baseProps() {
  return {
    chat,
    role,
    headerRuntime: runtime,
    projectLabel: 'polish',
    workspaceSummary: workspace,
    workspaceDrawerOpen: false,
    workspaceTab: 'tree' as const,
    workspaceFilePreviewOpen: false,
    latestTurnDiff: null,
    turnDiffReview: null,
    gitDirtyCount: 3,
    workspaceToggleRef: { current: null },
    onToggleWorkspaceFiles: vi.fn(),
    onOpenWorkspaceTab: vi.fn(),
    onToggleTurnDiff: vi.fn(),
    directorySuggestions: [
      { path: '/repo/next', label: 'next', authorized: true, isCurrent: false }
    ],
    directorySuggestionsState: 'ready' as const,
    dirSwitchBlockedReason: null,
    onRequestDirectorySuggestions: vi.fn(),
    onSelectDirectory: vi.fn(async () => true),
    directoryBusy: false,
    rightRailVisible: false,
    onStartNewChat: vi.fn(),
    menuOpen: false,
    menuRef: { current: null },
    menuTriggerRef: { current: null },
    onMenuOpenChange: vi.fn(),
    onMenuKeyDown: vi.fn(),
    onOpenRolePicker: vi.fn(),
    roleSwitchBlocked: false,
    settingsOpen: false,
    onOpenTrajectory: vi.fn(),
    unknown: false,
    onReconcile: vi.fn(),
    onArchive: vi.fn(),
    onExportMarkdown: vi.fn(),
    onStartNewChatInDirectory: vi.fn(),
    onChatChanged: vi.fn(),
    onError: vi.fn()
  };
}

describe('CHAT-POLISH-1 header contract', () => {
  it('moves the directory picker into the breadcrumb and switches directly', async () => {
    const user = userEvent.setup();
    const props = baseProps();
    render(<ChatHeaderBar {...props} />);
    const trigger = screen.getByRole('button', { name: '切换工作区目录' });
    expect(trigger).toHaveTextContent('polish');
    expect(document.querySelector('.chat-header__dir-anchor')).toBeNull();

    await user.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: '选择工作区目录' });
    await user.click(within(dialog).getByRole('button', { name: /next/ }));
    await waitFor(() =>
      expect(props.onSelectDirectory).toHaveBeenCalledWith('/repo/next')
    );
    expect(screen.queryByRole('dialog', { name: '选择工作区目录' })).toBeNull();
  });

  it('exposes one-click pin, a deduplicated menu and a clear editor icon', async () => {
    const user = userEvent.setup();
    const props = baseProps();
    const view = render(<ChatHeaderBar {...props} />);
    await user.click(screen.getByRole('button', { name: '置顶对话' }));
    await waitFor(() => expect(api.pinChat).toHaveBeenCalledWith(chat.chatId, true));

    view.rerender(<ChatHeaderBar {...props} menuOpen />);
    const menu = screen.getByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: '导出对话为 Markdown' })).toBeVisible();
    expect(within(menu).getByRole('menuitem', { name: '在此目录新建对话' })).toBeVisible();
    expect(within(menu).getByRole('menuitem', { name: '查看原始执行轨迹' })).toBeVisible();
    expect(within(menu).getByRole('menuitem', { name: '归档聊天' })).toBeVisible();
    expect(within(menu).queryByRole('menuitem', { name: '重命名' })).toBeNull();
    expect(within(menu).queryByRole('menuitem', { name: '更换智能体' })).toBeNull();
    expect(within(menu).queryByRole('menuitem', { name: /置顶/ })).toBeNull();

    // WSF-02: top header bar removes redundant runtime brand icon and open-in-app button (relocated to workspace drawer)
    expect(document.querySelector('.chat-header__brand')).toBeNull();
    expect(document.querySelector('.open-in-app--header')).toBeNull();
    expect(screen.queryByRole('button', { name: '在 Cursor 打开' })).toBeNull();
  });

  it('hides the duplicated workspace button while the right mini rail is visible', () => {
    const props = baseProps();
    const { rerender } = render(<ChatHeaderBar {...props} />);
    expect(screen.queryByRole('button', { name: '工作区文件' })).not.toBeNull();
    rerender(<ChatHeaderBar {...props} rightRailVisible />);
    expect(screen.queryByRole('button', { name: '工作区文件' })).toBeNull();
  });
});


describe('CHAT-POLISH-1 frontend todo tracker', () => {
  it('correlates split tool input deltas and ignores terminal markdown override', () => {
    const payload = JSON.stringify({
      todos: [
        { content: '读取配置', status: 'completed' },
        { content: '实现导出', status: 'in_progress', activeForm: '正在实现导出' }
      ]
    });
    const summary = extractTodoSummaryFromRecords(
      [
        { kind: 'tool.start', data: { toolCallId: 'todo-1', name: 'todowrite', input: '' } },
        {
          kind: 'tool.update',
          data: { toolCallId: 'todo-1', inputDelta: payload.slice(0, 12) }
        },
        {
          kind: 'tool.update',
          data: { toolCallId: 'todo-1', inputDelta: payload.slice(12) }
        }
      ],
      '2026-12-11T00:00:00.000Z'
    );
    expect(summary).toMatchObject({
      total: 2,
      completed: 1,
      inProgress: 1,
      activeText: '正在实现导出',
      source: 'tool'
    });
  });
});
