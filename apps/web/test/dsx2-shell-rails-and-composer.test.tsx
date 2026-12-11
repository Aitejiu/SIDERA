// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  SIDERA_LAYOUT_PREFS_STORAGE_KEY
} from '../src/app/workbenchLayoutPrefs.js';
import {
  activeContextUsageFromRecords,
  compactedEntries
} from '../src/features/chat/chatRecords.js';
import { clearChatDraft } from '../src/features/chat/draft.js';
import {
  clearContextRestartIntents,
  setContextRestartIntent
} from '../src/features/chat/contextRestartIntent.js';
import type {
  ChatRecord,
  ChatSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  listChats: vi.fn(),
  listRoles: vi.fn(),
  listRuntimeConfigs: vi.fn(),
  listRuntimesWithPreferences: vi.fn(),
  listRuntimes: vi.fn(),
  listCredentials: vi.fn(),
  listResources: vi.fn(),
  discoverRuntimes: vi.fn(),
  getRuntimeStatus: vi.fn(),
  getRole: vi.fn(),
  resolveRole: vi.fn(),
  createChat: vi.fn(),
  getChat: vi.fn(),
  listInputs: vi.fn(),
  getRecords: vi.fn(),
  getProjectContext: vi.fn(),
  getDirectorySuggestions: vi.fn(),
  getChatWorkspace: vi.fn(),
  getChatWorkspaceTree: vi.fn(),
  submitInput: vi.fn(),
  updateSettings: vi.fn(),
  compactChat: vi.fn(),
  browseWorkspaceDirectories: vi.fn()
}));

const actualApi = vi.hoisted(() => ({
  browseWorkspaceDirectories: undefined as unknown,
  compactChat: undefined as unknown
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  actualApi.browseWorkspaceDirectories = actual.chatApi.browseWorkspaceDirectories;
  actualApi.compactChat = actual.chatApi.compactChat;
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      ...api
    },
    listAllInputs: (chatId: string, signal?: AbortSignal) =>
      api.listInputs(chatId, 0, 200, signal),
    listAllRecords: async (chatId: string, signal?: AbortSignal) => {
      const page = await api.getRecords(chatId, 0, 200, signal);
      return page.records;
    }
  };
});

const { App } = await import('../src/App.js');
const { ChatWorkspace } = await import('../src/features/chat/ChatWorkspace.js');
const { ChatDraftHero } = await import('../src/features/chat/ChatDraftHero.js');
const { PermissionModeMenu } = await import('../src/features/chat/PermissionModeMenu.js');
const { WorkspaceDirectoryPicker } = await import(
  '../src/features/chat/WorkspaceDirectoryPicker.js'
);

const SAFE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>';

const CODEX_RUNTIME: RuntimeInstallation = {
  runtimeId: '11111111-1111-4111-8111-111111111111',
  kind: 'codex',
  executablePath: '/opt/homebrew/bin/codex',
  version: 'v0.104.0',
  brand: { name: 'Codex CLI', icon: SAFE_SVG, icons: { light: SAFE_SVG, dark: SAFE_SVG } },
  capabilities: {
    execution: { status: 'supported', reasonCode: 'oar-execution', constraints: { images: true } },
    interactiveTerminal: { status: 'supported', reasonCode: 'herdr-core-ready', constraints: {} },
    permissionModes: {
      status: 'supported',
      reasonCode: 'oar-permission-modes',
      constraints: {
        supportedModes: ['full-access', 'auto', 'accept-edits', 'plan', 'inherit'],
        defaultMode: 'full-access'
      }
    },
    manualCompaction: {
      status: 'supported',
      reasonCode: 'oar-manual-compaction',
      constraints: { activeTurn: false }
    }
  },
  registeredAt: '2026-12-01T00:00:00.000Z'
};

const CLAUDE_RESTRICTED_RUNTIME: RuntimeInstallation = {
  runtimeId: '22222222-2222-4222-8222-222222222222',
  kind: 'claude',
  executablePath: '/opt/homebrew/bin/claude',
  version: 'v2.1.0',
  brand: { name: 'Claude Code', icon: SAFE_SVG, icons: { light: SAFE_SVG, dark: SAFE_SVG } },
  capabilities: {
    execution: { status: 'supported', reasonCode: 'oar-execution', constraints: { images: true } },
    interactiveTerminal: { status: 'unsupported', reasonCode: 'protocol_only', constraints: {} },
    permissionModes: {
      status: 'supported',
      reasonCode: 'oar-permission-modes',
      constraints: {
        supportedModes: ['full-access', 'auto', 'accept-edits', 'plan'],
        defaultMode: 'full-access'
      }
    },
    manualCompaction: {
      status: 'unsupported',
      reasonCode: 'compaction_unsupported',
      constraints: { reason: 'protocol_unsupported' }
    }
  },
  registeredAt: '2026-12-01T00:00:00.000Z'
};

const CODEX_CONFIG: RuntimeConfigSummary = {
  runtimeConfigId: '33333333-3333-4333-8333-333333333333',
  name: 'Codex Studio',
  description: '',
  runtimeId: CODEX_RUNTIME.runtimeId,
  revision: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  archived: false,
  authSource: 'native_current',
  credentialIds: [],
  missing: [],
  runnable: true
};

const CLAUDE_CONFIG: RuntimeConfigSummary = {
  runtimeConfigId: '44444444-4444-4444-8444-444444444444',
  name: 'Claude Restricted',
  description: '',
  runtimeId: CLAUDE_RESTRICTED_RUNTIME.runtimeId,
  revision: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  archived: false,
  authSource: 'native_current',
  credentialIds: [],
  missing: [],
  runnable: true
};

const CODEX_ROLE: RoleSummary = {
  roleId: '55555555-5555-4555-8555-555555555555',
  name: '全栈架构师',
  description: '负责核心架构与代码实现',
  instructions: '',
  revision: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  archived: false,
  runtimeConfigId: CODEX_CONFIG.runtimeConfigId,
  model: { providerId: 'openai', modelId: 'gpt-6' },
  thinking: { variant: 'high' },
  permissionMode: 'full-access',
  resources: [],
  missing: [],
  runnable: true
};

const CLAUDE_ROLE: RoleSummary = {
  roleId: '66666666-6666-4666-8666-666666666666',
  name: '独立审校员',
  description: '代码审查与计划校验',
  instructions: '',
  revision: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  archived: false,
  runtimeConfigId: CLAUDE_CONFIG.runtimeConfigId,
  model: { providerId: 'anthropic', modelId: 'claude-4.5' },
  permissionMode: 'plan',
  resources: [],
  missing: [],
  runnable: true
};

const ARCHIVED_ROLE: RoleSummary = {
  ...CODEX_ROLE,
  roleId: '77777777-7777-4777-8777-777777777777',
  name: '已归档角色',
  archived: true
};

const CHAT_ID_1 = '88888888-8888-4888-8888-888888888888';

function makeChat(overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    chatId: CHAT_ID_1,
    roleId: CODEX_ROLE.roleId,
    title: 'DSX-2 主对话',
    directory: '/repos/workbench',
    status: 'active',
    queuePaused: false,
    settings: {},
    revision: 3,
    nativeSessionRef: { runtimeId: CODEX_RUNTIME.runtimeId, sessionId: 'sess-dsx2' },
    createdAt: '2026-12-05T01:00:00.000Z',
    updatedAt: '2026-12-05T02:00:00.000Z',
    ...overrides
  };
}

function stubViewport(width = 1440) {
  window.innerWidth = width;
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: query.includes('max-width: 959px')
        ? width < 960
        : query.includes('max-width: 1119px')
          ? width < 1120
          : false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn()
    }))
  );
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  clearChatDraft(CHAT_ID_1);
  clearContextRestartIntents();
  window.history.replaceState({}, '', '/chats');
  stubViewport(1440);
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise<Response>(() => {}))
  );

  const chat1 = makeChat();
  api.listChats.mockResolvedValue([chat1]);
  api.listRoles.mockResolvedValue([CODEX_ROLE, CLAUDE_ROLE, ARCHIVED_ROLE]);
  api.listRuntimeConfigs.mockResolvedValue([CODEX_CONFIG, CLAUDE_CONFIG]);
  api.listRuntimesWithPreferences.mockResolvedValue({
    installations: [CODEX_RUNTIME, CLAUDE_RESTRICTED_RUNTIME],
    preferences: {}
  });
  api.listRuntimes.mockResolvedValue([CODEX_RUNTIME, CLAUDE_RESTRICTED_RUNTIME]);
  api.listCredentials.mockResolvedValue([]);
  api.listResources.mockResolvedValue([]);
  api.discoverRuntimes.mockResolvedValue({ candidates: [], syncedAt: null });
  api.getChat.mockResolvedValue(chat1);
  api.listInputs.mockResolvedValue([]);
  api.getRecords.mockResolvedValue({ records: [], hasMore: false, nextSequence: 0 });
  api.browseWorkspaceDirectories.mockResolvedValue({
    authorized: false,
    currentPath: null,
    parentPath: null,
    roots: [],
    directories: []
  });
  api.getProjectContext.mockResolvedValue({
    chatId: CHAT_ID_1,
    authorized: true,
    workspaceDirectory: '/repos/workbench'
  });
  api.getDirectorySuggestions.mockResolvedValue({
    chatId: CHAT_ID_1,
    scope: 'authorized-roots',
    suggestions: [{ path: '/repos/workbench', label: 'workbench' }],
    truncated: false
  });
  api.getChatWorkspace.mockResolvedValue({
    chatId: CHAT_ID_1,
    status: 'ready',
    workspaceDirectory: '/repos/workbench',
    directoryName: 'workbench',
    projectContextAuthorized: true,
    isGitRepo: true,
    git: {
      branch: 'feat/dsx2',
      detached: false,
      headShortSha: 'abc1234',
      repoRoot: '/repos/workbench',
      isWorktree: false,
      ahead: 0,
      behind: 0,
      statusAvailable: true,
      dirtySummary: {
        total: 3,
        staged: 1,
        unstaged: 2,
        modified: 2,
        added: 0,
        deleted: 0,
        renamed: 0,
        untracked: 1,
        conflicted: 0
      },
      changedFiles: []
    }
  });
  api.getChatWorkspaceTree.mockResolvedValue({
    chatId: CHAT_ID_1,
    status: 'ready',
    relativePath: '',
    totalEntries: 0,
    truncated: false,
    entries: []
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('DSX-2 global collapsible sidebar, chat mini-rails & non-chat isolation', () => {
  it('collapses global primary nav 188px <-> 52px and persists globalSidebarCollapsed, while isolating non-chat tabs cleanly', async () => {
    const user = userEvent.setup();
    render(<App />);

    await screen.findByText('DSX-2 主对话');
    const globalAside = document.querySelector('#global-sidebar') as HTMLElement;
    expect(globalAside).toHaveAttribute('data-collapsed', 'false');
    expect(document.documentElement.style.getPropertyValue('--global-sidebar-width')).toBe('188px');
    expect(document.querySelector('#workbench-sidebar')).toBeInTheDocument();

    // Collapse global primary nav -> 52px icon rail
    await user.click(screen.getByRole('button', { name: '收起主导航' }));
    expect(globalAside).toHaveAttribute('data-collapsed', 'true');
    expect(document.documentElement.style.getPropertyValue('--global-sidebar-width')).toBe('52px');
    const stored = JSON.parse(localStorage.getItem(SIDERA_LAYOUT_PREFS_STORAGE_KEY) ?? '{}');
    expect(stored.globalSidebarCollapsed).toBe(true);

    // Non-chat routes (智能体 / 运行时 / 连接 / 技能库) preserve global rail and render ZERO chat rails/drawers
    const primaryNav = screen.getByRole('navigation', { name: '主导航' });
    await user.click(within(primaryNav).getByRole('button', { name: '智能体' }));
    await waitFor(() => expect(window.location.pathname).toBe('/roles'));
    expect(document.querySelector('#global-sidebar')).toBeInTheDocument();
    expect(document.querySelector('#workbench-sidebar')).toBeNull();
    expect(document.querySelector('.chat-left-mini-rail')).toBeNull();
    expect(document.querySelector('.chat-right-mini-rail')).toBeNull();
    expect(document.querySelector('.chat-workspace-drawer')).toBeNull();

    // Expand global nav back -> 188px
    await user.click(screen.getByRole('button', { name: '展开主导航' }));
    expect(globalAside).toHaveAttribute('data-collapsed', 'false');
    expect(document.documentElement.style.getPropertyValue('--global-sidebar-width')).toBe('188px');
  });

  it('switches desktop Chat left rail into 44px mini-rail with enabled agent shortcuts and right rail into 40px tool rail with workspace badges', async () => {
    window.history.replaceState({}, '', `/chats/${CHAT_ID_1}`);
    const user = userEvent.setup();
    render(<App />);

    await screen.findByRole('button', { name: '收起会话侧栏' });
    // Right mini-rail appears when drawer is collapsed on desktop
    const rightMiniRail = await screen.findByRole('complementary', { name: '工作区工具缩略栏' });
    expect(within(rightMiniRail).getByRole('button', { name: '打开 Git 变更面板' })).toHaveTextContent('3');
    expect(
      within(rightMiniRail).queryByRole('button', { name: '打开项目终端面板' })
    ).toBeNull();

    // Opening the panel from the mini-rail keeps only the workspace file/Git/diff tabs.
    await user.click(within(rightMiniRail).getByRole('button', { name: '打开 Git 变更面板' }));
    const drawer = await screen.findByRole('complementary', { name: '工作区文件与 Git 变更' });
    expect(within(drawer).getByRole('tab', { name: '文件' })).toBeVisible();
    expect(within(drawer).getByRole('tab', { name: /Git 变更/ })).toBeVisible();
    expect(within(drawer).getByRole('tab', { name: '变更对比' })).toBeVisible();
    expect(within(drawer).queryByRole('tab', { name: '终端' })).toBeNull();
    expect(within(drawer).queryByText('项目终端')).toBeNull();

    // Collapse drawer -> 40px right mini-rail returns without a terminal tool.
    await user.click(within(drawer).getByRole('button', { name: '收起工作区面板' }));
    const collapsedRight = await screen.findByRole('complementary', { name: '工作区工具缩略栏' });
    expect(
      within(collapsedRight).queryByRole('button', { name: '打开项目终端面板' })
    ).toBeNull();

    // Collapse Chat left rail -> 44px left mini-rail displays enabled roles (excludes archived role)
    await user.click(screen.getByRole('button', { name: '收起会话侧栏' }));
    const leftMiniRail = await screen.findByRole('complementary', { name: '对话与智能体缩略栏' });
    expect(within(leftMiniRail).queryByRole('button', { name: /已归档角色/ })).toBeNull();
    const codexMiniBtn = within(leftMiniRail).getByRole('button', { name: '全栈架构师（1 个对话）' });
    expect(codexMiniBtn).toHaveAttribute('aria-current', 'true');

    // Role with 0 active chats opens the zero-persistence draft hero for that role
    const claudeMiniBtn = within(leftMiniRail).getByRole('button', { name: '独立审校员（0 个对话）' });
    await user.click(claudeMiniBtn);
    await screen.findByRole('heading', { name: '独立审校员' });
    expect(window.location.pathname).toBe('/chats/new');
  });
});

describe('DSX-2 WorkspaceDirectoryPicker, PermissionModeMenu, ContextUsageRing & compaction', () => {
  it('supports visual directory drill-down, role switching and permission pre-selection before the first send', async () => {
    const user = userEvent.setup();
    const onCreated = vi.fn();
    api.createChat.mockResolvedValue(
      makeChat({ roleId: CLAUDE_ROLE.roleId, directory: '/repos/sidera', title: '检查实现' })
    );
    api.submitInput.mockImplementation(
      async (chatId: string, input: { inputId: string }) => ({
        inputId: input.inputId,
        chatId,
        status: 'accepted'
      })
    );
    api.browseWorkspaceDirectories
      .mockResolvedValueOnce({
        authorized: true,
        currentPath: '/repos',
        parentPath: '/',
        roots: [{ name: 'repos', path: '/repos' }],
        directories: [{ name: 'sidera', path: '/repos/sidera' }]
      })
      .mockResolvedValueOnce({
        authorized: true,
        currentPath: '/repos/sidera',
        parentPath: '/repos',
        roots: [{ name: 'repos', path: '/repos' }],
        directories: []
      });

    render(
      <ChatDraftHero
        roles={[CODEX_ROLE, CLAUDE_ROLE]}
        configs={[CODEX_CONFIG, CLAUDE_CONFIG]}
        runtimes={[CODEX_RUNTIME, CLAUDE_RESTRICTED_RUNTIME]}
        loading={false}
        error={null}
        onCreated={onCreated}
        onCancel={vi.fn()}
      />
    );

    // Open visual directory picker and drill into /repos/sidera
    await user.click(screen.getByRole('button', { name: '选择工作区目录' }));
    const dirDialog = await screen.findByRole('dialog', { name: '选择工作区目录' });
    await user.click(within(dirDialog).getByRole('button', { name: 'sidera' }));
    await waitFor(() =>
      expect(within(dirDialog).getByText('/repos/sidera')).toBeVisible()
    );
    await user.click(within(dirDialog).getByRole('button', { name: '选定此目录' }));
    expect(screen.getByRole('button', { name: '选择工作区目录' })).toHaveTextContent('sidera');

    // Switch role to Claude (which defaults to 'plan' and does NOT support 'inherit')
    await user.click(screen.getByRole('button', { name: '切换当前智能体' }));
    await user.click(screen.getByRole('option', { name: /独立审校员/ }));
    const permBtn = screen.getByRole('button', { name: '权限模式' });
    expect(permBtn).toHaveTextContent('只读规划');
    await user.click(permBtn);
    const permMenu = await screen.findByRole('menu', { name: '权限模式选择' });
    expect(within(permMenu).getByRole('menuitemradio', { name: /继承本机配置/ })).toBeDisabled();
    await user.click(within(permMenu).getByRole('menuitemradio', { name: /自动接受编辑/ }));

    await user.type(
      screen.getByRole('textbox', { name: '给 独立审校员 发消息' }),
      '检查实现{Enter}'
    );
    await waitFor(() =>
      expect(api.createChat).toHaveBeenCalledWith({
        roleId: CLAUDE_ROLE.roleId,
        title: '检查实现',
        directory: '/repos/sidera',
        permissionMode: 'accept-edits'
      })
    );
    expect(api.submitInput).toHaveBeenCalledWith(
      CHAT_ID_1,
      expect.objectContaining({ kind: 'message', text: '检查实现' })
    );
    expect(onCreated).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: CHAT_ID_1 })
    );
  });

  it('handles unauthorized directory browse gracefully with manual absolute path input in the draft hero', async () => {
    const user = userEvent.setup();
    const onCreated = vi.fn();
    api.createChat.mockResolvedValue(
      makeChat({ roleId: CODEX_ROLE.roleId, directory: '/tmp/custom-ws', title: '自定义目录' })
    );
    api.submitInput.mockImplementation(
      async (chatId: string, input: { inputId: string }) => ({
        inputId: input.inputId,
        chatId,
        status: 'accepted'
      })
    );
    api.browseWorkspaceDirectories.mockResolvedValueOnce({
      authorized: false,
      currentPath: null,
      parentPath: null,
      roots: [],
      directories: []
    });

    render(
      <ChatDraftHero
        roles={[CODEX_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        loading={false}
        error={null}
        onCreated={onCreated}
        onCancel={vi.fn()}
      />
    );

    await user.click(screen.getByRole('button', { name: '选择工作区目录' }));
    const dirDialog = await screen.findByRole('dialog', { name: '选择工作区目录' });
    expect(within(dirDialog).getByText(/未授权可视化目录浏览/)).toBeVisible();
    const absInput = within(dirDialog).getByLabelText('自定义工作区绝对路径');
    await user.type(absInput, '/tmp/custom-ws');
    await user.click(within(dirDialog).getByRole('button', { name: '确定' }));
    await user.type(
      screen.getByRole('textbox', { name: '给 全栈架构师 发消息' }),
      '自定义目录{Enter}'
    );
    await waitFor(() =>
      expect(api.createChat).toHaveBeenCalledWith({
        roleId: CODEX_ROLE.roleId,
        title: '自定义目录',
        directory: '/tmp/custom-ws'
      })
    );
    expect(onCreated).toHaveBeenCalled();
  });

  it('projects active contextUsage across chat.context_boundary, updates permission mode via API, and renders chat.compacted divider while locking inputs during compaction', async () => {
    const chat = makeChat();
    const baseRecords: readonly ChatRecord[] = [
      {
        chatId: CHAT_ID_1,
        sequence: 1,
        kind: 'usage',
        data: { contextTokens: 150000, contextWindow: 200000 },
        createdAt: '2026-12-05T01:01:00.000Z'
      },
      {
        chatId: CHAT_ID_1,
        sequence: 2,
        kind: 'chat.context_boundary',
        data: {
          kind: 'context_restarted',
          operationId: 'op-reset-1',
          unavailableInputId: 'in-1',
          unavailableExecutionId: 'ex-1',
          reasonCode: 'session_resume_not_found'
        },
        createdAt: '2026-12-05T01:02:00.000Z'
      },
      {
        chatId: CHAT_ID_1,
        sequence: 3,
        kind: 'usage',
        data: { contextTokens: 48000, contextWindow: 200000 },
        createdAt: '2026-12-05T01:03:00.000Z'
      }
    ];
    expect(activeContextUsageFromRecords(baseRecords, CHAT_ID_1)).toEqual({
      contextTokens: 48000,
      contextWindow: 200000
    });

    api.getChat.mockResolvedValue(chat);
    api.getRecords.mockResolvedValue({
      records: baseRecords,
      hasMore: false,
      nextSequence: 3
    });

    const user = userEvent.setup();
    render(
      <ChatWorkspace
        chat={chat}
        role={CODEX_ROLE}
        roles={[CODEX_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    // No '/ 命令' chrome button
    expect(screen.queryByRole('button', { name: '斜杠命令' })).toBeNull();

    // Context usage ring renders 24% (48,000 / 200,000)
    const ringBtn = await screen.findByRole('button', { name: '上下文占用与压缩' });
    expect(ringBtn).toHaveTextContent('24%');
    expect(ringBtn).toHaveAttribute('title', '上下文占用：48,000 / 200,000 tokens');

    // Switch permission mode via /permission slash command -> PUT /api/chats/:id/settings
    const updatedChat = makeChat({
      revision: 4,
      settings: { permissionMode: 'auto' }
    });
    api.updateSettings.mockImplementationOnce(async () => {
      api.getChat.mockResolvedValue(updatedChat);
      return updatedChat;
    });
    const textarea = screen.getByLabelText('给 全栈架构师 发消息');
    await user.type(textarea, '/permission auto');
    expect((textarea as HTMLTextAreaElement).value).toBe('/permission auto');
    await user.keyboard('{Enter}');

    await waitFor(() =>
      expect(api.updateSettings).toHaveBeenCalledWith(CHAT_ID_1, {
        expectedRevision: 3,
        permissionMode: 'auto'
      })
    );
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '权限模式' })).toHaveTextContent('Auto')
    );

    // Clicking compact locks new messages while pending, then renders chat.compacted divider
    let resolveCompact!: (value: unknown) => void;
    api.compactChat.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCompact = resolve;
        })
    );
    await user.click(ringBtn);
    const ctxDialog = await screen.findByRole('dialog', { name: '上下文占用' });
    await user.click(within(ctxDialog).getByRole('button', { name: /立即压缩上下文/ }));

    expect(await screen.findByText(/正在压缩上下文，压缩完成前暂不可发送新消息/)).toBeVisible();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();

    const compactedRecords: readonly ChatRecord[] = [
      ...baseRecords,
      {
        chatId: CHAT_ID_1,
        sequence: 4,
        kind: 'chat.compacted',
        data: {
          operationId: 'op-compact-1',
          nativeSessionRef: { runtimeId: CODEX_RUNTIME.runtimeId, sessionId: 'sess-dsx2' },
          contextUsage: { contextTokens: 12000, contextWindow: 200000 }
        },
        createdAt: '2026-12-05T01:04:00.000Z'
      }
    ];
    expect(compactedEntries(compactedRecords, CHAT_ID_1)).toHaveLength(1);
    api.getRecords.mockResolvedValue({
      records: compactedRecords,
      hasMore: false,
      nextSequence: 4
    });

    resolveCompact({
      operationId: 'op-compact-1',
      chatId: CHAT_ID_1,
      status: 'completed',
      nativeSessionRef: { runtimeId: CODEX_RUNTIME.runtimeId, sessionId: 'sess-dsx2' },
      contextUsage: { contextTokens: 12000, contextWindow: 200000 }
    });

    await waitFor(() => {
      expect(screen.getByText('已压缩上下文')).toBeVisible();
      expect(screen.getByRole('button', { name: '上下文占用与压缩' })).toHaveTextContent('6%');
    });
  });

  it('disables compaction on unsupported runtime and preserves history/draft on 409 compaction_unconfirmed receipt', async () => {
    const unsupportedChat = makeChat({ roleId: CLAUDE_ROLE.roleId });
    api.getChat.mockResolvedValue(unsupportedChat);
    api.getRecords.mockResolvedValue({
      records: [
        {
          chatId: CHAT_ID_1,
          sequence: 1,
          kind: 'usage',
          data: { contextTokens: 20000, contextWindow: 100000 },
          createdAt: '2026-12-05T01:01:00.000Z'
        }
      ],
      hasMore: false,
      nextSequence: 1
    });

    const user = userEvent.setup();
    const { rerender } = render(
      <ChatWorkspace
        chat={unsupportedChat}
        role={CLAUDE_ROLE}
        roles={[CODEX_ROLE, CLAUDE_ROLE]}
        configs={[CODEX_CONFIG, CLAUDE_CONFIG]}
        runtimes={[CODEX_RUNTIME, CLAUDE_RESTRICTED_RUNTIME]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    await user.click(await screen.findByRole('button', { name: '上下文占用与压缩' }));
    const dialog = await screen.findByRole('dialog', { name: '上下文占用' });
    expect(within(dialog).getByRole('button', { name: /立即压缩上下文/ })).toBeDisabled();
    expect(within(dialog).getByText('当前运行时不支持手动压缩。')).toBeVisible();

    // HTTP 409 compaction_unconfirmed decoded cleanly by real chatApi.compactChat
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: 'compaction_unconfirmed',
          message: 'Manual context compaction outcome is unconfirmed.',
          data: {
            operationId: '00000000-0000-4000-8000-000000000001',
            chatId: CHAT_ID_1,
            status: 'unconfirmed',
            reasonCode: 'compaction_unconfirmed',
            nativeSessionRef: { runtimeId: CODEX_RUNTIME.runtimeId, sessionId: 'sess-dsx2' }
          }
        }),
        { status: 409, headers: { 'content-type': 'application/json' } }
      )
    );
    vi.stubGlobal('fetch', fetchSpy);
    const decoded = await (actualApi.compactChat as (id: string, op: string) => Promise<unknown>)(
      CHAT_ID_1,
      '00000000-0000-4000-8000-000000000001'
    );
    expect(decoded).toMatchObject({
      status: 'unconfirmed',
      reasonCode: 'compaction_unconfirmed'
    });

    // Switch back to supported Codex runtime and verify unconfirmed UI error preserves draft & omits false divider
    const supportedChat = makeChat({ roleId: CODEX_ROLE.roleId });
    api.getChat.mockResolvedValue(supportedChat);
    api.compactChat.mockResolvedValueOnce(decoded);
    rerender(
      <ChatWorkspace
        chat={supportedChat}
        role={CODEX_ROLE}
        roles={[CODEX_ROLE, CLAUDE_ROLE]}
        configs={[CODEX_CONFIG, CLAUDE_CONFIG]}
        runtimes={[CODEX_RUNTIME, CLAUDE_RESTRICTED_RUNTIME]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );
    const composer = await screen.findByLabelText('给 全栈架构师 发消息');
    await user.type(composer, '保留未发送草稿');
    await user.click(screen.getByRole('button', { name: '上下文占用与压缩' }));
    const openDlg = await screen.findByRole('dialog', { name: '上下文占用' });
    await user.click(within(openDlg).getByRole('button', { name: /立即压缩上下文/ }));

    expect(
      await screen.findByText('上下文压缩结果未确认，历史记录已完整保留')
    ).toBeVisible();
    expect((composer as HTMLTextAreaElement).value).toBe('保留未发送草稿');
    expect(screen.queryByText('已压缩上下文')).toBeNull();
  });

  it('DSX2-R1-01: blocks ordinary and slash-as-ordinary sends while permission update settles, preserves draft, and handles success & failure rollback', async () => {
    const baseChat = makeChat({ settings: {} });
    api.getChat.mockResolvedValue(baseChat);
    let resolvePerm!: (chat: ChatSummary) => void;
    let rejectPerm!: (err: Error) => void;
    api.updateSettings.mockImplementationOnce(
      () =>
        new Promise<ChatSummary>((resolve) => {
          resolvePerm = resolve;
        })
    );

    const user = userEvent.setup();
    render(
      <ChatWorkspace
        chat={baseChat}
        role={CODEX_ROLE}
        roles={[CODEX_ROLE, CLAUDE_ROLE]}
        configs={[CODEX_CONFIG, CLAUDE_CONFIG]}
        runtimes={[CODEX_RUNTIME, CLAUDE_RESTRICTED_RUNTIME]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    const composer = await screen.findByLabelText('给 全栈架构师 发消息');
    await user.type(composer, '待切换权限后再发送的普通消息');

    await user.click(screen.getByRole('button', { name: '权限模式' }));
    const menu = await screen.findByRole('menu', { name: '权限模式选择' });
    await user.click(within(menu).getByRole('menuitemradio', { name: /只读规划/ }));

    expect(
      await screen.findByText(/正在更新权限模式，确认完成前暂不可发送新消息/)
    ).toBeVisible();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
    await user.keyboard('{Enter}');
    expect(api.submitInput).not.toHaveBeenCalled();
    expect((composer as HTMLTextAreaElement).value).toBe('待切换权限后再发送的普通消息');

    // Unknown slash + "作为普通消息发送" must also stay gated while permission update is in flight
    await user.clear(composer);
    await user.type(composer, '/unknowncmd');
    const ordinaryBtn = await screen.findByRole('button', { name: '作为普通消息发送' });
    expect(ordinaryBtn).toBeDisabled();
    await user.click(ordinaryBtn);
    expect(api.submitInput).not.toHaveBeenCalled();

    // Deferred settlement unlocks send and reflects authoritative mode
    const updatedChat = makeChat({ revision: 4, settings: { permissionMode: 'plan' } });
    api.getChat.mockResolvedValue(updatedChat);
    resolvePerm(updatedChat);

    await waitFor(() =>
      expect(screen.getByRole('button', { name: '权限模式' })).toHaveTextContent('只读规划')
    );
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '作为普通消息发送' })).toBeEnabled()
    );

    // Failed update rolls back display, reports error, and releases gate without losing draft
    api.updateSettings.mockImplementationOnce(
      () =>
        new Promise<ChatSummary>((_resolve, reject) => {
          rejectPerm = reject;
        })
    );
    await user.clear(composer);
    await user.type(composer, '权限失败也保留这段草稿');
    await user.click(screen.getByRole('button', { name: '权限模式' }));
    const menu2 = await screen.findByRole('menu', { name: '权限模式选择' });
    await user.click(within(menu2).getByRole('menuitemradio', { name: /智能批准/ }));

    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
    rejectPerm(new Error('network_timeout'));

    expect(await screen.findByText(/权限模式更新失败：network_timeout/)).toBeVisible();
    expect(screen.getByRole('button', { name: '权限模式' })).toHaveTextContent('只读规划');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '发送消息' })).toBeEnabled()
    );
    expect((composer as HTMLTextAreaElement).value).toBe('权限失败也保留这段草稿');
  });

  it('DSX2-R1-02: disables bottom WorkspaceDirectoryPicker during running turn and compaction with explicit busy reasons', async () => {
    const runningChat = makeChat({
      currentInputId: 'in-run-1',
      currentExecutionId: 'ex-run-1',
      currentExecutionState: 'running'
    });
    api.getChat.mockResolvedValue(runningChat);

    const user = userEvent.setup();
    const { rerender } = render(
      <ChatWorkspace
        chat={runningChat}
        role={CODEX_ROLE}
        roles={[CODEX_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    const dirBtn = await screen.findByRole('button', { name: '切换工作区目录' });
    expect(dirBtn).toBeDisabled();
    expect(dirBtn).toHaveAttribute(
      'title',
      '当前对话正在执行中，请等待本轮结束后切换目录。'
    );

    // Settle turn -> directory picker re-enables; starting compaction disables it again
    const idleChat = makeChat();
    api.getChat.mockResolvedValue(idleChat);
    api.getRecords.mockResolvedValue({
      records: [
        {
          chatId: CHAT_ID_1,
          sequence: 1,
          kind: 'usage',
          data: { contextTokens: 10000, contextWindow: 100000 },
          createdAt: '2026-12-05T01:01:00.000Z'
        }
      ],
      hasMore: false,
      nextSequence: 1
    });
    rerender(
      <ChatWorkspace
        chat={idleChat}
        role={CODEX_ROLE}
        roles={[CODEX_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    await waitFor(() =>
      expect(screen.getByRole('button', { name: '切换工作区目录' })).toBeEnabled()
    );

    let resolveCompact!: (value: unknown) => void;
    api.compactChat.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCompact = resolve;
        })
    );
    await user.click(await screen.findByRole('button', { name: '上下文占用与压缩' }));
    const ctxDialog = await screen.findByRole('dialog', { name: '上下文占用' });
    await user.click(within(ctxDialog).getByRole('button', { name: /立即压缩上下文/ }));

    expect(screen.getByRole('button', { name: '切换工作区目录' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '切换工作区目录' })).toHaveAttribute(
      'title',
      '正在压缩上下文，请稍候再切换工作区目录。'
    );

    resolveCompact({
      operationId: 'op-done',
      chatId: CHAT_ID_1,
      status: 'completed',
      nativeSessionRef: { runtimeId: CODEX_RUNTIME.runtimeId, sessionId: 'sess-dsx2' }
    });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '切换工作区目录' })).toBeEnabled()
    );
  });

  it('DSX2-R1-03: fails closed on unknown runtime permissionModes capability until capabilities load', async () => {
    const partialRuntime: RuntimeInstallation = {
      ...CODEX_RUNTIME,
      capabilities: {}
    };
    const onSelect = vi.fn();
    const user = userEvent.setup();
    const { rerender } = render(
      <ChatDraftHero
        roles={[{ ...CODEX_ROLE, permissionMode: 'plan' }]}
        configs={[CODEX_CONFIG]}
        runtimes={[]}
        loading={false}
        error={null}
        onCreated={vi.fn()}
        onCancel={vi.fn()}
      />
    );

    await user.click(screen.getByRole('button', { name: '权限模式' }));
    let menu = await screen.findByRole('menu', { name: '权限模式选择' });
    expect(within(menu).getByRole('menuitemradio', { name: /全自动/ })).toBeEnabled();
    expect(within(menu).getByRole('menuitemradio', { name: /智能批准/ })).toBeDisabled();
    expect(within(menu).getByRole('menuitemradio', { name: /自动接受编辑/ })).toBeDisabled();
    const planItem = within(menu).getByRole('menuitemradio', { name: /只读规划/ });
    expect(planItem).toBeDisabled();
    expect(planItem).toHaveAttribute('aria-checked', 'true');
    expect(
      within(menu).getAllByText('正在加载或未确认运行时权限能力').length
    ).toBeGreaterThanOrEqual(4);

    // Partial runtime omitting capabilities.permissionModes also stays conservative
    rerender(
      <PermissionModeMenu
        value="full-access"
        supportedModes={null}
        onSelect={onSelect}
      />
    );
    await user.click(screen.getByRole('button', { name: '权限模式' }));
    menu = await screen.findByRole('menu', { name: '权限模式选择' });
    expect(within(menu).getByRole('menuitemradio', { name: /自动接受编辑/ })).toBeDisabled();
    await user.click(within(menu).getByRole('menuitemradio', { name: /自动接受编辑/ }));
    expect(onSelect).not.toHaveBeenCalled();

    // Settled capabilities unlock verified modes
    const resolvedChat = makeChat();
    api.getChat.mockResolvedValue(resolvedChat);
    rerender(
      <ChatWorkspace
        chat={resolvedChat}
        role={CODEX_ROLE}
        roles={[CODEX_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[partialRuntime]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );
    const input = await screen.findByLabelText('给 全栈架构师 发消息');
    await user.type(input, '/permission plan{Enter}');
    expect(
      await screen.findByText('正在加载或未确认运行时权限能力，暂无法切换该权限模式。')
    ).toBeVisible();
    expect(api.updateSettings).not.toHaveBeenCalled();
  });

  it('DSX2-R1-04: disables /compact inside slash menu with inline reason and preserves draft on click or Enter', async () => {
    const claudeChat = makeChat({ roleId: CLAUDE_ROLE.roleId, nativeSessionRef: undefined });
    api.getChat.mockResolvedValue(claudeChat);

    const user = userEvent.setup();
    const { rerender } = render(
      <ChatWorkspace
        chat={claudeChat}
        role={CLAUDE_ROLE}
        roles={[CODEX_ROLE, CLAUDE_ROLE]}
        configs={[CODEX_CONFIG, CLAUDE_CONFIG]}
        runtimes={[CODEX_RUNTIME, CLAUDE_RESTRICTED_RUNTIME]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    const input = (await screen.findByLabelText('给 独立审校员 发消息')) as HTMLTextAreaElement;
    await user.type(input, '/com');
    const compactOption = await screen.findByRole('option', { name: /\/compact/ });
    expect(compactOption).toHaveAttribute('aria-disabled', 'true');
    expect(within(compactOption).getByText('当前运行时不支持手动压缩')).toBeVisible();

    await user.click(compactOption);
    await user.keyboard('{Enter}');
    expect(input.value).toBe('/com');
    expect(api.compactChat).not.toHaveBeenCalled();

    // Supported runtime without nativeSessionRef yet shows the session-missing reason
    const freshCodexChatId = '99999999-9999-4999-8999-999999999999';
    clearChatDraft(freshCodexChatId);
    const freshCodexChat = makeChat({
      chatId: freshCodexChatId,
      roleId: CODEX_ROLE.roleId,
      nativeSessionRef: undefined
    });
    api.getChat.mockResolvedValue(freshCodexChat);
    rerender(
      <ChatWorkspace
        chat={freshCodexChat}
        role={CODEX_ROLE}
        roles={[CODEX_ROLE, CLAUDE_ROLE]}
        configs={[CODEX_CONFIG, CLAUDE_CONFIG]}
        runtimes={[CODEX_RUNTIME, CLAUDE_RESTRICTED_RUNTIME]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    const codexInput = (await screen.findByLabelText('给 全栈架构师 发消息')) as HTMLTextAreaElement;
    await user.type(codexInput, '/com');
    const freshOption = await screen.findByRole('option', { name: /\/compact/ });
    expect(freshOption).toHaveAttribute('aria-disabled', 'true');
    expect(within(freshOption).getByText('发送首轮消息后可压缩上下文')).toBeVisible();
    await user.keyboard('{Tab}');
    expect(codexInput.value).toBe('/com');
  });

  it('DSX2-R1-05: constrains directory and permission popovers within narrow stage & composer bounds', async () => {
    const origInnerWidth = window.innerWidth;
    const origInnerHeight = window.innerHeight;
    window.innerWidth = 390;
    window.innerHeight = 844;
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function mockRect(this: HTMLElement) {
        if (this.classList.contains('chat-workspace-stage')) {
          return new DOMRect(0, 0, 390, 844);
        }
        if (this.classList.contains('composer')) {
          return new DOMRect(18, 680, 354, 120);
        }
        if (this.classList.contains('composer-picker-anchor')) {
          return new DOMRect(210, 748, 86, 28);
        }
        return new DOMRect(0, 0, 0, 0);
      });

    try {
      const user = userEvent.setup();
      render(
        <div className="chat-workspace-stage">
          <div className="composer">
            <WorkspaceDirectoryPicker value="/repos/workbench" onSelect={vi.fn()} />
            <PermissionModeMenu
              value="auto"
              supportedModes={new Set(['full-access', 'auto'])}
              onSelect={vi.fn()}
            />
          </div>
        </div>
      );

      await user.click(screen.getByRole('button', { name: '选择工作区目录' }));
      const dirPopover = await screen.findByRole('dialog', { name: '选择工作区目录' });
      const dirLeft = Number.parseFloat(dirPopover.style.left);
      const dirWidth = Number.parseFloat(dirPopover.style.width);
      // The portal popover is fixed to the viewport and keeps a 12px safe edge.
      expect(dirPopover.parentElement).toBe(document.body);
      expect(dirPopover).toHaveStyle({ position: 'fixed' });
      expect(dirLeft).toBeGreaterThanOrEqual(12);
      expect(dirLeft + dirWidth).toBeLessThanOrEqual(390 - 12);
      expect(dirWidth).toBeLessThanOrEqual(390 - 24);

      await user.click(screen.getByRole('button', { name: '关闭目录选择' }));
      await user.click(screen.getByRole('button', { name: '权限模式' }));
      const permMenu = await screen.findByRole('menu', { name: '权限模式选择' });
      const permLeft = Number.parseFloat(permMenu.style.left);
      const permWidth = Number.parseFloat(permMenu.style.width);
      expect(210 + permLeft).toBeGreaterThanOrEqual(18);
      expect(210 + permLeft + permWidth).toBeLessThanOrEqual(372);
    } finally {
      rectSpy.mockRestore();
      window.innerWidth = origInnerWidth;
      window.innerHeight = origInnerHeight;
    }
  });

  it('DSX2-R3: blocks /compact in slash menu & context ring during preparing turn (currentInputId without executionId), queued inputs, and pending context restart without clearing draft', async () => {
    const busyReason = '当前轮或排队控制尚未完成，请等待结束后再压缩上下文。';
    const preparingChat = makeChat({
      currentInputId: 'in-prep-1',
      currentExecutionId: undefined,
      currentExecutionState: undefined
    });
    api.getChat.mockResolvedValue(preparingChat);
    api.getRecords.mockResolvedValue({
      records: [
        {
          chatId: CHAT_ID_1,
          sequence: 1,
          kind: 'usage',
          data: { contextTokens: 40000, contextWindow: 200000 },
          createdAt: '2026-12-05T01:01:00.000Z'
        }
      ],
      hasMore: false,
      nextSequence: 1
    });

    const user = userEvent.setup();
    const { rerender } = render(
      <ChatWorkspace
        chat={preparingChat}
        role={CODEX_ROLE}
        roles={[CODEX_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    const input = (await screen.findByLabelText('给 全栈架构师 发消息')) as HTMLTextAreaElement;
    await user.type(input, '/com');
    const prepCompactOption = await screen.findByRole('option', { name: /\/compact/ });
    expect(prepCompactOption).toHaveAttribute('aria-disabled', 'true');
    expect(within(prepCompactOption).getByText(busyReason)).toBeVisible();

    await user.click(prepCompactOption);
    await user.keyboard('{Enter}');
    expect(input.value).toBe('/com');
    expect(api.compactChat).not.toHaveBeenCalled();

    // ContextUsageRing compact button must also be disabled with the same reason
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: '上下文占用与压缩' }));
    const ctxDlg = await screen.findByRole('dialog', { name: '上下文占用' });
    expect(within(ctxDlg).getByRole('button', { name: /立即压缩上下文/ })).toBeDisabled();
    expect(within(ctxDlg).getByText(busyReason)).toBeVisible();

    // Queued / open input (pending) with null chat pointers must still disable /compact
    const queuedChatId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    clearChatDraft(queuedChatId);
    const queuedChat = makeChat({ chatId: queuedChatId });
    api.getChat.mockResolvedValue(queuedChat);
    api.listInputs.mockResolvedValue([
      {
        inputId: 'in-queued-1',
        chatId: queuedChatId,
        kind: 'message',
        text: 'queued msg',
        status: 'pending',
        queueOrder: 1,
        revision: 1,
        createdAt: '2026-12-05T01:02:00.000Z',
        updatedAt: '2026-12-05T01:02:00.000Z'
      }
    ]);
    api.getRecords.mockResolvedValue({
      records: [
        {
          chatId: queuedChatId,
          sequence: 1,
          kind: 'usage',
          data: { contextTokens: 40000, contextWindow: 200000 },
          createdAt: '2026-12-05T01:01:00.000Z'
        }
      ],
      hasMore: false,
      nextSequence: 1
    });
    rerender(
      <ChatWorkspace
        chat={queuedChat}
        role={CODEX_ROLE}
        roles={[CODEX_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    const queuedInput = (await screen.findByLabelText('给 全栈架构师 发消息')) as HTMLTextAreaElement;
    await user.type(queuedInput, '/com');
    const queuedCompactOption = await screen.findByRole('option', { name: /\/compact/ });
    expect(queuedCompactOption).toHaveAttribute('aria-disabled', 'true');
    expect(within(queuedCompactOption).getByText(busyReason)).toBeVisible();
    await user.keyboard('{Enter}');
    expect(queuedInput.value).toBe('/com');
    expect(api.compactChat).not.toHaveBeenCalled();

    // Pending contextRestartIntent on an otherwise idle chat also blocks /compact
    const restartChatId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    clearChatDraft(restartChatId);
    const savedRestart = setContextRestartIntent({
      chatId: restartChatId,
      operationId: '00000000-0000-4000-8000-000000000011',
      expectedRevision: 3,
      expectedNativeSessionRef: { runtimeId: CODEX_RUNTIME.runtimeId, sessionId: 'sess-dsx2' },
      expectedDirectory: '/repos/workbench',
      unavailableInputId: '00000000-0000-4000-8000-000000000012',
      unavailableOperationId: '00000000-0000-4000-8000-000000000013',
      roleId: CODEX_ROLE.roleId,
      phase: 'unknown'
    });
    expect(savedRestart).toBe(true);
    const restartChat = makeChat({ chatId: restartChatId });
    api.getChat.mockResolvedValue(restartChat);
    api.listInputs.mockResolvedValue([]);
    api.getRecords.mockResolvedValue({
      records: [
        {
          chatId: restartChatId,
          sequence: 1,
          kind: 'usage',
          data: { contextTokens: 40000, contextWindow: 200000 },
          createdAt: '2026-12-05T01:01:00.000Z'
        }
      ],
      hasMore: false,
      nextSequence: 1
    });
    rerender(
      <ChatWorkspace
        chat={restartChat}
        role={CODEX_ROLE}
        roles={[CODEX_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    const restartInput = (await screen.findByLabelText('给 全栈架构师 发消息')) as HTMLTextAreaElement;
    await user.type(restartInput, '/com');
    const restartCompactOption = await screen.findByRole('option', { name: /\/compact/ });
    expect(restartCompactOption).toHaveAttribute('aria-disabled', 'true');
    expect(
      within(restartCompactOption).getByText('重新开始上下文待核对，暂不能压缩上下文。')
    ).toBeVisible();
    await user.keyboard('{Enter}');
    expect(restartInput.value).toBe('/com');
    expect(api.compactChat).not.toHaveBeenCalled();
  });
});
