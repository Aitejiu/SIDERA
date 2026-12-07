// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatDraftHero } from '../src/features/chat/ChatDraftHero.js';
import { WorkbenchSidebar } from '../src/app/WorkbenchSidebar.js';
import { CommandPalette } from '../src/shared/ui/CommandPalette.js';
import { InlineTitleInput } from '../src/shared/ui/InlineTitleInput.js';
import { matchesPinyin } from '../src/shared/ui/pinyinMatch.js';
import { clearChatDraft } from '../src/features/chat/draft.js';
import type {
  ChatSummary,
  ChatWorkspaceSummary,
  RoleSummary
} from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  listChats: vi.fn(),
  listRoles: vi.fn(),
  listRuntimeConfigs: vi.fn(),
  listRuntimes: vi.fn(),
  listRuntimesWithPreferences: vi.fn(),
  listCredentials: vi.fn(),
  listResources: vi.fn(),
  getRole: vi.fn(),
  createChat: vi.fn(),
  submitInput: vi.fn(),
  updateSettings: vi.fn(),
  uploadAttachment: vi.fn(),
  browseWorkspaceDirectories: vi.fn(),
  archiveChat: vi.fn(),
  pinChat: vi.fn(),
  renameChat: vi.fn(),
  stop: vi.fn(),
  unarchiveChat: vi.fn(),
  deleteChat: vi.fn(),
  getChat: vi.fn(),
  getChatWorkspace: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: { ...actual.chatApi, ...api }
  };
});

const { App } = await import('../src/App.js');

const ROLE_A: RoleSummary = {
  roleId: '11111111-1111-4111-8111-111111111111',
  name: '日常助手',
  description: '负责日常问答与写作',
  instructions: '',
  revision: 1,
  createdAt: '2026-12-08T00:00:00.000Z',
  updatedAt: '2026-12-08T00:00:00.000Z',
  archived: false,
  resources: [],
  missing: [],
  runnable: true
};

const ROLE_B: RoleSummary = {
  ...ROLE_A,
  roleId: '22222222-2222-4222-8222-222222222222',
  name: '架构审校员',
  description: '负责架构与代码审查'
};

function chat(overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    chatId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    roleId: ROLE_A.roleId,
    title: '日常任务',
    directory: '/repo/sidera',
    status: 'active',
    queuePaused: false,
    settings: {},
    revision: 3,
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T01:00:00.000Z',
    ...overrides
  };
}

function workspace(chatSummary: ChatSummary, isWorktree: boolean): ChatWorkspaceSummary {
  return {
    chatId: chatSummary.chatId,
    workspaceDirectory: chatSummary.directory ?? '/repo/sidera',
    observedAt: '2026-12-08T01:00:00.000Z',
    git: {
      isGitRepo: true,
      branch: isWorktree ? 'feat/subtask' : 'main',
      detached: false,
      headShortSha: 'abc1234',
      ahead: 0,
      behind: 0,
      worktreeRoot: chatSummary.directory ?? '/repo/sidera',
      repoRoot: '/repo/sidera',
      isWorktree,
      statusAvailable: true,
      dirtySummary: { modified: 0, added: 0, deleted: 0, renamed: 0, untracked: 0, conflicted: 0 },
      changedFiles: [],
      changedFilesTruncated: false
    }
  } as ChatWorkspaceSummary;
}

beforeEach(() => {
  window.history.replaceState({}, '', '/chats');
  window.sessionStorage.clear();
  clearChatDraft('__new__');
  api.listChats.mockResolvedValue([]);
  api.listRoles.mockResolvedValue([ROLE_A, ROLE_B]);
  api.listRuntimeConfigs.mockResolvedValue([]);
  api.listRuntimes.mockResolvedValue([]);
  api.listRuntimesWithPreferences.mockResolvedValue({ installations: [], preferences: {} });
  api.listCredentials.mockResolvedValue([]);
  api.listResources.mockResolvedValue([]);
  api.getChatWorkspace.mockResolvedValue(undefined as never);
  api.getRole.mockImplementation(async (roleId: string) =>
    roleId === ROLE_B.roleId ? ROLE_B : ROLE_A
  );
});

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  vi.clearAllMocks();
});

describe('CHAT-M1 pinyin matching', () => {
  it('matches full pinyin, initials, hybrid prefixes and ordinary substrings', () => {
    expect(matchesPinyin('日常对话', 'richang')).toBe(true);
    expect(matchesPinyin('日常对话', 'rcdh')).toBe(true);
    expect(matchesPinyin('日常对话', 'ricd')).toBe(true);
    expect(matchesPinyin('日常对话', '对话')).toBe(true);
    expect(matchesPinyin('架构审校员', 'jiagou')).toBe(true);
    expect(matchesPinyin('架构审校员', 'jgsxy')).toBe(true);
    expect(matchesPinyin('日常对话', 'zzz')).toBe(false);
  });
});

describe('CHAT-M1 zero-persistence draft hero', () => {
  it('keeps the "__new__" draft across role and directory changes with zero chat creation', async () => {
    const user = userEvent.setup();
    api.browseWorkspaceDirectories.mockImplementation(async (dirPath?: string) =>
      dirPath === '/repo/sidera'
        ? {
            authorized: true,
            currentPath: '/repo/sidera',
            parentPath: '/repo',
            roots: [{ name: 'repo', path: '/repo' }],
            directories: []
          }
        : {
            authorized: true,
            currentPath: '/repo',
            parentPath: '/',
            roots: [{ name: 'repo', path: '/repo' }],
            directories: [{ name: 'sidera', path: '/repo/sidera' }]
          }
    );
    render(
      <ChatDraftHero
        roles={[ROLE_A, ROLE_B]}
        loading={false}
        error={null}
        onCreated={vi.fn()}
        onCancel={vi.fn()}
      />
    );

    const composer = screen.getByRole('textbox', { name: '给 日常助手 发消息' });
    await user.type(composer, '保留这段草稿');
    await user.click(screen.getByRole('button', { name: '切换智能体' }));
    await user.click(screen.getByRole('option', { name: /架构审校员/ }));
    expect(screen.getByRole('textbox', { name: '给 架构审校员 发消息' })).toHaveValue(
      '保留这段草稿'
    );

    await user.click(screen.getByRole('button', { name: '选择工作区目录' }));
    const dialog = await screen.findByRole('dialog', { name: '工作区目录选择' });
    await user.click(within(dialog).getByRole('button', { name: 'sidera' }));
    await waitFor(() => expect(within(dialog).getByText('/repo/sidera')).toBeVisible());
    await user.click(within(dialog).getByRole('button', { name: '选定此目录' }));
    expect(screen.getByRole('textbox', { name: '给 架构审校员 发消息' })).toHaveValue(
      '保留这段草稿'
    );
    expect(api.createChat).not.toHaveBeenCalled();
  });

  it('fills the composer from an opening prompt and creates the chat only on the first send', async () => {
    const user = userEvent.setup();
    const created = chat({ roleId: ROLE_A.roleId, title: '梳理仓库架构与核心模块' });
    api.createChat.mockResolvedValue(created);
    api.submitInput.mockImplementation(async (chatId: string, input: { inputId: string }) => ({
      inputId: input.inputId,
      chatId,
      status: 'accepted'
    }));
    const onCreated = vi.fn();
    render(
      <ChatDraftHero
        roles={[ROLE_A]}
        initialDirectory="/repo/sidera"
        loading={false}
        error={null}
        onCreated={onCreated}
        onCancel={vi.fn()}
      />
    );

    await user.click(screen.getByRole('button', { name: /梳理仓库架构与核心模块/ }));
    const composer = screen.getByRole('textbox', { name: '给 日常助手 发消息' });
    expect(composer).toHaveValue('梳理仓库架构与核心模块');
    expect(api.createChat).not.toHaveBeenCalled();

    await user.type(composer, '{Enter}');
    await waitFor(() =>
      expect(api.createChat).toHaveBeenCalledWith({
        roleId: ROLE_A.roleId,
        title: '梳理仓库架构与核心模块',
        directory: '/repo/sidera'
      })
    );
    expect(api.submitInput).toHaveBeenCalledWith(
      created.chatId,
      expect.objectContaining({
        kind: 'message',
        text: '梳理仓库架构与核心模块'
      })
    );
    expect(onCreated).toHaveBeenCalledWith(created);
  });

  it('recognizes /chats/new as a draft route and never requests GET /api/chats/new', async () => {
    window.history.replaceState({}, '', `/chats/new?roleId=${ROLE_B.roleId}`);
    api.getChat.mockRejectedValue(new Error('GET /api/chats/new must never be requested'));
    render(<App />);
    expect(await screen.findByRole('heading', { name: '架构审校员' })).toBeVisible();
    expect(api.createChat).not.toHaveBeenCalled();
    expect(api.getChat).not.toHaveBeenCalledWith('new');
    expect(window.location.pathname).toBe('/chats/new');
  });
});

describe('CHAT-M1 sidebar triage and lineage', () => {
  it('exposes hover pin/rename/stop/archive actions and inline IME-safe rename', async () => {
    const user = userEvent.setup();
    const running = chat({
      chatId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      title: '运行中的会话',
      currentExecutionState: 'running'
    });
    const idle = chat({
      chatId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      title: '空闲的会话'
    });
    const onPinChat = vi.fn();
    const onRenameChat = vi.fn();
    const onStopChat = vi.fn();
    const onArchiveChat = vi.fn();
    render(
      <WorkbenchSidebar
        active="chats"
        chats={[running, idle]}
        roles={[ROLE_A]}
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
        onSelectChat={vi.fn()}
        onPinChat={onPinChat}
        onRenameChat={onRenameChat}
        onStopChat={onStopChat}
        onArchiveChat={onArchiveChat}
      />
    );

    await user.click(screen.getByRole('button', { name: '置顶 运行中的会话' }));
    expect(onPinChat).toHaveBeenCalledWith(running);
    await user.click(screen.getByRole('button', { name: '停止 运行中的会话' }));
    expect(onStopChat).toHaveBeenCalledWith(running);
    await user.click(screen.getByRole('button', { name: '归档 空闲的会话' }));
    expect(onArchiveChat).toHaveBeenCalledWith(idle);

    await user.click(screen.getByRole('button', { name: '重命名 空闲的会话' }));
    const input = screen.getByRole('textbox', { name: '重命名 空闲的会话' });
    await user.clear(input);
    await user.type(input, '新的任务名{Enter}');
    expect(onRenameChat).toHaveBeenCalledWith(idle.chatId, '新的任务名');
  });

  it('renders the archived recycle bin with restore and two-step permanent delete', async () => {
    const user = userEvent.setup();
    const archived = chat({
      chatId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      title: '已归档的会话',
      status: 'archived'
    });
    const onUnarchiveChat = vi.fn();
    const onDeleteChat = vi.fn();
    const onShowArchivedChange = vi.fn();
    render(
      <WorkbenchSidebar
        active="chats"
        chats={[]}
        archivedChats={[archived]}
        roles={[ROLE_A]}
        showArchived
        onShowArchivedChange={onShowArchivedChange}
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
        onSelectChat={vi.fn()}
        onUnarchiveChat={onUnarchiveChat}
        onDeleteChat={onDeleteChat}
      />
    );

    await user.click(screen.getByRole('button', { name: '恢复 已归档的会话' }));
    expect(onUnarchiveChat).toHaveBeenCalledWith(archived);
    await user.click(screen.getByRole('button', { name: '彻底删除 已归档的会话' }));
    expect(screen.getByRole('button', { name: '确认彻底删除' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: '确认彻底删除' }));
    expect(onDeleteChat).toHaveBeenCalledWith(archived);
  });

  it('nests child tasks under the same repo root and collapses them with a guide line', async () => {
    const user = userEvent.setup();
    const parent = chat({ chatId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', title: '父会话' });
    const child = chat({
      chatId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      title: 'Worktree 子任务',
      parentChatId: parent.chatId,
      directory: '/repo/sidera-worktree'
    });
    const { container } = render(
      <WorkbenchSidebar
        active="chats"
        chats={[parent, child]}
        roles={[ROLE_A]}
        workspaceByChatId={{
          [parent.chatId]: workspace(parent, false),
          [child.chatId]: workspace(child, true)
        }}
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
        onSelectChat={vi.fn()}
      />
    );

    expect(container.querySelector('.workbench-row-wrap.is-child')).not.toBeNull();
    expect(screen.getByText('└─')).toBeVisible();
    expect(screen.getByText('Worktree 子任务')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '收起 父会话 的子任务' }));
    expect(screen.queryByText('Worktree 子任务')).not.toBeInTheDocument();
  });

  it('shows an unread blue dot and offers manual mark-as-unread from the context menu', async () => {
    const user = userEvent.setup();
    const target = chat({ chatId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', title: '未读会话' });
    const onMarkUnread = vi.fn();
    render(
      <WorkbenchSidebar
        active="chats"
        chats={[target]}
        roles={[ROLE_A]}
        unreadChatIds={new Set([target.chatId])}
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
        onSelectChat={vi.fn()}
        onMarkUnread={onMarkUnread}
      />
    );

    expect(screen.getByLabelText('未读')).toBeVisible();
    fireEvent.contextMenu(screen.getByText('未读会话'));
    const menu = screen.getByRole('menu', { name: '未读会话 的会话操作' });
    const unreadItem = within(menu).getByRole('menuitem', { name: /标为未读/ });
    expect(unreadItem).toHaveAttribute('aria-disabled', 'true');
    expect(onMarkUnread).not.toHaveBeenCalled();
  });

  it('archives the current chat and advances to the neighbouring active chat', async () => {
    const first = chat({
      chatId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      title: '第一个会话'
    });
    const second = chat({
      chatId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      title: '第二个会话',
      updatedAt: '2026-12-08T02:00:00.000Z'
    });
    api.listChats.mockResolvedValue([second, first]);
    api.getChat.mockImplementation(async (chatId: string) =>
      chatId === first.chatId ? first : second
    );
    api.archiveChat.mockResolvedValue({ ...first, status: 'archived', revision: 4 });
    window.history.replaceState({}, '', `/chats/${first.chatId}`);
    const user = userEvent.setup();
    render(<App />);

    await screen.findAllByText('第一个会话');
    await screen.findByRole('button', { name: '归档 第一个会话' });
    await user.click(screen.getByRole('button', { name: '归档 第一个会话' }));
    await waitFor(() =>
      expect(api.archiveChat).toHaveBeenCalledWith(first.chatId, first.revision)
    );
    await waitFor(() =>
      expect(window.location.pathname).toBe(`/chats/${second.chatId}`)
    );
  });
});

describe('CHAT-M1 inline title IME guard', () => {
  it('never submits or cancels while an IME composition is active', () => {
    const onSubmit = vi.fn();
    const onCancel = vi.fn();
    render(
      <InlineTitleInput
        initialValue="原标题"
        ariaLabel="重命名测试"
        onSubmit={onSubmit}
        onCancel={onCancel}
      />
    );
    const input = screen.getByRole('textbox', { name: '重命名测试' });
    fireEvent.change(input, { target: { value: '组合态标题' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true, keyCode: 229 });
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
    expect(onCancel).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledWith('组合态标题');
  });
});

describe('CHAT-M1 command palette', () => {
  it('filters by pinyin, navigates with the keyboard and restores focus on close', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onSelectChat = vi.fn();
    const trigger = document.createElement('button');
    trigger.textContent = 'trigger';
    document.body.appendChild(trigger);
    trigger.focus();
    const target = chat({ title: '日常任务' });
    const { rerender } = render(
      <CommandPalette
        open
        chats={[target]}
        roles={[ROLE_A]}
        theme="light"
        onClose={onClose}
        onSelectChat={onSelectChat}
        onNewChatWithRole={vi.fn()}
        onNewChat={vi.fn()}
        onNewChatInDirectory={vi.fn()}
        onOpenArchived={vi.fn()}
        onToggleSidebar={vi.fn()}
        onToggleTheme={vi.fn()}
      />
    );

    const search = screen.getByRole('textbox', { name: '搜索会话、智能体或动作' });
    await user.type(search, 'rcrw');
    expect(screen.getByRole('option', { name: /日常任务/ })).toBeVisible();
    await user.keyboard('{ArrowDown}{ArrowUp}{Enter}');
    expect(onSelectChat).toHaveBeenCalledWith(target);

    rerender(
      <CommandPalette
        open
        chats={[target]}
        roles={[ROLE_A]}
        theme="light"
        onClose={onClose}
        onSelectChat={onSelectChat}
        onNewChatWithRole={vi.fn()}
        onNewChat={vi.fn()}
        onNewChatInDirectory={vi.fn()}
        onOpenArchived={vi.fn()}
        onToggleSidebar={vi.fn()}
        onToggleTheme={vi.fn()}
      />
    );
    fireEvent.keyDown(screen.getByRole('dialog', { name: '快速跳转' }), { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
    rerender(
      <CommandPalette
        open={false}
        chats={[target]}
        roles={[ROLE_A]}
        theme="light"
        onClose={onClose}
        onSelectChat={onSelectChat}
        onNewChatWithRole={vi.fn()}
        onNewChat={vi.fn()}
        onNewChatInDirectory={vi.fn()}
        onOpenArchived={vi.fn()}
        onToggleSidebar={vi.fn()}
        onToggleTheme={vi.fn()}
      />
    );
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });
});
