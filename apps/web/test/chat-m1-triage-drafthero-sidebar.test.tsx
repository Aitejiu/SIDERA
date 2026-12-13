// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatDraftHero } from '../src/features/chat/ChatDraftHero.js';
import { WorkbenchSidebar } from '../src/app/WorkbenchSidebar.js';
import { CommandPalette } from '../src/shared/ui/CommandPalette.js';
import { InlineTitleInput } from '../src/shared/ui/InlineTitleInput.js';
import { matchesPinyin, pinyinDictionarySize } from '../src/shared/ui/pinyinMatch.js';
import { PINYIN_POLYPHONES, PINYIN_SYLLABLE_CHARS } from '../src/shared/ui/pinyinDict.js';
import { pushOverlay, removeOverlay } from '../src/shared/ui/overlayStack.js';
import {
  clearChatDraft,
  loadChatDraft,
  saveNewChatDraftMeta,
  updateChatDraft
} from '../src/features/chat/draft.js';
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

const attachmentState = vi.hoisted(() => ({
  blob: undefined as Blob | undefined
}));

vi.mock('../src/features/chat/attachmentStorage.js', () => ({
  getAttachmentBlob: vi.fn(async () => attachmentState.blob),
  putAttachmentBlob: vi.fn(async () => true),
  deleteAttachmentBlob: vi.fn(async () => undefined)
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

  it('covers GB2312 common characters and the black-box role names', () => {
    expect(pinyinDictionarySize()).toBeGreaterThanOrEqual(3700);
    for (const query of ['daimashencha', 'daimashenchaguan', 'dmscg', 'daimasc']) {
      expect(matchesPinyin('代码审查官', query)).toBe(true);
    }
    expect(matchesPinyin('架构设计师', 'jgsjs')).toBe(true);
    expect(matchesPinyin('性能优化专家', 'xnyhzj')).toBe(true);
    expect(matchesPinyin('重构与调试', 'cgytiaoshi')).toBe(true);
    expect(matchesPinyin('重构与调试', 'zgyds')).toBe(true);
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
    await user.click(screen.getByRole('button', { name: '切换当前智能体' }));
    await user.click(screen.getByRole('option', { name: /架构审校员/ }));
    expect(screen.getByRole('textbox', { name: '给 架构审校员 发消息' })).toHaveValue(
      '保留这段草稿'
    );

    await user.click(screen.getByRole('button', { name: '选择工作区目录' }));
    const dialog = await screen.findByRole('dialog', { name: '选择工作区目录' });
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

    fireEvent.contextMenu(screen.getByText('运行中的会话'));
    await user.click(screen.getByRole('menuitem', { name: '置顶' }));
    expect(onPinChat).toHaveBeenCalledWith(running);
    fireEvent.contextMenu(screen.getByText('运行中的会话'));
    await user.click(screen.getByRole('menuitem', { name: '停止运行' }));
    expect(onStopChat).toHaveBeenCalledWith(running);
    fireEvent.contextMenu(screen.getByText('空闲的会话'));
    await user.click(screen.getByRole('menuitem', { name: '归档' }));
    expect(onArchiveChat).toHaveBeenCalledWith(idle);

    fireEvent.contextMenu(screen.getByText('空闲的会话'));
    await user.click(screen.getByRole('menuitem', { name: '重命名对话' }));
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

    const sidebar = await screen.findByRole('complementary', { name: '对话与智能体列表' });
    const firstRow = await within(sidebar).findByText('第一个会话');
    fireEvent.contextMenu(firstRow);
    await user.click(screen.getByRole('menuitem', { name: '归档' }));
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

describe('CHAT-M1 R2 repairs', () => {
  it('does not bounce a manually selected role back to initialRoleId and keeps the draft', async () => {
    const user = userEvent.setup();
    render(
      <ChatDraftHero
        roles={[ROLE_A, ROLE_B]}
        initialRoleId={ROLE_A.roleId}
        loading={false}
        error={null}
        onCreated={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    const composer = screen.getByRole('textbox', { name: '给 日常助手 发消息' });
    await user.type(composer, '切换角色也要保留');
    await user.click(screen.getByRole('button', { name: '切换当前智能体' }));
    await user.click(screen.getByRole('option', { name: /架构审校员/ }));
    expect(screen.getByRole('textbox', { name: '给 架构审校员 发消息' })).toHaveValue(
      '切换角色也要保留'
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.getByRole('heading', { name: '架构审校员' })).toBeVisible();
    expect(screen.getByRole('textbox', { name: '给 架构审校员 发消息' })).toHaveValue(
      '切换角色也要保留'
    );
  });

  it('syncs initialDirectory changes on an already mounted draft hero', () => {
    const { rerender } = render(
      <ChatDraftHero
        roles={[ROLE_A]}
        initialDirectory="/repo/a"
        loading={false}
        error={null}
        onCreated={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    expect(screen.getByRole('button', { name: /梳理仓库架构与核心模块/ })).toBeVisible();
    rerender(
      <ChatDraftHero
        roles={[ROLE_A]}
        initialDirectory="/repo/b"
        loading={false}
        error={null}
        onCreated={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    expect(screen.getByRole('button', { name: '选择工作区目录' })).toHaveTextContent('b');
    expect(screen.getByRole('button', { name: /梳理仓库架构与核心模块/ })).toBeVisible();
    rerender(
      <ChatDraftHero
        roles={[ROLE_A]}
        loading={false}
        error={null}
        onCreated={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    expect(screen.getByRole('button', { name: /帮我分析这个问题的关键点/ })).toBeVisible();
  });

  it('renders three-level task chains without loss and collapses descendants', async () => {
    const user = userEvent.setup();
    const parent = chat({ chatId: 'a1111111-1111-4111-8111-111111111111', title: '父任务 A' });
    const middle = chat({
      chatId: 'b2222222-2222-4222-8222-222222222222',
      title: '子任务 B',
      parentChatId: parent.chatId
    });
    const leaf = chat({
      chatId: 'c3333333-3333-4333-8333-333333333333',
      title: '孙任务 C',
      parentChatId: middle.chatId
    });
    render(
      <WorkbenchSidebar
        active="chats"
        chats={[parent, middle, leaf]}
        roles={[ROLE_A]}
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
        onSelectChat={vi.fn()}
      />
    );
    expect(screen.getByText('父任务 A')).toBeVisible();
    expect(screen.getByText('子任务 B')).toBeVisible();
    expect(screen.getByText('孙任务 C')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '收起 父任务 A 的子任务' }));
    expect(screen.queryByText('子任务 B')).not.toBeInTheDocument();
    expect(screen.queryByText('孙任务 C')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '展开 父任务 A 的子任务' }));
    expect(screen.getByText('子任务 B')).toBeVisible();
    expect(screen.getByText('孙任务 C')).toBeVisible();
  });

  it('renders cyclic parent references safely without dropping either chat', () => {
    const first = chat({
      chatId: 'a1111111-1111-4111-8111-111111111112',
      title: '环路 A',
      parentChatId: 'b2222222-2222-4222-8222-222222222223'
    });
    const second = chat({
      chatId: 'b2222222-2222-4222-8222-222222222223',
      title: '环路 B',
      parentChatId: first.chatId
    });
    render(
      <WorkbenchSidebar
        active="chats"
        chats={[first, second]}
        roles={[ROLE_A]}
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
        onSelectChat={vi.fn()}
      />
    );
    expect(screen.getByText('环路 A')).toBeVisible();
    expect(screen.getByText('环路 B')).toBeVisible();
  });

  it('does not show an empty active-list state when every chat is pinned and hides empty pinned search groups', async () => {
    const user = userEvent.setup();
    const pinnedA = chat({
      chatId: 'a1111111-1111-4111-8111-111111111113',
      title: '置顶 A',
      pinnedAt: '2026-12-08T00:00:00.000Z'
    });
    const pinnedB = chat({
      chatId: 'b2222222-2222-4222-8222-222222222224',
      title: '置顶 B',
      pinnedAt: '2026-12-08T00:01:00.000Z'
    });
    render(
      <WorkbenchSidebar
        active="chats"
        chats={[pinnedA, pinnedB]}
        roles={[ROLE_A]}
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
        onSelectChat={vi.fn()}
      />
    );
    expect(screen.getByText('置顶 A')).toBeVisible();
    expect(screen.getByText('置顶 B')).toBeVisible();
    expect(screen.queryByText('还没有对话。')).not.toBeInTheDocument();
    const search = screen.getByRole('searchbox', { name: '搜索智能体或对话' });
    await user.type(search, '不存在的关键字');
    expect(screen.queryByText('置顶')).not.toBeInTheDocument();
  });

  it('disables mark-as-unread for the currently viewed chat', async () => {
    const target = chat({
      chatId: 'a1111111-1111-4111-8111-111111111114',
      title: '当前会话'
    });
    render(
      <WorkbenchSidebar
        active="chats"
        chats={[target]}
        roles={[ROLE_A]}
        activeChatId={target.chatId}
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
        onSelectChat={vi.fn()}
        onMarkUnread={vi.fn()}
      />
    );
    fireEvent.contextMenu(screen.getByText('当前会话'));
    const menu = screen.getByRole('menu', { name: '当前会话 的会话操作' });
    const item = within(menu).getByRole('menuitem', { name: /标为未读/ });
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(within(item).getByText('当前正在查看')).toBeVisible();
  });

  it('guards CommandPalette IME Enter and shows project plus worktree branch metadata', () => {
    const child = chat({
      chatId: 'a1111111-1111-4111-8111-111111111115',
      title: 'Worktree 子任务',
      parentChatId: 'b2222222-2222-4222-8222-222222222225',
      directory: '/repo/sidera-worktree'
    });
    const onSelectChat = vi.fn();
    const onClose = vi.fn();
    render(
      <CommandPalette
        open
        chats={[child]}
        roles={[ROLE_A]}
        workspaceByChatId={{ [child.chatId]: workspace(child, true) }}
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
    expect(screen.getByRole('option', { name: /Worktree 子任务/ })).toHaveTextContent(
      'sidera'
    );
    expect(screen.getByRole('option', { name: /Worktree 子任务/ })).toHaveTextContent(
      'feat/subtask'
    );
    const search = screen.getByRole('textbox', { name: '搜索会话、智能体或动作' });
    fireEvent.keyDown(search, { key: 'Enter', isComposing: true, keyCode: 229 });
    expect(onSelectChat).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('returns focus to the context-menu trigger on Escape and skips disabled items', async () => {
    const running = chat({
      chatId: 'a1111111-1111-4111-8111-111111111116',
      title: '运行中菜单会话',
      currentExecutionState: 'running'
    });
    const { container } = render(
      <WorkbenchSidebar
        active="chats"
        chats={[running]}
        roles={[ROLE_A]}
        activeChatId={running.chatId}
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
        onSelectChat={vi.fn()}
        onMarkUnread={vi.fn()}
        onArchiveChat={vi.fn()}
      />
    );
    const rowButton = container.querySelector<HTMLButtonElement>('.workbench-project-row');
    expect(rowButton).not.toBeNull();
    rowButton!.focus();
    fireEvent.contextMenu(screen.getByText('运行中菜单会话'));
    const menu = screen.getByRole('menu', { name: '运行中菜单会话 的会话操作' });
    expect(within(menu).getByRole('menuitem', { name: /归档/ })).toHaveAttribute(
      'aria-disabled',
      'true'
    );
    fireEvent.keyDown(document, { key: 'End' });
    expect(document.querySelector('.workbench-context-menu__item.is-active')).toHaveTextContent(
      '复制会话 ID'
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(rowButton));
  });

  it('blocks chat creation while an attachment is not ready', async () => {
    const user = userEvent.setup();
    updateChatDraft('__new__', '附件草稿', [], 0, [
      {
        clientUploadId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        filename: 'notes.txt',
        contentType: 'text/plain',
        sizeBytes: 5,
        status: 'uploading'
      }
    ]);
    render(
      <ChatDraftHero
        roles={[ROLE_A]}
        loading={false}
        error={null}
        onCreated={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    await user.type(screen.getByRole('textbox', { name: '给 日常助手 发消息' }), '{Enter}');
    expect(api.createChat).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
  });

  it('migrates the draft when submit fails after the chat was created', async () => {
    const user = userEvent.setup();
    const created = chat({
      chatId: 'a1111111-1111-4111-8111-111111111117',
      roleId: ROLE_A.roleId,
      title: '迁移草稿'
    });
    api.createChat.mockResolvedValue(created);
    api.submitInput.mockRejectedValue(new Error('submit offline'));
    const onCreated = vi.fn();
    render(
      <ChatDraftHero
        roles={[ROLE_A]}
        loading={false}
        error={null}
        onCreated={onCreated}
        onCancel={vi.fn()}
      />
    );
    await user.type(
      screen.getByRole('textbox', { name: '给 日常助手 发消息' }),
      '迁移这段文字{Enter}'
    );
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(created, expect.any(String)));
    expect(loadChatDraft(created.chatId).text).toBe('迁移这段文字');
  });

  it('keeps an explicitly opened empty archive view and only auto-returns when the count drops to zero', async () => {
    const onShowArchivedChange = vi.fn();
    const archived = chat({
      chatId: 'a1111111-1111-4111-8111-111111111118',
      title: '最后一条归档',
      status: 'archived'
    });
    const { rerender } = render(
      <WorkbenchSidebar
        active="chats"
        chats={[]}
        archivedChats={[]}
        roles={[ROLE_A]}
        showArchived
        onShowArchivedChange={onShowArchivedChange}
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
        onSelectChat={vi.fn()}
        onUnarchiveChat={vi.fn()}
        onDeleteChat={vi.fn()}
      />
    );
    expect(screen.getByText('还没有归档会话。')).toBeVisible();
    expect(onShowArchivedChange).not.toHaveBeenCalled();
    rerender(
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
        onUnarchiveChat={vi.fn()}
        onDeleteChat={vi.fn()}
      />
    );
    rerender(
      <WorkbenchSidebar
        active="chats"
        chats={[]}
        archivedChats={[]}
        roles={[ROLE_A]}
        showArchived
        onShowArchivedChange={onShowArchivedChange}
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
        onSelectChat={vi.fn()}
        onUnarchiveChat={vi.fn()}
        onDeleteChat={vi.fn()}
      />
    );
    expect(onShowArchivedChange).toHaveBeenCalledWith(false);
  });
});

describe('CHAT-M1 R2 palette focus routing', () => {
  it('does not pull focus back to the trigger after executing a palette item', async () => {
    const user = userEvent.setup();
    const trigger = document.createElement('button');
    trigger.textContent = 'palette trigger';
    document.body.appendChild(trigger);
    trigger.focus();
    const onClose = vi.fn();
    const onSelectChat = vi.fn();
    const target = chat({ title: '焦点目标会话' });
    const props = {
      chats: [target] as const,
      roles: [ROLE_A] as const,
      theme: 'light' as const,
      onClose,
      onSelectChat,
      onNewChatWithRole: vi.fn(),
      onNewChat: vi.fn(),
      onNewChatInDirectory: vi.fn(),
      onOpenArchived: vi.fn(),
      onToggleSidebar: vi.fn(),
      onToggleTheme: vi.fn()
    };
    const { rerender } = render(<CommandPalette open {...props} />);
    await user.click(screen.getByRole('option', { name: /焦点目标会话/ }));
    expect(onSelectChat).toHaveBeenCalledWith(target);
    rerender(<CommandPalette open={false} {...props} />);
    expect(document.activeElement).not.toBe(trigger);
    trigger.remove();
  });
});

describe('CHAT-M1 R2 ready attachment first send', () => {
  it('creates the chat and uploads a ready draft attachment before submitting', async () => {
    const user = userEvent.setup();
    const created = chat({
      chatId: 'a1111111-1111-4111-8111-111111111119',
      roleId: ROLE_A.roleId,
      title: '附件首句'
    });
    const clientUploadId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    attachmentState.blob = new Blob(['hello'], { type: 'text/plain' });
    updateChatDraft('__new__', '附件首句', [], 0, [
      {
        clientUploadId,
        filename: 'notes.txt',
        contentType: 'text/plain',
        sizeBytes: 5,
        status: 'ready'
      }
    ]);
    api.createChat.mockResolvedValue(created);
    api.uploadAttachment.mockResolvedValue({
      chatId: created.chatId,
      clientUploadId,
      attachmentId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      filename: 'notes.txt',
      contentType: 'text/plain',
      sizeBytes: 5,
      sha256: 'unused',
      createdAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:00.000Z'
    });
    api.submitInput.mockImplementation(
      async (chatId: string, input: { inputId: string }) => ({
        inputId: input.inputId,
        chatId,
        status: 'accepted'
      })
    );
    const onCreated = vi.fn();
    render(
      <ChatDraftHero
        roles={[ROLE_A]}
        loading={false}
        error={null}
        onCreated={onCreated}
        onCancel={vi.fn()}
      />
    );
    await user.type(
      screen.getByRole('textbox', { name: '给 日常助手 发消息' }),
      '{Enter}'
    );
    await waitFor(() =>
      expect(api.uploadAttachment).toHaveBeenCalledWith(
        created.chatId,
        expect.objectContaining({ clientUploadId, filename: 'notes.txt' })
      )
    );
    expect(api.submitInput).toHaveBeenCalledWith(
      created.chatId,
      expect.objectContaining({
        kind: 'message',
        text: '附件首句',
        attachmentIds: ['dddddddd-dddd-4ddd-8ddd-dddddddddddd']
      })
    );
    expect(onCreated).toHaveBeenCalledWith(created);
    attachmentState.blob = undefined;
  });
});

describe('CHAT-M1 R2 settings receipt adoption', () => {
  it('uses the ChatSummary returned by updateSettings for the created chat', async () => {
    const user = userEvent.setup();
    const created = chat({
      chatId: 'a1111111-1111-4111-8111-111111111120',
      roleId: ROLE_A.roleId,
      title: '覆盖设置首句',
      revision: 1
    });
    const updated = { ...created, revision: 2 };
    saveNewChatDraftMeta({
      roleId: ROLE_A.roleId,
      model: { providerId: 'openai', modelId: 'gpt-5.2' }
    });
    api.createChat.mockResolvedValue(created);
    api.updateSettings.mockResolvedValue(updated);
    api.submitInput.mockImplementation(
      async (chatId: string, input: { inputId: string }) => ({
        inputId: input.inputId,
        chatId,
        status: 'accepted'
      })
    );
    const onCreated = vi.fn();
    render(
      <ChatDraftHero
        roles={[ROLE_A]}
        loading={false}
        error={null}
        onCreated={onCreated}
        onCancel={vi.fn()}
      />
    );
    await user.type(
      screen.getByRole('textbox', { name: '给 日常助手 发消息' }),
      '覆盖设置首句{Enter}'
    );
    await waitFor(() =>
      expect(api.updateSettings).toHaveBeenCalledWith(
        created.chatId,
        expect.objectContaining({
          expectedRevision: 1,
          model: { providerId: 'openai', modelId: 'gpt-5.2' }
        })
      )
    );
    expect(onCreated).toHaveBeenCalledWith(updated);
  });
});

describe('CHAT-M1 R2 palette document Escape', () => {
  it('closes from a document-level Escape but ignores an IME Escape', () => {
    const onClose = vi.fn();
    render(
      <CommandPalette
        open
        chats={[]}
        roles={[]}
        theme="light"
        onClose={onClose}
        onSelectChat={vi.fn()}
        onNewChatWithRole={vi.fn()}
        onNewChat={vi.fn()}
        onNewChatInDirectory={vi.fn()}
        onOpenArchived={vi.fn()}
        onToggleSidebar={vi.fn()}
        onToggleTheme={vi.fn()}
      />
    );
    fireEvent.keyDown(document, { key: 'Escape', isComposing: true, keyCode: 229 });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('CHAT-M1 R3 initialRoleId reset', () => {
  it('resets the consumed role intent when initialRoleId becomes undefined and re-applies a later explicit role', async () => {
    const user = userEvent.setup();
    const props = {
      roles: [ROLE_A, ROLE_B] as const,
      loading: false,
      error: null,
      onCreated: vi.fn(),
      onCancel: vi.fn()
    };
    const { rerender } = render(
      <ChatDraftHero {...props} initialRoleId={ROLE_A.roleId} />
    );
    await user.click(screen.getByRole('button', { name: '切换当前智能体' }));
    await user.click(screen.getByRole('option', { name: /架构审校员/ }));
    expect(screen.getByRole('heading', { name: '架构审校员' })).toBeVisible();

    rerender(<ChatDraftHero {...props} initialRoleId={undefined} />);
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: '架构审校员' })).toBeVisible()
    );

    rerender(<ChatDraftHero {...props} initialRoleId={ROLE_A.roleId} />);
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: '日常助手' })).toBeVisible()
    );
  });
});

describe('CHAT-M1 QA focus after async roles', () => {
  it('focuses the composer after a delayed role load enables it', async () => {
    const props = {
      loading: true,
      error: null,
      onCreated: vi.fn(),
      onCancel: vi.fn()
    };
    const { rerender } = render(<ChatDraftHero {...props} roles={[]} />);
    expect(screen.getByText('正在读取智能体…')).toBeVisible();
    await new Promise((resolve) => setTimeout(resolve, 60));
    rerender(<ChatDraftHero {...props} loading={false} roles={[ROLE_A]} />);
    const composer = screen.getByRole('textbox', { name: '给 日常助手 发消息' });
    await waitFor(() => expect(document.activeElement).toBe(composer));
  });
});

describe('CHAT-M1 QA unbound directory label', () => {
  it('uses the daily-chat empty label and restores it after clearing the directory', () => {
    const props = {
      roles: [ROLE_A] as const,
      loading: false,
      error: null,
      onCreated: vi.fn(),
      onCancel: vi.fn()
    };
    const { rerender } = render(<ChatDraftHero {...props} />);
    expect(screen.getByRole('button', { name: '选择工作区目录' })).toHaveTextContent(
      '未绑定目录（日常秒聊）'
    );
    rerender(<ChatDraftHero {...props} initialDirectory="/repo/sidera" />);
    expect(screen.getByRole('button', { name: '选择工作区目录' })).toHaveTextContent('sidera');
    rerender(<ChatDraftHero {...props} />);
    expect(screen.getByRole('button', { name: '选择工作区目录' })).toHaveTextContent(
      '未绑定目录（日常秒聊）'
    );
  });
});

describe('CHAT-M1 QA-FIX R2 pinyin invariants', () => {
  it('keeps only real polyphones and rejects long mismatches without exponential backtracking', () => {
    for (const [char, options] of Object.entries(PINYIN_POLYPHONES)) {
      expect(options.length).toBeGreaterThanOrEqual(2);
      expect(new Set(options).size).toBe(options.length);
      expect(char.length).toBe(1);
    }
    for (const chars of Object.values(PINYIN_SYLLABLE_CHARS)) {
      expect(new Set(chars).size).toBe(chars.length);
    }
    const longText =
      '有一个关于原有源码中要用云端运行和处理的重行调长弹校方案与架构设计系统优化讨论记录';
    const query = 'yyggyyyymzyyydyxhclzzzz';
    const started = performance.now();
    expect(matchesPinyin(longText, query)).toBe(false);
    expect(performance.now() - started).toBeLessThan(50);
    expect(matchesPinyin(longText, 'yyggyyyymzyyydyxhcl')).toBe(true);
  });
});

describe('CHAT-M1 QA-FIX R2 external navigation refocus', () => {
  it('refocuses the composer after external directory navigation follows a blur to body', async () => {
    const props = {
      roles: [ROLE_A] as const,
      loading: false,
      error: null,
      onCreated: vi.fn(),
      onCancel: vi.fn()
    };
    const { rerender } = render(<ChatDraftHero {...props} initialDirectory="/repo/a" />);
    const composer = screen.getByRole('textbox', { name: '给 日常助手 发消息' });
    await waitFor(() => expect(document.activeElement).toBe(composer));

    (document.activeElement as HTMLElement | null)?.blur();
    rerender(<ChatDraftHero {...props} initialDirectory={undefined} />);
    await waitFor(() => expect(document.activeElement).toBe(composer));

    (document.activeElement as HTMLElement | null)?.blur();
    rerender(<ChatDraftHero {...props} initialDirectory="/repo/b" />);
    await waitFor(() => expect(document.activeElement).toBe(composer));
  });
});

describe('CHAT-M1 QA-FIX R3 real button focus', () => {
  it('focuses the composer when real focused buttons enter or switch the draft route', async () => {
    const user = userEvent.setup();
    const alpha = chat({
      chatId: 'a1111111-1111-4111-8111-111111111121',
      title: 'Alpha 会话',
      directory: '/repo/alpha'
    });
    const beta = chat({
      chatId: 'b2222222-2222-4222-8222-222222222226',
      title: 'Beta 会话',
      directory: '/repo/beta'
    });
    api.listChats.mockResolvedValue([alpha, beta]);
    window.history.replaceState({}, '', '/chats');
    render(<App />);

    const sidebar = await screen.findByRole('complementary', { name: '对话与智能体列表' });
    const newChatButton = within(sidebar).getByRole('button', { name: '新建对话' });
    newChatButton.focus();
    await user.click(newChatButton);
    const composer = await screen.findByRole('textbox', { name: '给 日常助手 发消息' });
    await waitFor(() => expect(document.activeElement).toBe(composer));

    const sameRouteButton = within(sidebar).getByRole('button', { name: '新建对话' });
    sameRouteButton.focus();
    await user.click(sameRouteButton);
    await waitFor(() => expect(document.activeElement).toBe(composer));

    const betaPlus = within(sidebar).getByRole('button', { name: '在 beta 新建对话' });
    betaPlus.focus();
    await user.click(betaPlus);
    await waitFor(() => expect(document.activeElement).toBe(composer));
    expect(screen.getByRole('button', { name: '选择工作区目录' })).toHaveTextContent('beta');
  });

  it('does not steal focus from an external text input while roles finish loading', async () => {
    const search = document.createElement('input');
    search.setAttribute('aria-label', 'sidebar search');
    document.body.appendChild(search);
    search.focus();
    const props = {
      roles: [] as readonly RoleSummary[],
      loading: true,
      error: null,
      onCreated: vi.fn(),
      onCancel: vi.fn()
    };
    const { rerender } = render(<ChatDraftHero {...props} />);
    expect(screen.getByText('正在读取智能体…')).toBeVisible();
    rerender(<ChatDraftHero {...props} loading={false} roles={[ROLE_A]} />);
    await screen.findByRole('textbox', { name: '给 日常助手 发消息' });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(document.activeElement).toBe(search);
    search.remove();
  });

  it('does not steal focus from an open overlay on a focusNonce bump', async () => {
    const trigger = document.createElement('button');
    trigger.textContent = 'outside overlay trigger';
    document.body.appendChild(trigger);
    trigger.focus();
    const token = Symbol('qa-r3-overlay');
    pushOverlay(token);
    const props = {
      roles: [ROLE_A] as const,
      loading: false,
      error: null,
      onCreated: vi.fn(),
      onCancel: vi.fn()
    };
    const { rerender } = render(<ChatDraftHero {...props} focusNonce={0} />);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(document.activeElement).toBe(trigger);
    rerender(<ChatDraftHero {...props} focusNonce={1} />);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(document.activeElement).toBe(trigger);
    removeOverlay(token);
    trigger.remove();
  });

  it('does not steal focus from a control inside the draft hero', async () => {
    const props = {
      roles: [ROLE_A] as const,
      loading: false,
      error: null,
      onCreated: vi.fn(),
      onCancel: vi.fn()
    };
    const { rerender } = render(<ChatDraftHero {...props} focusNonce={0} />);
    const composer = screen.getByRole('textbox', { name: '给 日常助手 发消息' });
    await waitFor(() => expect(document.activeElement).toBe(composer));
    const roleTrigger = screen.getByRole('button', { name: '切换当前智能体' });
    roleTrigger.focus();
    rerender(<ChatDraftHero {...props} focusNonce={1} />);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(document.activeElement).toBe(roleTrigger);
  });
});
