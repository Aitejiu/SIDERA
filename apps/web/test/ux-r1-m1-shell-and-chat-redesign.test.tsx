// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ChatSummary,
  ChatWorkspaceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeModel
} from '../src/features/chat/types.js';
import {
  chatProjectPath,
  deriveChatTaskTitle,
  isChatAttention,
  isChatRunning,
  projectNameFromPath
} from '../src/features/chat/chatOverview.js';

const api = vi.hoisted(() => ({
  listChats: vi.fn(),
  listRoles: vi.fn(),
  listRuntimeConfigs: vi.fn(),
  listRuntimes: vi.fn(),
  listRuntimesWithPreferences: vi.fn(),
  listCredentials: vi.fn(),
  listResources: vi.fn(),
  discoverRuntimes: vi.fn(),
  getMatches: vi.fn(),
  getChat: vi.fn(),
  listInputs: vi.fn(),
  getRecords: vi.fn(),
  getProjectContext: vi.fn(),
  getDirectorySuggestions: vi.fn(),
  getChatWorkspace: vi.fn(),
  getChatWorkspaceTree: vi.fn(),
  listInteractiveTerminals: vi.fn(),
  updateSettings: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: { ...actual.chatApi, ...api },
    listAllInputs: (chatId: string, signal?: AbortSignal) =>
      api.listInputs(chatId, 0, 200, signal),
    listAllRecords: async (chatId: string, signal?: AbortSignal) => {
      const page = await api.getRecords(chatId, 0, 200, signal);
      return page.records;
    }
  };
});

const { App } = await import('../src/App.js');
const { Sidebar } = await import('../src/app/Sidebar.js');
const { WorkbenchSidebar } = await import('../src/app/WorkbenchSidebar.js');
const { ChatComposer } = await import('../src/features/chat/ChatComposer.js');
const { ChatSettingsDialog } = await import('../src/features/chat/ChatSettingsDialog.js');
const { ChatWorkspace } = await import('../src/features/chat/ChatWorkspace.js');
const { PermissionModeMenu } = await import('../src/features/chat/PermissionModeMenu.js');

const ROLE_ID = '11111111-1111-4111-8111-111111111111';
const CHAT_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_CHAT_ID = '33333333-3333-4333-8333-333333333333';
const WORKTREE = '/Users/local/repos/workbench-feature';
const REPO = '/Users/local/repos/workbench';

const role: RoleSummary = {
  roleId: ROLE_ID,
  name: '产品工程师',
  description: '',
  instructions: '',
  revision: 1,
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:00.000Z',
  archived: false,
  model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
  thinking: { variant: 'max' },
  resources: [],
  missing: [],
  runnable: true
};

function makeChat(overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    chatId: CHAT_ID,
    roleId: ROLE_ID,
    title: '产品工程师',
    directory: WORKTREE,
    status: 'active',
    queuePaused: false,
    settings: {},
    revision: 1,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
    ...overrides
  };
}

function makeWorkspace(chatId: string, directory: string): ChatWorkspaceSummary {
  return {
    chatId,
    status: 'ready',
    workspaceDirectory: directory,
    directoryName: 'workbench-feature',
    projectContextAuthorized: true,
    isGitRepo: true,
    git: {
      branch: 'feat/ux-demolab-r1',
      detached: false,
      headShortSha: 'abc1234',
      ahead: 0,
      behind: 0,
      worktreeRoot: directory,
      repoRoot: REPO,
      isWorktree: true,
      statusAvailable: true,
      dirtySummary: {
        modified: 0,
        added: 0,
        deleted: 0,
        renamed: 0,
        untracked: 0,
        conflicted: 0,
        total: 0
      },
      changedFiles: [],
      changedFilesTruncated: false
    }
  };
}

function makeComposer(overrides: { onChange?: (value: string) => void } = {}) {
  return (
    <ChatComposer
      value=""
      onChange={vi.fn()}
      projectRefs={[]}
      onProjectRefsChange={vi.fn()}
      projectContext={{ authorized: true }}
      mentionCandidates={[]}
      draftUnsaved={false}
      attachments={[]}
      onFiles={vi.fn()}
      onRemoveAttachment={vi.fn()}
      onCheckAttachment={vi.fn()}
      onRetryAttachment={vi.fn()}
      onSend={vi.fn()}
      onStop={vi.fn()}
      sending={false}
      stopping={false}
      running={false}
      disabled={false}
      error={null}
      blockedReason={null}
      roleName="产品工程师"
      {...overrides}
    />
  );
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState({}, '', '/roles');
  api.listChats.mockResolvedValue([makeChat()]);
  api.listRoles.mockResolvedValue([role]);
  api.listRuntimeConfigs.mockResolvedValue([]);
  api.listRuntimes.mockResolvedValue([]);
  api.listRuntimesWithPreferences.mockResolvedValue({ installations: [], preferences: {} });
  api.listCredentials.mockResolvedValue([]);
  api.listResources.mockResolvedValue([]);
  api.discoverRuntimes.mockResolvedValue({
    observedAt: '2026-12-05T00:00:00.000Z',
    status: 'complete',
    candidates: []
  });
  api.getChat.mockResolvedValue(makeChat());
  api.listInputs.mockResolvedValue([]);
  api.getRecords.mockResolvedValue({ records: [], hasMore: false, nextSequence: 0 });
  api.getProjectContext.mockResolvedValue({
    chatId: CHAT_ID,
    authorized: true,
    workspaceDirectory: WORKTREE
  });
  api.getDirectorySuggestions.mockResolvedValue({
    chatId: CHAT_ID,
    scope: 'authorized-roots',
    suggestions: [],
    truncated: false
  });
  api.getChatWorkspace.mockResolvedValue(makeWorkspace(CHAT_ID, WORKTREE));
  api.getChatWorkspaceTree.mockResolvedValue({
    chatId: CHAT_ID,
    status: 'ready',
    relativePath: '',
    entries: [],
    totalEntries: 0,
    truncated: false
  });
  api.listInteractiveTerminals.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  window.history.replaceState({}, '', '/');
  vi.clearAllMocks();
});

describe('UXR1-M1 chat overview helpers', () => {
  it('groups by repoRoot, derives task titles from the first user message, and distinguishes activity', () => {
    const chat = makeChat();
    expect(chatProjectPath(chat, makeWorkspace(CHAT_ID, WORKTREE))).toBe(REPO);
    expect(projectNameFromPath(REPO)).toBe('workbench');
    expect(
      deriveChatTaskTitle(chat, role.name, '实现项目分组的自动任务标题并展示真实分支与 worktree 标记')
    ).toBe('实现项目分组的自动任务标题并展示真实分支与 worktr');
    expect(isChatRunning(makeChat({ currentExecutionState: 'running' }))).toBe(true);
    expect(isChatAttention(makeChat({ queuePaused: true }))).toBe(true);
    expect(isChatAttention(makeChat({ currentExecutionState: 'failed' }))).toBe(true);
  });
});

describe('UXR1-M1 project tasks and background activity', () => {
  it('renders project groups by default with derived titles, branch/worktree metadata, and project create action', async () => {
    const user = userEvent.setup();
    const onNewChatInProject = vi.fn();
    const chats = [
      makeChat(),
      makeChat({
        chatId: OTHER_CHAT_ID,
        title: '明确保留的任务名',
        directory: '/Users/local/repos/second',
        updatedAt: '2026-12-04T00:00:00.000Z'
      })
    ];
    render(
      <WorkbenchSidebar
        active="chats"
        chats={chats}
        activeChatId={CHAT_ID}
        roles={[role]}
        configs={[]}
        runtimes={[]}
        firstMessageByChatId={{
          [CHAT_ID]: '实现项目分组的自动任务标题并展示真实分支与 worktree 标记'
        }}
        workspaceByChatId={{ [CHAT_ID]: makeWorkspace(CHAT_ID, WORKTREE) }}
        onNewChatInProject={onNewChatInProject}
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
        onSelectChat={vi.fn()}
      />
    );

    expect(screen.getByRole('button', { name: '项目' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    expect(screen.getByText('workbench')).toBeVisible();
    expect(screen.getByText('second')).toBeVisible();
    expect(screen.getByText(/实现项目分组的自动任务标题/)).toBeVisible();
    expect(screen.getByText('feat/ux-demolab-r1')).toBeVisible();
    expect(screen.getByText('worktree')).toBeVisible();
    expect(screen.getByText('明确保留的任务名')).toBeVisible();

    await user.click(screen.getByRole('button', { name: '在 workbench 新建对话' }));
    expect(onNewChatInProject).toHaveBeenCalledWith(REPO);
  });

  it('shows the running badge and opens a compact activity peek that can jump back to a chat', async () => {
    const user = userEvent.setup();
    const onOpenActiveChat = vi.fn();
    const chat = makeChat({ currentExecutionState: 'running' });
    render(
      <Sidebar
        active="roles"
        activity={{
          runningCount: 1,
          attentionCount: 1,
          completedCount: 0,
          items: [
            {
              chatId: CHAT_ID,
              title: '实现项目分组',
              project: 'workbench',
              status: '运行中',
              kind: 'running'
            },
            {
              chatId: OTHER_CHAT_ID,
              title: '检查失败轮次',
              project: 'workbench',
              status: '失败',
              kind: 'attention'
            }
          ]
        }}
        onOpenActiveChat={onOpenActiveChat}
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
      />
    );

    expect(chat.chatId).toBe(CHAT_ID);
    await user.click(
      screen.getByRole('button', { name: /查看后台对话活动（1 个运行中，1 个待处理）/ })
    );
    const peek = await screen.findByRole('dialog', { name: '活跃对话速览' });
    expect(within(peek).getByText('实现项目分组')).toBeVisible();
    expect(within(peek).getByText('检查失败轮次')).toBeVisible();
    await user.click(within(peek).getByRole('button', { name: /实现项目分组/ }));
    expect(onOpenActiveChat).toHaveBeenCalledWith(CHAT_ID);
  });
});

describe('UXR1-M1 single-line composer and model picker', () => {
  it('merges attachment, file reference and @ mention into one plus menu', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(makeComposer({ onChange }));
    expect(screen.queryByRole('button', { name: '附件' })).toBeNull();
    expect(screen.queryByRole('button', { name: '项目引用' })).toBeNull();
    await user.click(screen.getByRole('button', { name: '添加附件或引用' }));
    const menu = await screen.findByRole('menu', { name: '添加附件或引用' });
    expect(within(menu).getByRole('menuitem', { name: /上传附件/ })).toBeVisible();
    expect(within(menu).getByRole('menuitem', { name: /引用工作区文件/ })).toBeVisible();
    await user.click(within(menu).getByRole('menuitem', { name: /提及工作区文件/ }));
    expect(onChange).toHaveBeenCalledWith('@');
  });

  it('searches the real model list, selects a model and thinking effort, and supports restoring agent defaults', async () => {
    const user = userEvent.setup();
    const chat = makeChat({ settings: {} });
    api.updateSettings.mockResolvedValue({
      ...chat,
      revision: 2,
      settings: {
        model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
        thinking: { variant: 'high' }
      }
    });
    const onSaved = vi.fn();
    const models: readonly RuntimeNativeModel[] = [
      {
        providerId: 'opencode-go',
        modelId: 'deepseek-v4.1-flash',
        displayName: 'DeepSeek V4.1 Flash',
        efforts: ['low', 'high', 'max'],
        defaultEffort: 'max'
      },
      {
        providerId: 'openai',
        modelId: 'gpt-6.2-sol',
        displayName: 'GPT 6.2 Sol',
        efforts: ['medium', 'high']
      }
    ];
    render(
      <ChatSettingsDialog
        chat={chat}
        role={role}
        configs={[]}
        runtime={
          {
            runtimeId: 'runtime-1',
            kind: 'opencode',
            executablePath: '/bin/opencode',
            version: '1.0.0',
            capabilities: {},
            registeredAt: '2026-12-05T00:00:00.000Z'
          } satisfies RuntimeInstallation
        }
        nativeModels={models}
        onClose={vi.fn()}
        onSaved={onSaved}
      />
    );

    await user.type(screen.getByLabelText('搜索模型'), 'GPT');
    const modelOption = await screen.findByRole('option', { name: /GPT 6.2 Sol/ });
    await user.click(modelOption);
    await user.click(screen.getByRole('button', { name: 'high' }));
    expect(screen.getByRole('button', { name: '恢复跟随智能体默认' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: '保存设置' }));
    await waitFor(() =>
      expect(api.updateSettings).toHaveBeenCalledWith(CHAT_ID, {
        expectedRevision: 1,
        model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
        thinking: { variant: 'high' }
      })
    );
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
  });

  it('disables unsupported permission presets for an OpenCode-style full-access runtime', async () => {
    const user = userEvent.setup();
    render(
      <PermissionModeMenu
        value="full-access"
        supportedModes={new Set(['full-access'])}
        onSelect={vi.fn()}
      />
    );
    await user.click(screen.getByRole('button', { name: '权限模式' }));
    const menu = await screen.findByRole('menu', { name: '权限模式选择' });
    expect(within(menu).getByRole('menuitemradio', { name: /全自动/ })).toBeEnabled();
    expect(within(menu).getByRole('menuitemradio', { name: /智能批准/ })).toBeDisabled();
    expect(within(menu).getByRole('menuitemradio', { name: /只读规划/ })).toBeDisabled();
    expect(within(menu).getAllByText('当前运行时不支持').length).toBeGreaterThanOrEqual(3);
  });
});

describe('UXR1-M1 succeeded turn and chat shell', () => {
  it('never labels a succeeded completed turn as unfinished', async () => {
    const chat = makeChat();
    api.listInputs.mockResolvedValue([
      {
        inputId: '44444444-4444-4444-8444-444444444444',
        chatId: CHAT_ID,
        kind: 'message',
        text: '检查成功轮次的展示',
        status: 'succeeded',
        reasonCode: 'completed',
        queueOrder: 1,
        revision: 1,
        createdAt: '2026-12-05T00:00:00.000Z',
        updatedAt: '2026-12-05T00:01:00.000Z'
      }
    ]);
    render(
      <ChatWorkspace
        chat={chat}
        role={role}
        roles={[role]}
        configs={[]}
        runtimes={[]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    await screen.findByText('检查成功轮次的展示');
    expect(screen.queryByText('执行未完成（原因未分类）')).toBeNull();
    expect(screen.queryByText('原生执行完成')).toBeNull();
    expect(screen.getByText('已完成')).toBeVisible();
  });

  it('removes ObjectTabs on non-chat pages and returns to the remembered chat from the global sidebar', async () => {
    sessionStorage.setItem('workbench.last-active-chat.v1', CHAT_ID);
    const user = userEvent.setup();
    render(<App />);

    await screen.findAllByText('产品工程师');
    expect(document.querySelector('.object-tabs')).toBeNull();
    expect(screen.queryByRole('button', { name: /关闭 产品工程师/ })).toBeNull();

    const primaryNav = screen.getByRole('navigation', { name: '主导航' });
    await user.click(within(primaryNav).getByRole('button', { name: '对话' }));
    await waitFor(() => expect(window.location.pathname).toBe(`/chats/${CHAT_ID}`));
    expect(await screen.findByLabelText('给 产品工程师 发消息')).toBeVisible();
  });
});
