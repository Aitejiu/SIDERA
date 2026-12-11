// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ChatInput,
  ChatRecord,
  ChatSummary,
  ChatTodoSummary,
  ChatWorkspaceSummary,
  ResourceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from '../src/features/chat/types.js';
import {
  cleanChatTaskTitle,
  deriveChatTaskTitle,
  isConfirmedEmptyDraft,
  isDefaultChatTitle
} from '../src/features/chat/chatOverview.js';
import {
  classifySingleTool,
  summarizeTurnActivity
} from '../src/features/chat/activitySummary.js';
import type { ExecutionTrace, TraceTool } from '../src/features/chat/trace.js';
import { extractTodoSummaryFromRecords } from '../src/features/chat/todoSummary.js';

const chatApiMock = vi.hoisted(() => ({
  listChats: vi.fn(),
  listRoles: vi.fn(),
  listRuntimeConfigs: vi.fn(),
  listRuntimesWithPreferences: vi.fn(),
  listRuntimes: vi.fn(),
  listResources: vi.fn(),
  getRole: vi.fn(),
  resolveRole: vi.fn(),
  createChat: vi.fn(),
  getChat: vi.fn(),
  listInputs: vi.fn(),
  getInput: vi.fn(),
  getRecords: vi.fn(),
  getProjectContext: vi.fn(),
  getDirectorySuggestions: vi.fn(),
  setChatDirectory: vi.fn(),
  getExecution: vi.fn(),
  getResource: vi.fn(),
  getSkillPackage: vi.fn(),
  getChatWorkspace: vi.fn(),
  getChatWorkspaceTree: vi.fn(),
  getChatWorkspaceFilePreviewText: vi.fn(),
  runLocalCommand: vi.fn(),
  submitInput: vi.fn(),
  editChat: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: { ...actual.chatApi, ...chatApiMock },
    listAllInputs: (chatId: string, signal?: AbortSignal) =>
      chatApiMock.listInputs(chatId, 0, 200, signal),
    listAllRecords: async (chatId: string, signal?: AbortSignal) => {
      const page = await chatApiMock.getRecords(chatId, 0, 200, signal);
      return page.records;
    }
  };
});

class FakeEventSource {
  readonly url: string;
  close = vi.fn();
  addEventListener = vi.fn();
  removeEventListener = vi.fn();
  constructor(url: string) {
    this.url = url;
  }
}

const { ChatWorkspace } = await import('../src/features/chat/ChatWorkspace.js');
const { ChatTodoDock } = await import('../src/features/chat/ChatTodoDock.js');
const { MarkdownFileLink } = await import('../src/features/chat/MarkdownFileLink.js');
const { TurnActivityTimeline } = await import('../src/features/chat/TurnActivityTimeline.js');
const { WorkspaceFilePreviewPane } = await import('../src/features/chat/WorkspaceFilePreviewPane.js');
const { WorkbenchSidebar } = await import('../src/app/WorkbenchSidebar.js');

const CHAT_ID = '11111111-1111-4111-8111-111111111111';
const CHAT_ID_2 = '22222222-2222-4222-8222-222222222222';
const CHAT_ID_3 = '33333333-3333-4333-8333-333333333333';
const CHAT_ID_4 = '44444444-4444-4444-8444-444444444444';
const CHAT_ID_5 = '55555555-5555-4555-8555-555555555555';

const SAFE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>';

const CODEX_RUNTIME: RuntimeInstallation = {
  runtimeId: 'rt-codex',
  kind: 'codex',
  executablePath: '/opt/homebrew/bin/codex',
  version: 'v0.104.0',
  brand: { name: 'Codex CLI', icon: SAFE_SVG, icons: { light: SAFE_SVG, dark: SAFE_SVG } },
  capabilities: {
    execution: { status: 'supported', reasonCode: 'oar-execution', constraints: { images: true } },
    resources: {
      status: 'supported',
      reasonCode: 'oar-resources',
      constraints: { skills: true, mcp: true, mcpTransports: ['http'] }
    },
    interactiveTerminal: { status: 'supported', reasonCode: 'oar-terminal' }
  },
  registeredAt: '2026-12-01T00:00:00.000Z'
};

const CODEX_CONFIG: RuntimeConfigSummary = {
  runtimeConfigId: 'cfg-codex',
  name: 'Codex 精准档',
  description: '',
  runtimeId: CODEX_RUNTIME.runtimeId,
  revision: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  archived: false,
  authSource: 'native_current',
  credentialIds: [],
  model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
  thinking: { variant: 'xhigh' },
  missing: [],
  runnable: true
};

const SKILL_RESOURCE: ResourceSummary = {
  resourceId: 'skill-code-review',
  kind: 'skill',
  name: 'Code Review Display',
  description: '只读独立代码与规范审查',
  revision: 2,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  archived: false,
  ownership: { kind: 'shared' },
  configuration: {},
  missing: [],
  runnable: true
};

const BASE_ROLE: RoleSummary = {
  roleId: 'role-engineer',
  name: '核心工程师',
  description: '工程实施角色',
  instructions: '',
  revision: 2,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  archived: false,
  avatar: '🧪',
  runtimeConfigId: CODEX_CONFIG.runtimeConfigId,
  resources: [{ resourceId: SKILL_RESOURCE.resourceId, revision: 2 }],
  missing: [],
  runnable: true
};

function makeChat(overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    chatId: CHAT_ID,
    roleId: BASE_ROLE.roleId,
    title: 'CP2 会话',
    directory: '/repo/alpha',
    status: 'active',
    queuePaused: false,
    settings: {},
    revision: 3,
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:01:00.000Z',
    ...overrides
  };
}

function makeTodo(overrides: Partial<ChatTodoSummary> = {}): ChatTodoSummary {
  return {
    total: 3,
    completed: 1,
    inProgress: 1,
    activeText: '正在实现导出',
    updatedAt: '2026-12-10T00:01:00.000Z',
    items: [
      { content: '读取配置', status: 'completed' },
      { content: '实现导出', status: 'in_progress', activeForm: '正在实现导出' },
      { content: '补充测试', status: 'pending' }
    ],
    ...overrides
  };
}

function makeWorkspace(chat: ChatSummary): ChatWorkspaceSummary {
  return {
    chatId: chat.chatId,
    status: 'ready',
    workspaceDirectory: chat.directory ?? '/repo/alpha',
    directoryName: 'alpha',
    projectContextAuthorized: true,
    isGitRepo: true,
    git: {
      branch: 'feat/cp2',
      detached: false,
      headShortSha: 'abc1234',
      ahead: 0,
      behind: 0,
      worktreeRoot: chat.directory ?? '/repo/alpha',
      repoRoot: chat.directory ?? '/repo/alpha',
      isWorktree: false,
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

function preview(text: string | null, state: 'available' | 'missing'): {
  readonly state: 'available' | 'missing';
  readonly format: 'json';
  readonly text: string | null;
  readonly reason: null;
} {
  return { state, format: 'json', text, reason: null };
}

function makeTool(
  overrides: Partial<TraceTool> & { readonly key: string; readonly name: string }
): TraceTool {
  return {
    executionId: 'exec-1',
    toolCallId: overrides.key,
    assistantMessageId: 'msg-1',
    identity: 'exact',
    status: 'completed',
    ok: true,
    input: preview(null, 'missing'),
    output: preview('ok', 'available'),
    error: preview(null, 'missing'),
    fragments: [],
    firstSequence: 1,
    lastSequence: 2,
    startMissing: false,
    resultMissing: false,
    ...overrides
  };
}

function makeTrace(tools: readonly TraceTool[]): ExecutionTrace {
  return {
    executionId: 'exec-1',
    items: tools.map((tool) => ({ kind: 'tool' as const, tool })),
    events: [],
    tools,
    usage: null,
    terminalOutcome: 'succeeded',
    hasGap: false,
    hasUnknown: false,
    recordCount: tools.length
  };
}

function setupViewportMatchMedia(width = 1440) {
  Object.defineProperty(window, 'innerWidth', {
    writable: true,
    configurable: true,
    value: width
  });
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches:
      query.includes('min-width')
        ? width >= Number(query.match(/\d+/)?.[0] ?? 0)
        : query.includes('max-width')
          ? width <= Number(query.match(/\d+/)?.[0] ?? 9999)
          : query.includes('hover: hover'),
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn()
  }));
}

function setupDefaultChatMocks(chat: ChatSummary): void {
  chatApiMock.getChat.mockResolvedValue(chat);
  chatApiMock.listInputs.mockResolvedValue([]);
  chatApiMock.getRecords.mockResolvedValue({ records: [], nextSequence: 0, hasMore: false });
  chatApiMock.getProjectContext.mockResolvedValue({ chatId: chat.chatId, authorized: true });
  chatApiMock.getDirectorySuggestions.mockResolvedValue({
    chatId: chat.chatId,
    scope: 'authorized-roots',
    suggestions: []
  });
  chatApiMock.getChatWorkspace.mockResolvedValue(makeWorkspace(chat));
  chatApiMock.getChatWorkspaceTree.mockResolvedValue({
    chatId: chat.chatId,
    status: 'ready',
    relativePath: '',
    totalEntries: 0,
    truncated: false,
    entries: []
  });
  chatApiMock.getResource.mockResolvedValue(SKILL_RESOURCE);
  chatApiMock.getSkillPackage.mockResolvedValue({
    manifest: {
      format: 'sidera-skill-v1',
      root: 'SKILL.md',
      files: [{ path: 'SKILL.md', size: 64, sha256: 'abc' }],
      totalBytes: 64,
      packageHash: 'pkg-cp2'
    },
    files: [
      {
        path: 'SKILL.md',
        encoding: 'utf8',
        content: '---\nname: code-review\ndescription: "只读代码与规范审查"\n---\n'
      }
    ]
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  setupViewportMatchMedia(1440);
  vi.stubGlobal('EventSource', FakeEventSource as unknown as typeof EventSource);
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn()
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('CHAT-POLISH-2 chat overview titles', () => {
  it('cleans skill/quote/shell prefixes, truncates at 34 characters and labels confirmed empty drafts', () => {
    expect(
      cleanChatTaskTitle('[Skill: review] > 旧引用\n> 第二行引用\n!npm test -- --watch')
    ).toBe('npm test -- --watch');
    expect(cleanChatTaskTitle('/cd /repo/next')).toBe('/repo/next');

    const chat = makeChat({ title: '核心工程师' });
    const long = '实现项目分组的自动任务标题并展示真实分支与 worktree 标记以及更多说明';
    const derived = deriveChatTaskTitle(chat, '核心工程师', long);
    expect(Array.from(derived).length).toBeLessThanOrEqual(34);
    expect(derived.endsWith('…')).toBe(true);

    expect(deriveChatTaskTitle(chat, '核心工程师', '')).toBe('新对话 · 核心工程师');
    expect(isDefaultChatTitle({ ...chat, title: '新对话' }, undefined)).toBe(true);
    expect(isDefaultChatTitle({ ...chat, title: '未命名任务' }, undefined)).toBe(true);
    expect(isDefaultChatTitle({ ...chat, title: '保留标题' }, '核心工程师')).toBe(false);
    expect(isConfirmedEmptyDraft(chat, '核心工程师', '')).toBe(true);
    expect(isConfirmedEmptyDraft(chat, '核心工程师', undefined)).toBe(false);
    expect(
      deriveChatTaskTitle({ ...chat, title: '我的任务' }, '核心工程师', '')
    ).toBe('我的任务');
  });
});

describe('CHAT-POLISH-2 sidebar', () => {
  it('renders semantic 16px status slots instead of repeated 26px avatar boxes', () => {
    const failed = makeChat({
      chatId: CHAT_ID,
      title: '失败会话',
      directory: '/repo/alpha',
      currentExecutionState: 'failed'
    });
    const running = makeChat({
      chatId: CHAT_ID_2,
      title: '运行会话',
      directory: '/repo/alpha',
      currentExecutionState: 'running'
    });
    const unread = makeChat({
      chatId: CHAT_ID_3,
      title: '未读会话',
      directory: '/repo/alpha',
      updatedAt: '2026-12-10T00:03:00.000Z'
    });
    const idle = makeChat({
      chatId: CHAT_ID_4,
      title: '空闲会话',
      directory: '/repo/alpha',
      updatedAt: '2026-12-10T00:02:00.000Z'
    });

    const { container } = render(
      <WorkbenchSidebar
        active="chats"
        chats={[failed, running, unread, idle]}
        roles={[BASE_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        unreadChatIds={new Set([unread.chatId])}
        firstMessageByChatId={{
          [failed.chatId]: '修复失败',
          [running.chatId]: '运行任务',
          [unread.chatId]: '未读任务',
          [idle.chatId]: '空闲任务'
        }}
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
      />
    );

    const row = (title: string) =>
      within(container).getByText(title).closest('.workbench-row-wrap') as HTMLElement;

    expect(
      row('失败会话').querySelector('.workbench-status-slot__icon[aria-label="执行失败"]')
    ).not.toBeNull();
    expect(within(row('运行会话')).getByLabelText('运行中')).toHaveClass('spin');
    expect(within(row('未读会话')).getByLabelText('未读')).toHaveClass('workbench-unread-dot');
    const idleAvatar = row('空闲会话').querySelector('.actor-avatar') as HTMLElement;
    expect(idleAvatar).not.toBeNull();
    expect(idleAvatar).toHaveStyle({ width: '14px', height: '14px' });
    expect(
      container.querySelector('.workbench-project-row__avatar .actor-avatar[style*="26px"]')
    ).toBeNull();
  });

  it('orders urgent projects first, real conversations before confirmed empty drafts, and keeps the worktree tree', () => {
    const urgent = makeChat({
      chatId: CHAT_ID,
      title: '紧急任务',
      directory: '/repo/alpha',
      currentExecutionState: 'failed',
      updatedAt: '2026-12-10T00:01:00.000Z'
    });
    const parent = makeChat({
      chatId: CHAT_ID_2,
      title: '父任务',
      directory: '/repo/alpha',
      updatedAt: '2026-12-10T00:05:00.000Z'
    });
    const child = makeChat({
      chatId: CHAT_ID_3,
      title: 'Worktree 子任务',
      directory: '/repo/alpha',
      parentChatId: parent.chatId,
      updatedAt: '2026-12-10T00:04:00.000Z'
    });
    const emptyDraft = makeChat({
      chatId: CHAT_ID_4,
      title: '核心工程师',
      directory: '/repo/alpha',
      updatedAt: '2026-12-10T00:06:00.000Z'
    });
    const beta = makeChat({
      chatId: CHAT_ID_5,
      title: 'Beta 任务',
      directory: '/repo/beta',
      updatedAt: '2026-12-10T00:10:00.000Z'
    });
    const daily = makeChat({
      chatId: '66666666-6666-4666-8666-666666666666',
      title: '日常任务',
      directory: undefined,
      updatedAt: '2026-12-10T00:20:00.000Z'
    });

    const { container } = render(
      <WorkbenchSidebar
        active="chats"
        chats={[daily, beta, emptyDraft, child, parent, urgent]}
        roles={[BASE_ROLE]}
        firstMessageByChatId={{
          [urgent.chatId]: '紧急任务',
          [parent.chatId]: '父任务',
          [child.chatId]: '子任务',
          [beta.chatId]: 'Beta 任务',
          [daily.chatId]: '日常任务'
        }}
        emptyFirstMessageByChatId={{ [emptyDraft.chatId]: emptyDraft.revision }}
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
      />
    );

    const groupNames = Array.from(
      container.querySelectorAll('.workbench-project-group__name')
    ).map((node) => node.textContent);
    expect(groupNames[0]).toBe('alpha');
    expect(groupNames[groupNames.length - 1]).toBe('日常对话');

    const alphaRows = Array.from(
      container.querySelectorAll('.workbench-project-group')[0]!.querySelectorAll(
        '.workbench-project-row__title'
      )
    ).map((node) => node.textContent);
    expect(alphaRows.indexOf('紧急任务')).toBeLessThan(alphaRows.indexOf('父任务'));
    expect(alphaRows[alphaRows.length - 1]).toBe('新对话 · 核心工程师');

    const childWrap = within(container)
      .getByText('Worktree 子任务')
      .closest('.workbench-row-wrap') as HTMLElement;
    expect(childWrap).toHaveClass('is-child');
    expect(childWrap.style.paddingLeft).toBe('18px');
  });

  it('opens a body portal todo preview without selecting the chat and closes it with Escape', async () => {
    const user = userEvent.setup();
    const onSelectChat = vi.fn();
    const chat = makeChat({ title: '待办会话', todoSummary: makeTodo() });

    render(
      <WorkbenchSidebar
        active="chats"
        chats={[chat]}
        roles={[BASE_ROLE]}
        firstMessageByChatId={{ [chat.chatId]: '待办任务' }}
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
        onSelectChat={onSelectChat}
      />
    );

    const pill = screen.getByRole('button', { name: '查看 待办会话 的待办清单' });
    expect(pill).toHaveTextContent('1/3');
    expect(pill).toHaveAttribute('data-todo-pill-chat-id', chat.chatId);
    await user.click(pill);
    expect(onSelectChat).not.toHaveBeenCalled();

    const dialog = await screen.findByRole('dialog', { name: '待办会话 的待办清单' });
    expect(dialog.parentElement).toBe(document.body);
    expect(within(dialog).getByText('读取配置')).toBeVisible();
    expect(within(dialog).getByText('实现导出')).toBeVisible();
    expect(within(dialog).getByText('补充测试')).toBeVisible();

    const list = dialog.querySelector('.workbench-todo-popover__list') as HTMLElement;
    fireEvent.scroll(list);
    expect(screen.getByRole('dialog', { name: '待办会话 的待办清单' })).toBeVisible();

    fireEvent.scroll(document.body);
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '待办会话 的待办清单' })).toBeNull()
    );
    await user.click(pill);
    await screen.findByRole('dialog', { name: '待办会话 的待办清单' });

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(pill).toHaveFocus();
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '待办会话 的待办清单' })).toBeNull()
    );
  });

  it('hides the todo pill while renaming and offsets it past a parent toggle', async () => {
    const user = userEvent.setup();
    const parent = makeChat({
      chatId: CHAT_ID,
      title: '父会话',
      directory: '/repo/alpha',
      todoSummary: makeTodo()
    });
    const child = makeChat({
      chatId: CHAT_ID_2,
      title: '子会话',
      directory: '/repo/alpha',
      parentChatId: parent.chatId
    });
    const { container } = render(
      <WorkbenchSidebar
        active="chats"
        chats={[parent, child]}
        roles={[BASE_ROLE]}
        firstMessageByChatId={{ [parent.chatId]: '父任务', [child.chatId]: '子任务' }}
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
      />
    );
    const parentRow = within(container).getByText('父会话').closest('.workbench-row-wrap') as HTMLElement;
    const pill = within(parentRow).getByRole('button', { name: '查看 父会话 的待办清单' });
    expect(pill).toHaveStyle({ left: '48px' });

    await user.dblClick(within(parentRow).getByText('父会话'));
    await waitFor(() => expect(container.querySelector('.workbench-todo-pill')).toBeNull());
  });

  it('does not add parent toggle offset when a child row itself has children', () => {
    const parent = makeChat({
      chatId: CHAT_ID,
      title: '祖先会话',
      directory: '/repo/alpha'
    });
    const child = makeChat({
      chatId: CHAT_ID_2,
      title: '中间子会话',
      directory: '/repo/alpha',
      parentChatId: parent.chatId,
      todoSummary: makeTodo()
    });
    const grandchild = makeChat({
      chatId: CHAT_ID_3,
      title: '孙会话',
      directory: '/repo/alpha',
      parentChatId: child.chatId
    });
    const { container } = render(
      <WorkbenchSidebar
        active="chats"
        chats={[parent, child, grandchild]}
        roles={[BASE_ROLE]}
        firstMessageByChatId={{
          [parent.chatId]: '祖先任务',
          [child.chatId]: '中间子任务',
          [grandchild.chatId]: '孙任务'
        }}
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
      />
    );
    const childRow = within(container)
      .getByText('中间子会话')
      .closest('.workbench-row-wrap') as HTMLElement;
    const childPill = within(childRow).getByRole('button', {
      name: '查看 中间子会话 的待办清单'
    });
    expect(childPill).toHaveStyle({ left: '45px' });
  });
});

describe('CHAT-POLISH-2 composer todo dock', () => {
  it('collapses to a 32px summary and expands the checklist', async () => {
    const user = userEvent.setup();
    const { container } = render(<ChatTodoDock summary={makeTodo()} />);
    const dock = screen.getByRole('region', { name: '待办事项' });
    const trigger = within(dock).getByRole('button', { name: /待办事项/ });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveTextContent('1/3');
    expect(trigger).toHaveTextContent('正在实现导出');

    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const list = dock.querySelector('.chat-todo-dock__list') as HTMLElement;
    expect(list).toBeVisible();
    expect(within(list).getByText('读取配置')).toBeVisible();
    expect(within(list).getByText('正在实现导出')).toBeVisible();
    expect(within(list).getByText('补充测试')).toBeVisible();

    await user.click(trigger);
    expect(list).not.toBeVisible();
    expect(container.querySelector('.chat-todo-dock')).not.toBeNull();
  });

  it('renders nothing without an active todo summary', () => {
    const { container } = render(<ChatTodoDock summary={undefined} />);
    expect(container.firstChild).toBeNull();
    const zero = render(
      <ChatTodoDock summary={{ ...makeTodo(), total: 0, completed: 0, items: [] }} />
    );
    expect(zero.container.firstChild).toBeNull();
  });
});

describe('CHAT-POLISH-2 activity summary and timeline', () => {
  it('maps todowrite/update_plan/update_steps to a readable todo step', () => {
    const step = classifySingleTool(
      makeTool({
        key: 'todo-1',
        name: 'todowrite',
        input: preview(
          JSON.stringify({
            todos: [
              { content: '读取配置', status: 'completed' },
              { content: '实现导出', status: 'in_progress', activeForm: '正在实现导出' },
              { content: '跳过项', status: 'cancelled' }
            ]
          }),
          'available'
        )
      })
    );
    expect(step.category).toBe('todo');
    expect(step.headline).toBe('更新待办清单 (1/2)');
    expect(step.todoItems).toHaveLength(2);

    const readStep = classifySingleTool(
      makeTool({
        key: 'read-1',
        name: 'read_file',
        input: preview('{"path":"src/cli.mjs"}', 'available')
      })
    );
    expect(readStep.headline).toBe('读取 cli.mjs');

    const summary = summarizeTurnActivity({
      tools: [
        step.tool,
        makeTool({ key: 'read-1', name: 'read_file', input: preview('{"path":"src/app.ts"}', 'available') })
      ],
      reasoning: '先看代码',
      isRunning: false,
      hasReplyText: true
    });
    expect(summary.countsByCategory.todo).toBe(1);
    expect(summary.settledSummaryLabel).toContain('思考并执行了 2 个步骤');
    expect(summary.settledSummaryLabel).toContain('待办 1');
  });

  it('isolates todo trackers per execution when toolCallId is reused', () => {
    const summary = extractTodoSummaryFromRecords(
      [
        {
          kind: 'tool.start',
          executionId: 'exec-a',
          data: {
            toolCallId: 'call-1',
            name: 'todowrite',
            input: JSON.stringify({ todos: [{ content: 'A', status: 'completed' }] })
          }
        },
        { kind: 'terminal', executionId: 'exec-a', data: { outcome: 'succeeded' } },
        {
          kind: 'tool.start',
          executionId: 'exec-b',
          data: { toolCallId: 'call-1', name: 'todowrite' }
        },
        {
          kind: 'tool.update',
          executionId: 'exec-b',
          data: {
            toolCallId: 'call-1',
            inputDelta: JSON.stringify({ todos: [{ content: 'B', status: 'pending' }] })
          }
        }
      ],
      '2026-12-10T00:00:00.000Z'
    );
    expect(summary).toMatchObject({
      total: 1,
      completed: 0,
      items: [{ content: 'B', status: 'pending' }]
    });
  });

  it('renders hairline steps without completed success badges, expands todo items and opens file previews', async () => {
    const user = userEvent.setup();
    const onOpenWorkspaceFile = vi.fn();
    const todoTool = makeTool({
      key: 'todo-1',
      name: 'todowrite',
      input: preview(
        JSON.stringify({
          todos: [
            { content: '读取配置', status: 'completed' },
            { content: '发布', status: 'pending' }
          ]
        }),
        'available'
      )
    });
    const readTool = makeTool({
      key: 'read-1',
      name: 'read_file',
      input: preview('{"path":"src/app.ts"}', 'available')
    });

    render(
      <TurnActivityTimeline
        trace={makeTrace([todoTool, readTool])}
        reasoning="先看代码"
        isRunning={false}
        hasReplyText
        chatDirectory="/repo/alpha"
        onOpenWorkspaceFile={onOpenWorkspaceFile}
      />
    );

    const trigger = screen.getByRole('button', { name: /思考并执行了 2 个步骤/ });
    expect(trigger).not.toHaveTextContent('成功');
    await user.click(trigger);

    const todoStep = screen.getByRole('button', { name: /更新待办清单 \(1\/2\)/ });
    await user.click(todoStep);
    expect(screen.getByText('读取配置')).toBeVisible();
    expect(screen.getByText('发布')).toBeVisible();
    expect(screen.queryByText('成功')).toBeNull();

    const fileButton = screen.getByRole('button', { name: '查看文件 src/app.ts' });
    expect(fileButton).toHaveTextContent('app.ts');
    const line = fileButton.closest('.turn-activity__step-line') as HTMLElement;
    expect(line.querySelector('.turn-activity__step-toggle')).toHaveTextContent('读取');
    expect(line.querySelector('.turn-activity__step-toggle')).not.toHaveTextContent('app.ts');
    expect(fileButton.nextElementSibling).toHaveClass('turn-activity__step-tail');
    await user.click(fileButton);
    expect(onOpenWorkspaceFile).toHaveBeenCalledWith(
      expect.objectContaining({ relativePath: 'src/app.ts' })
    );
  });

  it('shows a spinner and quiet progress while running', () => {
    const runningTool = makeTool({
      key: 'run-1',
      name: 'run_command',
      status: 'in_progress',
      ok: null,
      input: preview('{"command":"npm test"}', 'available')
    });
    const view = render(
      <TurnActivityTimeline
        trace={makeTrace([runningTool])}
        reasoning=""
        isRunning
        hasReplyText={false}
      />
    );
    const trigger = screen.getByRole('button', { expanded: false });
    expect(trigger).toHaveTextContent('已完成 0/1 步');
    expect(trigger.querySelector('.turn-activity__spinner')).not.toBeNull();
    expect(screen.queryByText('成功')).toBeNull();
    expect(screen.getByLabelText('最近工具步骤')).toBeVisible();

    view.rerender(
      <TurnActivityTimeline
        trace={makeTrace([runningTool])}
        reasoning=""
        isRunning
        hasReplyText
      />
    );
    expect(screen.queryByLabelText('最近工具步骤')).toBeNull();
  });

  it('hides empty output placeholders when a failed step already has error evidence', () => {
    const failed = makeTool({
      key: 'fail-1',
      name: 'run_command',
      status: 'failed',
      ok: false,
      input: preview('{"command":"npm run lint"}', 'available'),
      output: preview(null, 'missing'),
      error: preview('eslint failed', 'available')
    });
    render(
      <TurnActivityTimeline
        trace={makeTrace([failed])}
        reasoning=""
        isRunning={false}
        hasReplyText
        autoExpandFailed
      />
    );
    const trigger = screen.getByRole('button', { name: /执行了 1 个步骤/ });
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryByText('输出结果')).toBeNull();
    expect(screen.getByText('错误信息')).toBeVisible();
    expect(screen.getByText('eslint failed')).toBeVisible();
  });

  it('toggles details from trailing chevrons on file-chip and full-row steps without toggling on file chip click', async () => {
    const user = userEvent.setup();
    const onOpenWorkspaceFile = vi.fn();
    const readTool = makeTool({
      key: 'read-1',
      name: 'read_file',
      input: preview('{"path":"src/app.ts"}', 'available'),
      output: preview('const answer = 42;', 'available')
    });
    const commandTool = makeTool({
      key: 'cmd-1',
      name: 'run_command',
      input: preview('{"command":"npm test"}', 'available'),
      output: preview('all tests passed', 'available')
    });
    const todoTool = makeTool({
      key: 'todo-1',
      name: 'todowrite',
      input: preview(
        JSON.stringify({
          todos: [{ content: '完成检查', status: 'pending' }]
        }),
        'available'
      )
    });

    render(
      <TurnActivityTimeline
        trace={makeTrace([readTool, commandTool, todoTool])}
        reasoning=""
        isRunning={false}
        hasReplyText
        chatDirectory="/repo/alpha"
        onOpenWorkspaceFile={onOpenWorkspaceFile}
      />
    );

    await user.click(screen.getByRole('button', { name: /执行了 3 个步骤/ }));

    const fileButton = screen.getByRole('button', { name: '查看文件 src/app.ts' });
    const readLine = fileButton.closest('.turn-activity__step-line') as HTMLElement;
    const readToggle = readLine.querySelector('.turn-activity__step-toggle') as HTMLButtonElement;
    const readTail = readLine.querySelector('.turn-activity__step-tail') as HTMLElement;
    expect(readLine).toHaveClass('has-file-chip');
    expect(readToggle).not.toHaveClass('is-full');
    expect(readToggle).toHaveAttribute('aria-expanded', 'false');

    await user.click(fileButton);
    expect(onOpenWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(onOpenWorkspaceFile).toHaveBeenCalledWith(
      expect.objectContaining({ relativePath: 'src/app.ts' })
    );
    expect(readToggle).toHaveAttribute('aria-expanded', 'false');

    await user.click(readTail);
    expect(readToggle).toHaveAttribute('aria-expanded', 'true');
    expect(
      screen.getByText(
        (_text, element) =>
          element?.tagName === 'PRE' && element.textContent === 'const answer = 42;'
      )
    ).toBeVisible();
    expect(onOpenWorkspaceFile).toHaveBeenCalledTimes(1);

    await user.click(readLine.querySelector('.turn-activity__step-chevron') as HTMLElement);
    expect(readToggle).toHaveAttribute('aria-expanded', 'false');

    await user.click(readToggle);
    expect(readToggle).toHaveAttribute('aria-expanded', 'true');
    await user.click(readToggle);
    expect(readToggle).toHaveAttribute('aria-expanded', 'false');

    for (const [pattern, detailText] of [
      [/运行 npm test/, 'all tests passed'],
      [/更新待办清单 \(0\/1\)/, '完成检查']
    ] as const) {
      const toggle = screen.getByRole('button', { name: pattern });
      const line = toggle.closest('.turn-activity__step-line') as HTMLElement;
      const tail = toggle.querySelector('.turn-activity__step-tail') as HTMLElement;
      expect(line).not.toHaveClass('has-file-chip');
      expect(toggle).toHaveClass('is-full');
      expect(tail).not.toBeNull();
      expect(toggle).toHaveAttribute('aria-expanded', 'false');

      await user.click(tail);
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByText(detailText)).toBeVisible();

      await user.click(tail);
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
    }
  });

  it('omits the redundant available state badge on expanded blocks while preserving truncated and redacted badges', async () => {
    const user = userEvent.setup();
    const cmdTool = makeTool({
      key: 'cmd-preview-states',
      name: 'run_command',
      input: preview('{"command":"cat a.ts"}', 'available'),
      output: { state: 'truncated', format: 'text', text: 'line 1...', reason: 'content_limit_exceeded' },
      error: { state: 'redacted', format: 'text', text: null, reason: 'secret_redacted' }
    });

    render(
      <TurnActivityTimeline
        trace={makeTrace([cmdTool])}
        reasoning=""
        isRunning={false}
        hasReplyText
      />
    );

    await user.click(screen.getByRole('button', { name: /执行了 1 个步骤/ }));
    await user.click(screen.getByRole('button', { name: /运行 cat a\.ts/ }));

    expect(screen.queryByText('可用')).toBeNull();
    expect(screen.getByText('已截断')).toBeVisible();
    expect(screen.getByText('已脱敏')).toBeVisible();
  });
});

describe('CHAT-POLISH-2 ChatWorkspace integration', () => {
  it('derives the dock from live records, cleans the model header and keeps the execution record contract', async () => {
    const user = userEvent.setup();
    const chat = makeChat({
      title: '集成会话',
      directory: '/repo/alpha',
      currentExecutionState: 'succeeded'
    });
    setupDefaultChatMocks(chat);
    const input: ChatInput = {
      inputId: 'in-1',
      chatId: chat.chatId,
      kind: 'message',
      text: '实现导出',
      status: 'succeeded',
      queueOrder: 1,
      revision: 1,
      executionId: 'exec-1',
      createdAt: '2026-12-10T00:00:10.000Z',
      updatedAt: '2026-12-10T00:00:20.000Z'
    };
    const records: readonly ChatRecord[] = [
      {
        chatId: chat.chatId,
        sequence: 1,
        createdAt: '2026-12-10T00:00:10.000Z',
        kind: 'input.submitted',
        data: { inputId: 'in-1', text: '实现导出', projectRefs: [] }
      },
      {
        chatId: chat.chatId,
        sequence: 2,
        executionId: 'exec-1',
        createdAt: '2026-12-10T00:00:11.000Z',
        kind: 'tool.start',
        data: {
          toolCallId: 'todo-1',
          name: 'todowrite',
          input: JSON.stringify({
            todos: [
              { content: '读取配置', status: 'completed' },
              { content: '实现导出', status: 'in_progress', activeForm: '正在实现导出' },
              { content: '补充测试', status: 'pending' }
            ]
          })
        }
      },
      {
        chatId: chat.chatId,
        sequence: 3,
        executionId: 'exec-1',
        createdAt: '2026-12-10T00:00:12.000Z',
        kind: 'tool.result',
        data: { toolCallId: 'todo-1', ok: true, content: 'ok' }
      },
      {
        chatId: chat.chatId,
        sequence: 4,
        executionId: 'exec-1',
        createdAt: '2026-12-10T00:00:18.000Z',
        kind: 'reply.delta',
        data: { delta: '导出已实现。' }
      },
      {
        chatId: chat.chatId,
        sequence: 5,
        executionId: 'exec-1',
        createdAt: '2026-12-10T00:00:20.000Z',
        kind: 'terminal',
        data: { outcome: 'succeeded' }
      }
    ];
    chatApiMock.listInputs.mockResolvedValue([input]);
    chatApiMock.getRecords.mockResolvedValue({ records, nextSequence: 5, hasMore: false });
    chatApiMock.getExecution.mockResolvedValue({
      executionId: 'exec-1',
      chatId: chat.chatId,
      inputId: 'in-1',
      runtimeId: CODEX_RUNTIME.runtimeId,
      roleId: BASE_ROLE.roleId,
      roleRevision: BASE_ROLE.revision,
      state: 'succeeded',
      requestedModel: { providerId: 'openai', modelId: 'gpt-6.2-sol', variant: 'xhigh' },
      reportedModel: { providerId: 'openai', modelId: 'gpt-6.2-sol', variant: 'xhigh' },
      requestedThinking: { variant: 'xhigh' },
      startedAt: '2026-12-10T00:00:10.500Z',
      finishedAt: '2026-12-10T00:00:20.000Z'
    });

    render(
      <ChatWorkspace
        chat={chat}
        role={BASE_ROLE}
        roles={[BASE_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={[SKILL_RESOURCE]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    const dock = await screen.findByRole('region', { name: '待办事项' });
    const dockTrigger = within(dock).getByRole('button', { name: /待办事项/ });
    expect(dockTrigger).toHaveTextContent('1/3');
    expect(dockTrigger).toHaveTextContent('正在实现导出');

    await waitFor(() => {
      expect(document.querySelector('.assistant-role__model')?.textContent).toBe(
        'gpt-6.2-sol · xhigh'
      );
    });
    expect(document.querySelector('.assistant-role__model')).toHaveAttribute(
      'title',
      'openai / gpt-6.2-sol'
    );
    expect(document.querySelector('.assistant-role__model')?.textContent).not.toContain(
      'openai /'
    );

    const traceButton = screen.getByRole('button', { name: /执行记录/ });
    expect(traceButton).toHaveClass('execution-trace-trigger');
    await user.click(traceButton);
    expect(screen.getByRole('region', { name: '执行记录' })).toBeVisible();

    const timelineTrigger = screen.getByRole('button', { name: /执行了 1 个步骤/ });
    expect(timelineTrigger).not.toHaveTextContent('成功');
  });

  it('drops the default model variant noise and keeps explicit variants', async () => {
    const chat = makeChat({ title: '变体会话', directory: '/repo/alpha' });
    setupDefaultChatMocks(chat);
    const input: ChatInput = {
      inputId: 'in-1',
      chatId: chat.chatId,
      kind: 'message',
      text: '检查变体',
      status: 'succeeded',
      queueOrder: 1,
      revision: 1,
      executionId: 'exec-1',
      createdAt: '2026-12-10T00:00:10.000Z',
      updatedAt: '2026-12-10T00:00:20.000Z'
    };
    chatApiMock.listInputs.mockResolvedValue([input]);
    chatApiMock.getRecords.mockResolvedValue({
      records: [
        {
          chatId: chat.chatId,
          sequence: 1,
          createdAt: '2026-12-10T00:00:10.000Z',
          kind: 'input.submitted',
          data: { inputId: 'in-1', text: '检查变体', projectRefs: [] }
        },
        {
          chatId: chat.chatId,
          sequence: 2,
          executionId: 'exec-1',
          createdAt: '2026-12-10T00:00:18.000Z',
          kind: 'reply.delta',
          data: { delta: '已检查。' }
        },
        {
          chatId: chat.chatId,
          sequence: 3,
          executionId: 'exec-1',
          createdAt: '2026-12-10T00:00:20.000Z',
          kind: 'terminal',
          data: { outcome: 'succeeded' }
        }
      ],
      nextSequence: 3,
      hasMore: false
    });
    const execution = (variant: string) => ({
      executionId: 'exec-1',
      chatId: chat.chatId,
      inputId: 'in-1',
      runtimeId: CODEX_RUNTIME.runtimeId,
      roleId: BASE_ROLE.roleId,
      roleRevision: BASE_ROLE.revision,
      state: 'succeeded',
      requestedModel: { providerId: 'openai', modelId: 'gpt-6.2-sol', variant },
      reportedModel: { providerId: 'openai', modelId: 'gpt-6.2-sol', variant },
      requestedThinking: { variant: 'xhigh' },
      startedAt: '2026-12-10T00:00:10.500Z',
      finishedAt: '2026-12-10T00:00:20.000Z'
    });
    chatApiMock.getExecution.mockResolvedValue(execution('default'));
    const first = render(
      <ChatWorkspace
        chat={chat}
        role={BASE_ROLE}
        roles={[BASE_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={[SKILL_RESOURCE]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );
    await waitFor(() => {
      expect(document.querySelector('.assistant-role__model')?.textContent).toBe('gpt-6.2-sol');
    });
    expect(document.querySelector('.assistant-role__model')?.textContent).not.toContain(
      '· default'
    );
    first.unmount();

    chatApiMock.getExecution.mockResolvedValue(execution('high'));
    render(
      <ChatWorkspace
        chat={chat}
        role={BASE_ROLE}
        roles={[BASE_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={[SKILL_RESOURCE]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );
    await waitFor(() => {
      expect(document.querySelector('.assistant-role__model')?.textContent).toBe(
        'gpt-6.2-sol · high'
      );
    });
  });

  it('falls back to chat.todoSummary when loaded records contain no todo tool', async () => {
    const chat = makeChat({
      title: '回退会话',
      directory: '/repo/alpha',
      todoSummary: makeTodo({ total: 2, completed: 2, inProgress: 0, activeText: undefined, items: [
        { content: '准备发布', status: 'completed' },
        { content: '归档记录', status: 'completed' }
      ] })
    });
    setupDefaultChatMocks(chat);
    render(
      <ChatWorkspace
        chat={chat}
        role={BASE_ROLE}
        roles={[BASE_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={[SKILL_RESOURCE]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );
    const dock = await screen.findByRole('region', { name: '待办事项' });
    const trigger = within(dock).getByRole('button', { name: /待办事项/ });
    expect(trigger).toHaveTextContent('2/2');
  });

  it('renders positive Pin icon and aria-pressed on the chat header pin toggle in both states', async () => {
    const unpinnedChat = makeChat({ title: '置顶图标检查', directory: '/repo/alpha', pinnedAt: undefined });
    setupDefaultChatMocks(unpinnedChat);

    const first = render(
      <ChatWorkspace
        chat={unpinnedChat}
        role={BASE_ROLE}
        roles={[BASE_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={[SKILL_RESOURCE]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    const unpinnedBtn = await screen.findByRole('button', { name: '置顶对话' });
    expect(unpinnedBtn).toHaveAttribute('aria-pressed', 'false');
    expect(unpinnedBtn).not.toHaveClass('is-pinned');
    expect(unpinnedBtn.querySelector('.lucide-pin')).not.toBeNull();
    expect(unpinnedBtn.querySelector('.lucide-pin-off')).toBeNull();
    first.unmount();

    const pinnedChat = makeChat({
      title: '置顶图标检查',
      directory: '/repo/alpha',
      pinnedAt: '2026-12-11T00:00:00.000Z'
    });
    setupDefaultChatMocks(pinnedChat);
    render(
      <ChatWorkspace
        chat={pinnedChat}
        role={BASE_ROLE}
        roles={[BASE_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={[SKILL_RESOURCE]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    const pinnedBtn = await screen.findByRole('button', { name: '取消置顶对话' });
    expect(pinnedBtn).toHaveAttribute('aria-pressed', 'true');
    expect(pinnedBtn).toHaveClass('is-pinned');
    expect(pinnedBtn.querySelector('.lucide-pin')).not.toBeNull();
    expect(pinnedBtn.querySelector('.lucide-pin-off')).toBeNull();
  });

  it('uses Code2 instead of ExternalLink for open-in-editor actions in file preview and markdown links', async () => {
    chatApiMock.getChatWorkspaceFilePreviewText.mockResolvedValue({
      relativePath: 'src/app.ts',
      content: 'export const ok = true;\n',
      truncated: false,
      sizeBytes: 24
    });

    const previewView = render(
      <WorkspaceFilePreviewPane
        chatId={CHAT_ID}
        chatDirectory="/repo/alpha"
        target={{ relativePath: 'src/app.ts' }}
        onBack={vi.fn()}
        onAddProjectRef={vi.fn()}
      />
    );
    const editorBtn = await screen.findByRole('button', { name: '在编辑器打开' });
    expect(editorBtn.querySelector('.lucide-code-2')).not.toBeNull();
    expect(editorBtn.querySelector('.lucide-external-link')).toBeNull();
    previewView.unmount();

    render(
      <MarkdownFileLink
        target={{ relativePath: 'src/app.ts' }}
        chatId={CHAT_ID}
        chatDirectory="/repo/alpha"
        onOpenWorkspaceFile={vi.fn()}
      />
    );
    fireEvent.contextMenu(screen.getByRole('button', { name: 'src/app.ts' }));
    const menuOpenBtn = await screen.findByRole('menuitem', { name: '在外部编辑器打开' });
    expect(menuOpenBtn.querySelector('.lucide-code-2')).not.toBeNull();
    expect(menuOpenBtn.querySelector('.lucide-external-link')).toBeNull();
  });
});
