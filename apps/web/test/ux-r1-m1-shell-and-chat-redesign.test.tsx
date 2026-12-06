// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { serializeObjectTabs } from '../src/app/workspaceObjectTabs.js';

import type {
  ChatInput,
  ChatSummary,
  ChatWorkspaceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeModel
} from '../src/features/chat/types.js';
import {
  chatBranchLabel,
  chatNeedsWorkspaceSummary,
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
  getRole: vi.fn(),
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
    listAllInputs: async (chatId: string, signal?: AbortSignal) => {
      const all: ChatInput[] = [];
      let cursor = 0;
      for (;;) {
        const rows = await api.listInputs(chatId, cursor, 200, signal);
        all.push(...rows);
        if (rows.length < 200) return all;
        const next = Math.max(...rows.map((row) => row.queueOrder));
        if (!Number.isInteger(next) || next <= cursor) {
          throw new Error('输入分页没有前进。');
        }
        cursor = next;
      }
    },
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

function navigateTo(path: string) {
  window.history.replaceState({}, '', path);
  window.dispatchEvent(new Event('popstate'));
}

function seedOpenRoleTab() {
  window.sessionStorage.setItem(
    'workbench.workspace-tabs.v2',
    serializeObjectTabs({
      tabs: [{ kind: 'role', id: ROLE_ID, title: '产品工程师' }],
      activeKey: null
    })
  );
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
  api.getRole.mockResolvedValue(role);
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
    expect(
      chatProjectPath(chat, { ...makeWorkspace(CHAT_ID, '/stale/directory') })
    ).toBe(WORKTREE);
    expect(
      chatBranchLabel(chat, { ...makeWorkspace(CHAT_ID, '/stale/directory') })
    ).toBeNull();
    expect(projectNameFromPath(REPO)).toBe('workbench');
    expect(chatNeedsWorkspaceSummary(chat, undefined)).toBe(true);
    expect(
      chatNeedsWorkspaceSummary(chat, makeWorkspace(CHAT_ID, WORKTREE))
    ).toBe(false);
    expect(
      chatNeedsWorkspaceSummary(chat, makeWorkspace(CHAT_ID, '/stale/directory'))
    ).toBe(true);
    expect(
      chatNeedsWorkspaceSummary(
        { ...chat, directory: '/Users/local/repos/other' },
        makeWorkspace(CHAT_ID, WORKTREE)
      )
    ).toBe(true);
    expect(chatNeedsWorkspaceSummary(chat, undefined, WORKTREE)).toBe(false);
    const otherDirectoryChat = { ...chat, directory: '/Users/local/repos/other' };
    expect(
      chatNeedsWorkspaceSummary(otherDirectoryChat, makeWorkspace(CHAT_ID, WORKTREE))
    ).toBe(true);
    expect(
      chatNeedsWorkspaceSummary(chat, makeWorkspace(CHAT_ID, '/Users/local/repos/other'))
    ).toBe(true);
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
      }),
      makeChat({
        chatId: '44444444-4444-4444-8444-444444444444',
        title: '最新临时讨论',
        directory: undefined,
        updatedAt: '2026-12-06T00:00:00.000Z'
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
    const groupNames = [
      ...document.querySelectorAll('.workbench-project-group__name')
    ].map((element) => element.textContent);
    expect(groupNames.at(-1)).toBe('临时对话');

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

describe('UXR1-M1 background polling transitions', () => {
  it('marks a non-viewed backend run complete only after the authoritative latest input succeeds', async () => {
    seedOpenRoleTab();
    api.listChats.mockResolvedValue([
      makeChat({ currentExecutionState: 'running' })
    ]);
    api.listInputs.mockResolvedValue([
      {
        inputId: '55555555-5555-4555-8555-555555555555',
        chatId: CHAT_ID,
        kind: 'message',
        text: '检查后台完成状态',
        status: 'succeeded',
        reasonCode: 'completed',
        queueOrder: 1,
        revision: 1,
        createdAt: '2026-12-05T00:00:00.000Z',
        updatedAt: '2026-12-05T00:01:00.000Z'
      }
    ]);
    const user = userEvent.setup();
    render(<App />);

    await screen.findAllByText('产品工程师');
    await waitFor(() =>
      expect(document.querySelector('.global-sidebar__activity.is-running')).toBeInTheDocument()
    );

    api.listChats.mockResolvedValue([makeChat({ currentExecutionState: undefined })]);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(document.querySelector('.global-sidebar__activity.is-completed')).toBeInTheDocument()
    );
    await user.click(
      screen.getByRole('button', { name: /查看后台对话活动/ })
    );
    const peek = await screen.findByRole('dialog', { name: '活跃对话速览' });
    expect(within(peek).getByText(/已完成/)).toBeVisible();

    const callsAfterCompletion = api.listInputs.mock.calls.length;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(api.listInputs.mock.calls.length).toBe(callsAfterCompletion);
  });

  it('shows the bottom-right compact notice only when a background run transitions to failure', async () => {
    seedOpenRoleTab();
    api.listChats.mockResolvedValue([
      makeChat({ currentExecutionState: 'running' })
    ]);
    render(<App />);

    await screen.findAllByText('产品工程师');
    await waitFor(() =>
      expect(document.querySelector('.global-sidebar__activity.is-running')).toBeInTheDocument()
    );

    api.listChats.mockResolvedValue([
      makeChat({ currentExecutionState: 'failed' })
    ]);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(await screen.findByText('执行失败，等待查看')).toBeVisible();
    expect(screen.getByRole('button', { name: '查看' })).toBeVisible();
  });

  it('uses the true latest input beyond the first 200 rows and retries until that latest input succeeds', async () => {
    seedOpenRoleTab();
    api.listChats.mockResolvedValue([
      makeChat({ currentExecutionState: 'running' })
    ]);
    const firstPage = Array.from({ length: 200 }, (_, index) => ({
      inputId: `old-${index}`,
      chatId: CHAT_ID,
      kind: 'message' as const,
      text: `old ${index}`,
      status: 'succeeded' as const,
      queueOrder: index + 1,
      revision: 1,
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:00.000Z'
    }));
    let latestStatus: 'running' | 'succeeded' = 'running';
    api.listInputs.mockImplementation(
      async (_chatId: string, cursor = 0, limit = 200) => {
        if (limit === 20) return [];
        if (cursor === 0) return firstPage;
        return [
          {
            inputId: 'latest-201',
            chatId: CHAT_ID,
            kind: 'message' as const,
            text: 'latest 201',
            status: latestStatus,
            queueOrder: 201,
            revision: 1,
            createdAt: '2026-12-05T00:00:00.000Z',
            updatedAt: '2026-12-05T00:00:00.000Z'
          }
        ];
      }
    );
    render(<App />);

    await screen.findAllByText('产品工程师');
    await waitFor(() =>
      expect(document.querySelector('.global-sidebar__activity.is-running')).toBeInTheDocument()
    );

    api.listChats.mockResolvedValue([makeChat({ currentExecutionState: undefined })]);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(
        api.listInputs.mock.calls.filter((call) => call[2] === 200).length
      ).toBeGreaterThanOrEqual(2)
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.querySelector('.global-sidebar__activity.is-completed')).toBeNull();

    latestStatus = 'succeeded';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(document.querySelector('.global-sidebar__activity.is-completed')).toBeInTheDocument()
    );

    const callsAfterCompletion = api.listInputs.mock.calls.length;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(api.listInputs.mock.calls.length).toBe(callsAfterCompletion);
  });

  it('re-reads an initially empty first message after the chat revision advances', async () => {
    seedOpenRoleTab();
    const initial = makeChat({
      currentExecutionState: 'running',
      revision: 1
    });
    api.listChats.mockResolvedValue([initial]);
    let firstMessageReads = 0;
    api.listInputs.mockImplementation(
      async (_chatId: string, _cursor = 0, limit = 200) => {
        if (limit !== 20) return [];
        firstMessageReads += 1;
        if (firstMessageReads === 1) return [];
        return [
          {
            inputId: 'first-message-after-empty',
            chatId: CHAT_ID,
            kind: 'message' as const,
            text: '首条消息驱动的新任务标题',
            status: 'running' as const,
            queueOrder: 1,
            revision: 1,
            createdAt: '2026-12-05T00:00:00.000Z',
            updatedAt: '2026-12-05T00:00:00.000Z'
          }
        ];
      }
    );
    render(<App />);

    await screen.findAllByText('产品工程师');
    await waitFor(() => expect(firstMessageReads).toBe(1));

    api.listChats.mockResolvedValue([
      { ...initial, revision: 2, updatedAt: '2026-12-05T00:05:00.000Z' }
    ]);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(firstMessageReads).toBe(2));

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /查看后台对话活动/ }));
    const peek = await screen.findByRole('dialog', { name: '活跃对话速览' });
    expect(within(peek).getByText(/首条消息驱动的新任务标题/)).toBeVisible();
  });

  it('recovers an in-flight A -> B -> A workspace summary at App level', async () => {
    const secondDirectory = '/Users/local/repos/other';
    const chatA = makeChat({ directory: WORKTREE });
    const chatB = {
      ...chatA,
      directory: secondDirectory,
      updatedAt: '2026-12-06T00:10:00.000Z'
    };
    window.sessionStorage.setItem(
      'workbench.workspace-tabs.v2',
      serializeObjectTabs({
        tabs: [{ kind: 'chat', id: CHAT_ID, title: '产品工程师' }],
        activeKey: null
      })
    );
    window.history.replaceState({}, '', '/chats');
    api.listChats.mockResolvedValue([chatA]);
    let resolveA!: (summary: ChatWorkspaceSummary) => void;
    let workspaceCalls = 0;
    api.getChatWorkspace.mockImplementation(async () => {
      workspaceCalls += 1;
      if (workspaceCalls === 1) {
        return new Promise<ChatWorkspaceSummary>((resolve) => {
          resolveA = resolve;
        });
      }
      if (workspaceCalls === 2) return makeWorkspace(CHAT_ID, secondDirectory);
      return makeWorkspace(CHAT_ID, WORKTREE);
    });
    render(<App />);

    await waitFor(() => expect(workspaceCalls).toBe(1));

    api.listChats.mockResolvedValue([chatB]);
    navigateTo('/roles');
    await waitFor(() => expect(api.listChats.mock.calls.length).toBeGreaterThanOrEqual(2));

    navigateTo('/chats');
    await waitFor(() => expect(workspaceCalls).toBe(2));

    api.listChats.mockResolvedValue([chatA]);
    navigateTo('/roles');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(api.listChats.mock.calls.length).toBeGreaterThanOrEqual(3));

    await act(async () => {
      resolveA(makeWorkspace(CHAT_ID, WORKTREE));
      await Promise.resolve();
      await Promise.resolve();
    });
    navigateTo('/chats');
    expect(await screen.findByText('feat/ux-demolab-r1')).toBeVisible();
  });

  it('caps the combined first-message and workspace prefetch at four in-flight requests', async () => {
    const directories = Array.from(
      { length: 6 },
      (_, index) => `/Users/local/repos/p${index}`
    );
    const chats = directories.map((directory, index) =>
      makeChat({
        chatId: `00000000-0000-4000-8000-00000000000${index}`,
        directory,
        title: '产品工程师',
        updatedAt: `2026-12-05T00:0${index}:00.000Z`
      })
    );
    const directoryById = new Map(
      chats.map((chat) => [chat.chatId, chat.directory!])
    );
    window.history.replaceState({}, '', '/chats');
    api.listChats.mockResolvedValue(chats);
    let active = 0;
    let peak = 0;
    const resolvers: Array<() => void> = [];
    const defer = <T,>(value: T): Promise<T> =>
      new Promise<T>((resolve) => {
        active += 1;
        peak = Math.max(peak, active);
        resolvers.push(() => {
          active -= 1;
          resolve(value);
        });
      });
    api.getChatWorkspace.mockImplementation(async (chatId: string) =>
      defer(makeWorkspace(chatId, directoryById.get(chatId)!))
    );
    api.listInputs.mockImplementation(async () => defer([]));
    render(<App />);

    await waitFor(() => expect(peak).toBe(4));
    expect(peak).toBeLessThanOrEqual(4);

    await act(async () => {
      for (const resolve of resolvers) resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  });

  it('retries a failed completion lookup on the next refresh instead of dropping the running baseline', async () => {
    seedOpenRoleTab();
    api.listChats.mockResolvedValue([
      makeChat({ currentExecutionState: 'running' })
    ]);
    let completionAttempts = 0;
    api.listInputs.mockImplementation(
      async (_chatId: string, _cursor = 0, limit = 200) => {
        if (limit === 20) return [];
        completionAttempts += 1;
        if (completionAttempts === 1) throw new Error('completion lookup failed');
        return [
          {
            inputId: 'succeeded-after-retry',
            chatId: CHAT_ID,
            kind: 'message' as const,
            text: 'succeeded after retry',
            status: 'succeeded' as const,
            reasonCode: 'completed',
            queueOrder: 1,
            revision: 1,
            createdAt: '2026-12-05T00:00:00.000Z',
            updatedAt: '2026-12-05T00:01:00.000Z'
          }
        ];
      }
    );
    render(<App />);

    await screen.findAllByText('产品工程师');
    await waitFor(() =>
      expect(document.querySelector('.global-sidebar__activity.is-running')).toBeInTheDocument()
    );

    api.listChats.mockResolvedValue([makeChat({ currentExecutionState: undefined })]);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(completionAttempts).toBe(1));
    expect(document.querySelector('.global-sidebar__activity.is-completed')).toBeNull();

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(document.querySelector('.global-sidebar__activity.is-completed')).toBeInTheDocument()
    );

    const callsAfterCompletion = api.listInputs.mock.calls.length;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(api.listInputs.mock.calls.length).toBe(callsAfterCompletion);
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

  it('closes the precise reference form with Escape or cancel while preserving the draft', async () => {
    const user = userEvent.setup();
    render(makeComposer({ value: '保留正文' }));
    const textarea = screen.getByLabelText('给 产品工程师 发消息') as HTMLTextAreaElement;

    await user.click(screen.getByRole('button', { name: '添加附件或引用' }));
    await user.click(screen.getByRole('menuitem', { name: /引用工作区文件/ }));
    await user.type(screen.getByLabelText('项目相对路径'), 'src/app.ts');
    await user.keyboard('{Escape}');
    expect(screen.queryByLabelText('项目相对路径')).toBeNull();
    expect(textarea.value).toBe('保留正文');

    await user.click(screen.getByRole('button', { name: '添加附件或引用' }));
    await user.click(screen.getByRole('menuitem', { name: /引用工作区文件/ }));
    await user.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByLabelText('项目相对路径')).toBeNull();
    expect(textarea.value).toBe('保留正文');

    await user.click(screen.getByRole('button', { name: '添加附件或引用' }));
    await user.click(screen.getByRole('menuitem', { name: /引用工作区文件/ }));
    expect(screen.getByLabelText('项目相对路径')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '添加附件或引用' }));
    await user.click(screen.getByRole('menuitem', { name: /引用工作区文件/ }));
    expect(screen.queryByLabelText('项目相对路径')).toBeNull();
    await waitFor(() => expect(textarea).toHaveFocus());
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

  it('does not offer a thinking level that the newly selected model does not declare', async () => {
    const user = userEvent.setup();
    const chat = makeChat({ settings: {} });
    render(
      <ChatSettingsDialog
        chat={chat}
        role={role}
        configs={[]}
        nativeModels={[
          {
            providerId: 'opencode-go',
            modelId: 'model-a',
            displayName: 'Model A',
            efforts: ['low', 'high'],
            defaultEffort: 'low'
          },
          {
            providerId: 'openai',
            modelId: 'model-b',
            displayName: 'Model B',
            efforts: ['medium'],
            defaultEffort: 'medium'
          }
        ]}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />
    );

    await user.click(screen.getByRole('option', { name: /Model A/ }));
    await user.click(screen.getByRole('button', { name: 'high' }));
    await user.click(screen.getByRole('option', { name: /Model B/ }));

    expect(screen.queryByRole('button', { name: 'high' })).toBeNull();
    expect(screen.getByRole('button', { name: 'medium' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
  });

  it('clears an old thinking override when switching to a model with no declared thinking levels', async () => {
    const user = userEvent.setup();
    const chat = makeChat({
      settings: {
        model: { providerId: 'opencode-go', modelId: 'model-a' },
        thinking: { variant: 'high' }
      }
    });
    api.updateSettings.mockResolvedValue({
      ...chat,
      revision: 2,
      settings: { model: { providerId: 'openai', modelId: 'model-b' } }
    });
    render(
      <ChatSettingsDialog
        chat={chat}
        role={role}
        configs={[]}
        nativeModels={[
          {
            providerId: 'opencode-go',
            modelId: 'model-a',
            displayName: 'Model A',
            efforts: ['high']
          },
          {
            providerId: 'openai',
            modelId: 'model-b',
            displayName: 'Model B'
          }
        ]}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />
    );

    await user.click(screen.getByRole('option', { name: /Model B/ }));
    await user.click(screen.getByRole('button', { name: '保存设置' }));
    await waitFor(() =>
      expect(api.updateSettings).toHaveBeenCalledWith(CHAT_ID, {
        expectedRevision: 1,
        model: { providerId: 'openai', modelId: 'model-b' },
        thinking: null
      })
    );
  });

  it('clears the old thinking override when following a role model with no declared levels', async () => {
    const user = userEvent.setup();
    const chat = makeChat({
      settings: {
        model: { providerId: 'opencode-go', modelId: 'model-a' },
        thinking: { variant: 'high' }
      }
    });
    api.updateSettings.mockResolvedValue({ ...chat, settings: {}, revision: 2 });
    render(
      <ChatSettingsDialog
        chat={chat}
        role={role}
        configs={[]}
        nativeModels={[
          {
            providerId: 'opencode-go',
            modelId: 'deepseek-v4.1-flash',
            displayName: 'Role Model'
          },
          {
            providerId: 'opencode-go',
            modelId: 'model-a',
            displayName: 'Model A',
            efforts: ['high']
          }
        ]}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />
    );

    await user.click(
      screen.getByRole('button', { name: /跟随角色 \/ 运行配置/ })
    );
    await user.click(screen.getByRole('button', { name: '保存设置' }));
    await waitFor(() =>
      expect(api.updateSettings).toHaveBeenCalledWith(CHAT_ID, {
        expectedRevision: 1,
        model: null,
        thinking: null
      })
    );
  });

  it('restores agent defaults and saves explicit null overrides', async () => {
    const user = userEvent.setup();
    const chat = makeChat({
      settings: {
        model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
        thinking: { variant: 'max' }
      }
    });
    api.updateSettings.mockResolvedValue({ ...chat, settings: {}, revision: 2 });
    render(
      <ChatSettingsDialog
        chat={chat}
        role={role}
        configs={[]}
        nativeModels={[]}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />
    );

    await user.click(screen.getByRole('button', { name: '恢复跟随智能体默认' }));
    await user.click(screen.getByRole('button', { name: '保存设置' }));
    await waitFor(() =>
      expect(api.updateSettings).toHaveBeenCalledWith(CHAT_ID, {
        expectedRevision: 1,
        model: null,
        thinking: null
      })
    );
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

  it('closes the active chat tab, shifts the remembered chat to the neighbour, and returns to neutral after the last tab', async () => {
    const user = userEvent.setup();
    const secondDirectory = '/Users/local/repos/second';
    const second = makeChat({
      chatId: OTHER_CHAT_ID,
      title: '第二个任务',
      directory: secondDirectory,
      updatedAt: '2026-12-04T00:00:00.000Z'
    });
    api.listChats.mockResolvedValue([makeChat(), second]);
    api.getChat.mockImplementation(async (chatId: string) =>
      chatId === OTHER_CHAT_ID ? second : makeChat()
    );
    api.getChatWorkspace.mockImplementation(async (chatId: string) =>
      chatId === OTHER_CHAT_ID
        ? makeWorkspace(OTHER_CHAT_ID, secondDirectory)
        : makeWorkspace(CHAT_ID, WORKTREE)
    );
    api.getProjectContext.mockImplementation(async (chatId: string) => ({
      chatId,
      authorized: true,
      workspaceDirectory: chatId === OTHER_CHAT_ID ? secondDirectory : WORKTREE
    }));
    window.history.replaceState({}, '', `/chats/${CHAT_ID}`);
    window.sessionStorage.setItem(
      'workbench.workspace-tabs.v2',
      serializeObjectTabs({
        tabs: [
          { kind: 'chat', id: CHAT_ID, title: '产品工程师' },
          { kind: 'chat', id: OTHER_CHAT_ID, title: '第二个任务' }
        ],
        activeKey: `chat:${CHAT_ID}`
      })
    );
    render(<App />);

    await screen.findByLabelText('给 产品工程师 发消息');
    await user.click(screen.getByRole('button', { name: '关闭 产品工程师' }));
    await waitFor(() => expect(window.location.pathname).toBe(`/chats/${OTHER_CHAT_ID}`));
    await user.click(await screen.findByRole('button', { name: '关闭 第二个任务' }));
    await waitFor(() => expect(window.location.pathname).toBe('/chats'));

    const primaryNav = screen.getByRole('navigation', { name: '主导航' });
    await user.click(within(primaryNav).getByRole('button', { name: '对话' }));
    expect(window.location.pathname).toBe('/chats');
  });

  it('closes a middle mixed tab to its right neighbour and keeps the remaining chat remembered', async () => {
    const user = userEvent.setup();
    const secondDirectory = '/Users/local/repos/second';
    const second = makeChat({
      chatId: OTHER_CHAT_ID,
      title: '第二个任务',
      directory: secondDirectory,
      updatedAt: '2026-12-04T00:00:00.000Z'
    });
    api.listChats.mockResolvedValue([makeChat(), second]);
    api.getChat.mockImplementation(async (chatId: string) =>
      chatId === OTHER_CHAT_ID ? second : makeChat()
    );
    api.getChatWorkspace.mockImplementation(async (chatId: string) =>
      chatId === OTHER_CHAT_ID
        ? makeWorkspace(OTHER_CHAT_ID, secondDirectory)
        : makeWorkspace(CHAT_ID, WORKTREE)
    );
    api.getProjectContext.mockImplementation(async (chatId: string) => ({
      chatId,
      authorized: true,
      workspaceDirectory: chatId === OTHER_CHAT_ID ? secondDirectory : WORKTREE
    }));
    window.history.replaceState({}, '', `/chats/${OTHER_CHAT_ID}`);
    window.sessionStorage.setItem(
      'workbench.workspace-tabs.v2',
      serializeObjectTabs({
        tabs: [
          { kind: 'chat', id: CHAT_ID, title: '产品工程师' },
          { kind: 'chat', id: OTHER_CHAT_ID, title: '第二个任务' },
          { kind: 'role', id: ROLE_ID, title: '产品工程师' }
        ],
        activeKey: `chat:${OTHER_CHAT_ID}`
      })
    );
    render(<App />);

    await screen.findByLabelText('给 产品工程师 发消息');
    await user.click(screen.getByRole('button', { name: '关闭 第二个任务' }));
    await waitFor(() => expect(window.location.pathname).toBe(`/roles/${ROLE_ID}`));

    const primaryNav = screen.getByRole('navigation', { name: '主导航' });
    await user.click(within(primaryNav).getByRole('button', { name: '对话' }));
    await waitFor(() => expect(window.location.pathname).toBe(`/chats/${CHAT_ID}`));
  });

  it('removes ObjectTabs on non-chat pages and returns to the remembered chat from the global sidebar', async () => {
    sessionStorage.setItem('workbench.last-active-chat.v1', CHAT_ID);
    sessionStorage.setItem(
      'workbench.workspace-tabs.v2',
      serializeObjectTabs({
        tabs: [{ kind: 'chat', id: CHAT_ID, title: '产品工程师' }],
        activeKey: null
      })
    );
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
