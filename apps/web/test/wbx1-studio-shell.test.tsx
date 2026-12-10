// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { StrictMode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ChatSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from '../src/features/chat/types.js';
import {
  DEFAULT_SIDERA_LAYOUT_PREFS,
  LEFT_SIDEBAR_WIDTH_DEFAULT,
  LEFT_SIDEBAR_WIDTH_MAX,
  LEFT_SIDEBAR_WIDTH_MIN,
  RIGHT_PANEL_WIDTH_DEFAULT,
  RIGHT_PANEL_WIDTH_MAX,
  RIGHT_PANEL_WIDTH_MIN,
  SIDERA_LAYOUT_PREFS_STORAGE_KEY,
  applyWorkbenchLayoutPrefsToDocument,
  loadWorkbenchLayoutPrefs,
  normalizeWorkbenchLayoutPrefs,
  resolveEffectiveWorkbenchWidths,
  saveWorkbenchLayoutPrefs
} from '../src/app/workbenchLayoutPrefs.js';
import { PaneResizeHandle } from '../src/app/PaneResizeHandle.js';
import { ChatWorkspace } from '../src/features/chat/ChatWorkspace.js';

const api = vi.hoisted(() => ({
  listChats: vi.fn(),
  listRoles: vi.fn(),
  listRuntimeConfigs: vi.fn(),
  listRuntimesWithPreferences: vi.fn(),
  listRuntimes: vi.fn(),
  listCredentials: vi.fn(),
  listResources: vi.fn(),
  getRole: vi.fn(),
  resolveRole: vi.fn(),
  createChat: vi.fn(),
  getChat: vi.fn(),
  listInputs: vi.fn(),
  getRecords: vi.fn(),
  getProjectContext: vi.fn(),
  getChatWorkspace: vi.fn(),
  submitInput: vi.fn()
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

const { App } = await import('../src/App.js');

const SAFE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>';

const codexRuntime: RuntimeInstallation = {
  runtimeId: 'rt-codex',
  kind: 'codex',
  executablePath: '/opt/homebrew/bin/codex',
  version: 'v0.104.0',
  brand: { name: 'Codex CLI', icon: SAFE_SVG, icons: { light: SAFE_SVG, dark: SAFE_SVG } },
  capabilities: {
    execution: { status: 'supported', reasonCode: 'oar-execution', constraints: { images: true } }
  },
  registeredAt: '2026-12-01T00:00:00.000Z'
};

const opencodeRuntime: RuntimeInstallation = {
  runtimeId: 'rt-opencode',
  kind: 'opencode',
  executablePath: '/opt/homebrew/bin/opencode',
  version: 'v1.21.0',
  brand: { name: 'OpenCode', icon: SAFE_SVG, icons: { light: SAFE_SVG, dark: SAFE_SVG } },
  capabilities: {
    execution: { status: 'supported', reasonCode: 'oar-execution', constraints: { images: true } }
  },
  registeredAt: '2026-12-01T00:00:00.000Z'
};

const codexConfig: RuntimeConfigSummary = {
  runtimeConfigId: 'cfg-codex',
  name: 'Codex 默认',
  description: '',
  runtimeId: codexRuntime.runtimeId,
  revision: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  archived: false,
  authSource: 'native_current',
  credentialIds: [],
  missing: [],
  runnable: true
};

const opencodeConfig: RuntimeConfigSummary = {
  runtimeConfigId: 'cfg-opencode',
  name: 'OpenCode 默认',
  description: '',
  runtimeId: opencodeRuntime.runtimeId,
  revision: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  archived: false,
  authSource: 'native_current',
  credentialIds: [],
  missing: [],
  runnable: true
};

const architectRole: RoleSummary = {
  roleId: 'role-architect',
  name: '架构设计师',
  description: '负责系统方案',
  instructions: '',
  revision: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  archived: false,
  runtimeConfigId: codexConfig.runtimeConfigId,
  resources: [],
  missing: [],
  runnable: true
};

const reviewerRole: RoleSummary = {
  roleId: 'role-reviewer',
  name: '代码审查员',
  description: '负责独立审查',
  instructions: '',
  revision: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  archived: false,
  runtimeConfigId: opencodeConfig.runtimeConfigId,
  resources: [],
  missing: [],
  runnable: true
};

const archivedRole: RoleSummary = {
  roleId: 'role-archived',
  name: '已归档助手',
  description: '',
  instructions: '',
  revision: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  archived: true,
  resources: [],
  missing: [],
  runnable: false
};

const chatAlpha: ChatSummary = {
  chatId: 'chat-alpha',
  roleId: architectRole.roleId,
  title: '重构三列工作台',
  directory: '/Users/dev/sidera',
  status: 'active',
  queuePaused: false,
  settings: {},
  revision: 1,
  currentExecutionState: 'running',
  createdAt: '2026-12-04T08:00:00.000Z',
  updatedAt: '2026-12-05T09:10:00.000Z'
};

const chatLegacy: ChatSummary = {
  chatId: 'chat-legacy',
  roleId: archivedRole.roleId,
  title: '历史归档会话',
  status: 'active',
  queuePaused: true,
  settings: {},
  revision: 1,
  createdAt: '2026-12-02T08:00:00.000Z',
  updatedAt: '2026-12-03T10:00:00.000Z'
};

function stubMatchMedia(options: { dark?: boolean; narrow?: boolean; overlay?: boolean } = {}) {
  const listeners = new Map<string, Set<(e: MediaQueryListEvent) => void>>();
  const state = {
    dark: Boolean(options.dark),
    narrow: Boolean(options.narrow),
    overlay: Boolean(options.overlay ?? options.narrow)
  };
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      get matches() {
        if (query === '(prefers-color-scheme: dark)') return state.dark;
        if (query === '(max-width: 959px)') return state.narrow;
        if (query === '(max-width: 1119px)') return state.overlay;
        return false;
      },
      media: query,
      onchange: null,
      addEventListener: (_type: string, cb: (e: MediaQueryListEvent) => void) => {
        const set = listeners.get(query) ?? new Set();
        set.add(cb);
        listeners.set(query, set);
      },
      removeEventListener: (_type: string, cb: (e: MediaQueryListEvent) => void) => {
        listeners.get(query)?.delete(cb);
      },
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn()
    }))
  );
  return {
    emit(query: string, matches: boolean) {
      if (query === '(prefers-color-scheme: dark)') state.dark = matches;
      if (query === '(max-width: 959px)') state.narrow = matches;
      if (query === '(max-width: 1119px)') state.overlay = matches;
      const event = { matches, media: query } as MediaQueryListEvent;
      for (const cb of listeners.get(query) ?? []) {
        cb(event);
      }
    }
  };
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState({}, '', '/chats');
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.frameStyle;
  delete document.documentElement.dataset.chatWidth;
  document.documentElement.style.cssText = '';

  api.listChats.mockResolvedValue([chatAlpha, chatLegacy]);
  api.listRoles.mockResolvedValue([architectRole, reviewerRole, archivedRole]);
  api.listRuntimeConfigs.mockResolvedValue([codexConfig, opencodeConfig]);
  api.listRuntimesWithPreferences.mockResolvedValue({
    installations: [codexRuntime, opencodeRuntime],
    preferences: {}
  });
  api.listRuntimes.mockResolvedValue([codexRuntime, opencodeRuntime]);
  api.listCredentials.mockResolvedValue([]);
  api.listResources.mockResolvedValue([]);
  api.getRole.mockImplementation(async (roleId: string) =>
    roleId === reviewerRole.roleId ? reviewerRole : architectRole
  );
  api.resolveRole.mockResolvedValue({
    role: { roleId: architectRole.roleId, revision: 1 },
    scopeId: architectRole.roleId,
    settings: {},
    fieldSources: {},
    runnable: true,
    missing: []
  });
  api.createChat.mockResolvedValue({
    chatId: 'chat-created-1',
    roleId: reviewerRole.roleId,
    title: '新对话',
    status: 'active',
    queuePaused: false,
    settings: {},
    revision: 1,
    createdAt: '2026-12-05T09:20:00.000Z',
    updatedAt: '2026-12-05T09:20:00.000Z'
  });
  api.getChat.mockResolvedValue(chatAlpha);
  api.listInputs.mockResolvedValue([]);
  api.getRecords.mockResolvedValue({ records: [], nextSequence: 0, hasMore: false });
  api.getProjectContext.mockResolvedValue({ authorized: false });
  api.getChatWorkspace.mockResolvedValue({ status: 'no_directory' });
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState({}, '', '/');
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('workbenchLayoutPrefs', () => {
  it('provides workspace defaults, normalizes legacy layout values, clamps bounds, and recovers from corrupted JSON', () => {
    expect(loadWorkbenchLayoutPrefs()).toEqual(DEFAULT_SIDERA_LAYOUT_PREFS);

    window.localStorage.setItem(SIDERA_LAYOUT_PREFS_STORAGE_KEY, '{corrupted json');
    expect(loadWorkbenchLayoutPrefs()).toEqual(DEFAULT_SIDERA_LAYOUT_PREFS);

    window.localStorage.setItem(SIDERA_LAYOUT_PREFS_STORAGE_KEY, '[1, 2, 3]');
    expect(loadWorkbenchLayoutPrefs()).toEqual(DEFAULT_SIDERA_LAYOUT_PREFS);

    const normalized = normalizeWorkbenchLayoutPrefs({
      theme: 'dark',
      frameStyle: 'islands',
      chatWidth: 'wide',
      sidebarGrouping: 'recent',
      leftSidebarOpen: false,
      leftSidebarWidth: 999,
      rightPanelWidth: 50,
      rightPanelLayout: 'split-terminal',
      rightTerminalRatio: 2.5
    });
    expect(normalized).toEqual({
      theme: 'dark',
      frameStyle: 'islands',
      chatWidth: 'wide',
      sidebarGrouping: 'recent',
      globalSidebarCollapsed: false,
      leftSidebarOpen: false,
      leftSidebarWidth: LEFT_SIDEBAR_WIDTH_MAX,
      rightPanelWidth: RIGHT_PANEL_WIDTH_MIN,
      rightPanelLayout: 'tabs'
    });

    // Unified dual-column clamp guarantees >=380px center stage across docked combinations
    expect(
      resolveEffectiveWorkbenchWidths({
        viewportWidth: 1120,
        leftDocked: true,
        rightDocked: true,
        preferredLeft: 360,
        preferredRight: 560,
        frameStyle: 'flush'
      })
    ).toEqual({
      leftWidth: 360,
      rightWidth: 372,
      maxLeft: 360,
      maxRight: 372
    });

    expect(
      resolveEffectiveWorkbenchWidths({
        viewportWidth: 1120,
        leftDocked: true,
        rightDocked: true,
        preferredLeft: 360,
        preferredRight: 560,
        frameStyle: 'islands'
      })
    ).toEqual({
      leftWidth: 360,
      rightWidth: 352,
      maxLeft: 360,
      maxRight: 352
    });

    expect(
      resolveEffectiveWorkbenchWidths({
        viewportWidth: 1280,
        globalRailWidth: 188,
        leftDocked: true,
        rightDocked: true,
        preferredLeft: 360,
        preferredRight: 560,
        frameStyle: 'flush'
      })
    ).toEqual({
      leftWidth: 360,
      rightWidth: 344,
      maxLeft: 360,
      maxRight: 344
    });

    expect(
      resolveEffectiveWorkbenchWidths({
        viewportWidth: 1280,
        leftDocked: true,
        rightDocked: false,
        preferredLeft: 100,
        preferredRight: 500,
        frameStyle: 'flush'
      })
    ).toEqual({
      leftWidth: LEFT_SIDEBAR_WIDTH_MIN,
      rightWidth: 500,
      maxLeft: LEFT_SIDEBAR_WIDTH_MAX,
      maxRight: RIGHT_PANEL_WIDTH_MAX
    });

    // Single write-path validation returns normalized prefs cleanly
    const persisted = saveWorkbenchLayoutPrefs({
      ...DEFAULT_SIDERA_LAYOUT_PREFS,
      leftSidebarWidth: 999
    });
    expect(persisted.leftSidebarWidth).toBe(LEFT_SIDEBAR_WIDTH_MAX);
  });

  it('syncs data-theme, system preference, frameStyle, chatWidth and CSS variables to document', () => {
    stubMatchMedia({ dark: true });
    const resolved = applyWorkbenchLayoutPrefsToDocument(
      {
        ...DEFAULT_SIDERA_LAYOUT_PREFS,
        theme: 'system',
        frameStyle: 'islands',
        chatWidth: 'wide',
        leftSidebarWidth: 300,
        rightPanelWidth: 400
      },
      document
    );
    expect(resolved).toBe('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(document.documentElement.dataset.frameStyle).toBe('islands');
    expect(document.documentElement.dataset.chatWidth).toBe('wide');
    expect(document.documentElement.style.colorScheme).toBe('dark');
    expect(document.documentElement.style.getPropertyValue('--left-sidebar-width')).toBe('300px');
    expect(document.documentElement.style.getPropertyValue('--right-panel-width')).toBe('400px');
    expect(document.documentElement.style.getPropertyValue('--chat-measure-max')).toBe('960px');

    applyWorkbenchLayoutPrefsToDocument(
      { ...DEFAULT_SIDERA_LAYOUT_PREFS, theme: 'light', chatWidth: 'full' },
      document
    );
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.documentElement.style.getPropertyValue('--chat-measure-max')).toBe('100%');
  });
});

describe('WBX-1 three-column shell & unified agent sidebar', () => {
  it('mounts dedicated global Sidebar alongside Chat-only WorkbenchSidebar with 5-item primary nav', async () => {
    render(<App />);

    await screen.findByText('重构三列工作台');

    expect(document.querySelector('.app-sidebar')).toBeNull();
    expect(document.querySelector('.chat-list')).toBeNull();
    expect(document.querySelector('.global-sidebar')).toBeInTheDocument();
    expect(document.querySelector('.workbench-sidebar')).toBeInTheDocument();

    const nav = screen.getByRole('navigation', { name: '主导航' });
    const navButtons = nav.querySelectorAll('.global-sidebar__item');
    expect(navButtons).toHaveLength(5);
    expect(within(nav).getByRole('button', { name: '对话' })).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByRole('button', { name: '智能体' })).toBeVisible();
    expect(within(nav).getByRole('button', { name: '运行时' })).toBeVisible();
    expect(within(nav).queryByRole('button', { name: '终端' })).toBeNull();
    expect(within(nav).getByRole('button', { name: '连接与凭据' })).toBeVisible();
    expect(within(nav).getByRole('button', { name: '技能库' })).toBeVisible();
  });

  it('groups sessions by active agents with RuntimeBrandIcon, supports quick create/settings, empty hint, recent view & search', async () => {
    const user = userEvent.setup();
    render(<App />);

    const grouping = await screen.findByRole('group', { name: '会话分组方式' });
    await user.click(within(grouping).getByRole('button', { name: '智能体' }));
    await screen.findByText('架构设计师');
    expect(screen.getByText('代码审查员')).toBeVisible();
    // UI-M3 R2: archived/unknown-role chats stay in 其他会话 and now name their agent.
    expect(screen.getByText('已归档助手')).toBeVisible();
    expect(screen.getByText('其他会话')).toBeVisible();
    expect(screen.getByText('历史归档会话')).toBeVisible();
    expect(screen.getByText('sidera')).toBeVisible();

    // Real RuntimeBrandIcon rendered as sandboxed SVG data URI
    const brandImgs = document.querySelectorAll<HTMLImageElement>('.workbench-sidebar .runtime-brand-icon__img');
    expect(brandImgs.length).toBeGreaterThanOrEqual(2);
    expect(brandImgs[0]?.src).toContain('data:image/svg+xml');

    // Quick create chat with a specific agent
    await user.click(screen.getByRole('button', { name: '使用 代码审查员 新建对话' }));
    await waitFor(() => expect(window.location.pathname).toBe('/chats/new'));
    expect(window.location.search).toContain(`roleId=${reviewerRole.roleId}`);
    expect(api.createChat).not.toHaveBeenCalled();

    // Quick open role settings -> non-chat page unmounts Chat-only WorkbenchSidebar cleanly
    await user.click(screen.getByRole('button', { name: '配置 架构设计师' }));
    await waitFor(() =>
      expect(window.location.pathname).toBe(`/roles/${architectRole.roleId}`)
    );
    expect(window.location.search).toBe('?view=settings');
    expect(document.querySelector('.workbench-sidebar')).toBeNull();
    expect(document.querySelector('.chat-left-mini-rail')).toBeNull();

    // Return to Chat tab before filtering sessions
    await user.click(screen.getByRole('button', { name: '对话' }));
    const search = await screen.findByRole('searchbox', { name: '搜索智能体或对话' });
    await user.type(search, '重构');
    expect(screen.getByText('重构三列工作台')).toBeVisible();
    expect(screen.queryByText('历史归档会话')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '清空搜索' }));
    expect(screen.getByText('历史归档会话')).toBeVisible();

    // Switch to recent mode
    const groupingBar = screen.getByRole('group', { name: '会话分组方式' });
    await user.click(within(groupingBar).getByRole('button', { name: '最近' }));
    expect(within(groupingBar).getByRole('button', { name: '最近' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    expect(screen.getByText('重构三列工作台')).toBeVisible();
    expect(screen.getByText('历史归档会话')).toBeVisible();
  });

  it('triggers createChat from empty agent prompt row and supports collapse/expand via mini-rail & Cmd/Ctrl+B', async () => {
    const user = userEvent.setup();
    render(<App />);

    const grouping = await screen.findByRole('group', { name: '会话分组方式' });
    await user.click(within(grouping).getByRole('button', { name: '智能体' }));
    await screen.findByText('点击发起新对话');
    await user.click(screen.getByRole('button', { name: '点击发起新对话' }));
    await waitFor(() => expect(window.location.pathname).toBe('/chats/new'));
    expect(window.location.search).toContain(`roleId=${reviewerRole.roleId}`);
    expect(api.createChat).not.toHaveBeenCalled();

    // Collapse Chat left rail via button -> swaps to 44px mini-rail
    await user.click(screen.getByRole('button', { name: '收起会话侧栏' }));
    expect(document.querySelector('.workbench-sidebar')).toBeNull();
    expect(document.querySelector('.chat-left-mini-rail')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '展开会话侧栏' })).toBeVisible();

    // Expand via Ctrl+B
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
    await waitFor(() => expect(document.querySelector('.workbench-sidebar')).toBeInTheDocument());

    // Collapse via Meta+B -> mini-rail returns
    fireEvent.keyDown(window, { key: 'b', metaKey: true });
    await waitFor(() => {
      expect(document.querySelector('.workbench-sidebar')).toBeNull();
      expect(document.querySelector('.chat-left-mini-rail')).toBeInTheDocument();
    });
  });

  it('opens slide-out drawer on narrow (<960px) viewports, traps focus with Tab loop & focusin pull-back, and restores focus after Escape', async () => {
    stubMatchMedia({ narrow: true });
    const user = userEvent.setup();
    render(<App />);

    const menuBtn = await screen.findByRole('button', { name: '打开工作台侧栏' });
    expect(document.querySelector('.workbench-sidebar')).toBeNull();

    await user.click(menuBtn);
    const drawer = await screen.findByRole('dialog', { name: '工作台导航与会话' });
    expect(drawer).toHaveAttribute('aria-modal', 'true');

    const focusables = [...drawer.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])')];
    expect(focusables.length).toBeGreaterThan(3);
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;

    first.focus();
    fireEvent.keyDown(drawer, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);

    fireEvent.keyDown(drawer, { key: 'Tab' });
    expect(document.activeElement).toBe(first);

    // Focus escaping to background gets pulled back inside modal drawer
    fireEvent.focusIn(menuBtn);
    expect(drawer.contains(document.activeElement)).toBe(true);

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: '工作台导航与会话' })).not.toBeInTheDocument();
    expect(document.querySelector('.workspace-shell')?.hasAttribute('inert')).toBe(false);
    expect(document.activeElement).toBe(menuBtn);
  });

  it('mounts center-right PaneResizeHandle on desktop drawer open and clamps dual widths dynamically at 1120px', async () => {
    window.innerWidth = 1440;
    stubMatchMedia({ dark: false, narrow: false, overlay: false });
    saveWorkbenchLayoutPrefs({
      ...DEFAULT_SIDERA_LAYOUT_PREFS,
      leftSidebarWidth: 360,
      rightPanelWidth: 560
    });
    window.history.replaceState({}, '', `/chats/${chatAlpha.chatId}`);

    const user = userEvent.setup();
    render(<App />);

    (screen.queryByRole('button', { name: '工作区文件' }) ?? await screen.findByRole('button', { name: '打开工作区文件面板' }));
    await user.click((screen.queryByRole('button', { name: '工作区文件' }) ?? screen.getByRole('button', { name: '打开工作区文件面板' })));

    // 1440 - 188(global) - 8(chrome) - 360(left) - 380(center) = 504
    const rightSep = await screen.findByRole('separator', { name: '调整右侧工作区面板宽度' });
    expect(rightSep).toHaveAttribute('aria-valuenow', '504');
    expect(document.documentElement.style.getPropertyValue('--right-panel-width')).toBe('504px');

    // Keyboard stepping (inverted delta: ArrowLeft increases, ArrowRight decreases)
    rightSep.focus();
    await user.keyboard('{ArrowRight}');
    expect(document.documentElement.style.getPropertyValue('--right-panel-width')).toBe('488px');

    // Double-click resets right panel back to 324px default
    await user.dblClick(rightSep);
    expect(document.documentElement.style.getPropertyValue('--right-panel-width')).toBe('324px');

    // Increase back to max preference at 1440px, then shrink viewport to 1120px -> clamps to 260px
    rightSep.focus();
    await user.keyboard('{End}');
    expect(document.documentElement.style.getPropertyValue('--right-panel-width')).toBe('504px');

    window.innerWidth = 1120;
    fireEvent(window, new Event('resize'));
    await waitFor(() =>
      expect(document.documentElement.style.getPropertyValue('--right-panel-width')).toBe('260px')
    );
    expect(rightSep).toHaveAttribute('aria-valuemax', '260');
  });

  it('reacts live to prefers-color-scheme changes when theme is system', async () => {
    const media = stubMatchMedia({ dark: false, narrow: false });
    saveWorkbenchLayoutPrefs({ ...DEFAULT_SIDERA_LAYOUT_PREFS, theme: 'system' });
    render(<App />);

    await screen.findByText('重构三列工作台');
    expect(document.documentElement.dataset.theme).toBe('light');

    media.emit('(prefers-color-scheme: dark)', true);
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe('dark'));

    media.emit('(prefers-color-scheme: dark)', false);
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe('light'));
  });

  it('isolates chatError and roleError cleanly in WorkbenchSidebar', async () => {
    api.listChats.mockRejectedValueOnce(new Error('chat list offline'));
    const user = userEvent.setup();
    render(<App />);

    await screen.findByText('会话列表读取失败');
    const grouping = screen.getByRole('group', { name: '会话分组方式' });
    await user.click(within(grouping).getByRole('button', { name: '智能体' }));
    expect(screen.getByText('架构设计师')).toBeVisible();
    expect(screen.getByRole('button', { name: '使用 代码审查员 新建对话' })).toBeVisible();
    expect(screen.getByRole('button', { name: '配置 架构设计师' })).toBeVisible();

    cleanup();
    api.listChats.mockResolvedValue([chatAlpha]);
    api.listRoles.mockRejectedValueOnce(new Error('role list offline'));
    render(<App />);

    await screen.findByText('智能体列表读取失败');
    expect(screen.queryByText('还没有活跃智能体或对话。')).not.toBeInTheDocument();
    expect(screen.getByText('重构三列工作台')).toBeVisible();
    const errorGrouping = screen.getByRole('group', { name: '会话分组方式' });
    await user.click(within(errorGrouping).getByRole('button', { name: '智能体' }));
    await user.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(screen.getByText('架构设计师')).toBeVisible());
  });
});

describe('PaneResizeHandle', () => {
  it('supports keyboard stepping, Home/End, double-click reset, and pointer drag in normal and inverted modes', async () => {
    const user = userEvent.setup();
    const onChangeLeft = vi.fn();
    const onResetLeft = vi.fn();

    const { rerender } = render(
      <PaneResizeHandle
        orientation="vertical"
        value={264}
        min={LEFT_SIDEBAR_WIDTH_MIN}
        max={LEFT_SIDEBAR_WIDTH_MAX}
        defaultValue={LEFT_SIDEBAR_WIDTH_DEFAULT}
        label="调整左侧栏宽度"
        onChange={onChangeLeft}
        onReset={onResetLeft}
      />
    );

    const sep = screen.getByRole('separator', { name: '调整左侧栏宽度' });
    expect(sep).toHaveAttribute('aria-valuenow', '264');

    sep.focus();
    await user.keyboard('{ArrowRight}');
    expect(onChangeLeft).toHaveBeenCalledWith(280);

    await user.keyboard('{ArrowLeft}');
    expect(onChangeLeft).toHaveBeenCalledWith(248);

    await user.keyboard('{Home}');
    expect(onChangeLeft).toHaveBeenCalledWith(LEFT_SIDEBAR_WIDTH_MIN);

    await user.keyboard('{End}');
    expect(onChangeLeft).toHaveBeenCalledWith(LEFT_SIDEBAR_WIDTH_MAX);

    await user.dblClick(sep);
    expect(onResetLeft).toHaveBeenCalledTimes(1);

    fireEvent.pointerDown(sep, { button: 0, pointerId: 1, clientX: 264 });
    fireEvent.pointerMove(sep, { pointerId: 1, clientX: 304 });
    fireEvent.pointerUp(sep, { pointerId: 1, clientX: 304 });
    expect(onChangeLeft).toHaveBeenCalledWith(304);

    // Inverted delta for right-docked pane
    const onChangeRight = vi.fn();
    rerender(
      <PaneResizeHandle
        orientation="vertical"
        invertDelta
        value={RIGHT_PANEL_WIDTH_DEFAULT}
        min={RIGHT_PANEL_WIDTH_MIN}
        max={RIGHT_PANEL_WIDTH_MAX}
        defaultValue={RIGHT_PANEL_WIDTH_DEFAULT}
        label="调整右侧栏宽度"
        onChange={onChangeRight}
      />
    );
    const rightSep = screen.getByRole('separator', { name: '调整右侧栏宽度' });
    rightSep.focus();
    await user.keyboard('{ArrowLeft}');
    expect(onChangeRight).toHaveBeenCalledWith(340);

    await user.dblClick(rightSep);
    expect(onChangeRight).toHaveBeenCalledWith(RIGHT_PANEL_WIDTH_DEFAULT);
  });
});

describe('WorkbenchAppearancePopover', () => {
  it('customizes theme, frameStyle, chatWidth, sidebarGrouping, rightPanelWidth, resets, and restores focus on Escape', async () => {
    const user = userEvent.setup();
    render(<App />);

    const trigger = await screen.findByRole('button', { name: '外观与布局' });
    await user.click(trigger);

    const dialog = await screen.findByRole('dialog', { name: '外观与布局' });
    expect(dialog).toBeVisible();

    await user.click(within(dialog).getByRole('button', { name: '深色' }));
    expect(document.documentElement.dataset.theme).toBe('dark');

    await user.click(within(dialog).getByRole('button', { name: '悬浮分栏' }));
    expect(document.documentElement.dataset.frameStyle).toBe('islands');

    await user.click(within(dialog).getByRole('button', { name: '宽幅' }));
    expect(document.documentElement.style.getPropertyValue('--chat-measure-max')).toBe('960px');

    await user.click(within(dialog).getByRole('button', { name: '按最近' }));
    expect(
      within(dialog).queryByRole('button', { name: '上下分屏终端' })
    ).toBeNull();

    const range = within(dialog).getByRole('slider', { name: '右栏宽度' });
    fireEvent.change(range, { target: { value: '420' } });
    expect(document.documentElement.style.getPropertyValue('--right-panel-width')).toBe('420px');

    const stored = JSON.parse(
      window.localStorage.getItem(SIDERA_LAYOUT_PREFS_STORAGE_KEY) ?? '{}'
    );
    expect(stored).toMatchObject({
      theme: 'dark',
      frameStyle: 'islands',
      chatWidth: 'wide',
      sidebarGrouping: 'recent',
      rightPanelLayout: 'tabs',
      rightPanelWidth: 420
    });

    await user.click(within(dialog).getByRole('button', { name: '恢复默认设置' }));
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.documentElement.dataset.frameStyle).toBe('flush');
    expect(document.documentElement.style.getPropertyValue('--chat-measure-max')).toBe('800px');
    expect(document.documentElement.style.getPropertyValue('--right-panel-width')).toBe('324px');

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: '外观与布局' })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });

  it('keeps focus on popover setting buttons during keyboard updates, handles outside blank clicks, and recovers focus after trigger unmount', async () => {
    saveWorkbenchLayoutPrefs({ ...DEFAULT_SIDERA_LAYOUT_PREFS, leftSidebarOpen: false });
    const user = userEvent.setup();
    render(<App />);

    const utilityTrigger = await screen.findByRole('button', { name: '外观与布局' });
    await user.click(utilityTrigger);

    const dialog = await screen.findByRole('dialog', { name: '外观与布局' });
    const darkBtn = within(dialog).getByRole('button', { name: '深色' });
    darkBtn.focus();
    await user.keyboard('{Enter}');
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(document.activeElement).toBe(darkBtn);

    // Clicking reset re-expands the left sidebar, unmounting the original utility bar trigger
    await user.click(within(dialog).getByRole('button', { name: '恢复默认设置' }));
    await waitFor(() => expect(document.querySelector('.workbench-sidebar')).toBeInTheDocument());

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: '外观与布局' })).not.toBeInTheDocument();
    const sidebarTrigger = screen.getByRole('button', { name: '外观与布局' });
    expect(sidebarTrigger).toHaveAttribute('data-appearance-trigger', 'true');
    expect(document.activeElement).toBe(sidebarTrigger);

    // Re-open and click blank outside area -> closes & restores focus to visible trigger
    await user.click(sidebarTrigger);
    await screen.findByRole('dialog', { name: '外观与布局' });
    const blankArea = document.querySelector('.chat-neutral') as HTMLElement;
    fireEvent.pointerDown(blankArea);
    expect(screen.queryByRole('dialog', { name: '外观与布局' })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(sidebarTrigger);
  });
});

describe('WBX-1 R3 regression closures', () => {
  it('keeps ObjectTabs mounted and preserves focus on the newly activated chat tab (WBX1-R2-01)', async () => {
    const chatBeta: ChatSummary = {
      ...chatAlpha,
      chatId: 'chat-beta',
      roleId: reviewerRole.roleId,
      title: '标签焦点保持会话'
    };
    api.listChats.mockResolvedValue([chatAlpha, chatBeta]);
    api.getChat.mockImplementation(async (chatId: string) =>
      chatId === chatBeta.chatId ? chatBeta : chatAlpha
    );

    const user = userEvent.setup();
    render(<App />);

    const alphaSidebarBtn = (await screen.findByText('重构三列工作台')).closest(
      'button'
    ) as HTMLButtonElement;
    const betaSidebarBtn = (await screen.findByText('标签焦点保持会话')).closest(
      'button'
    ) as HTMLButtonElement;

    // Open both chat tabs, keeping Chat A open and Chat B in the tab strip
    await user.click(alphaSidebarBtn);
    await screen.findByRole('tab', { name: chatAlpha.title });
    await user.click(betaSidebarBtn);
    await screen.findByRole('tab', { name: chatBeta.title });
    await user.click(screen.getByRole('tab', { name: chatAlpha.title }));

    const tabBBefore = screen.getByRole('tab', { name: chatBeta.title });
    expect(tabBBefore).toHaveAttribute('aria-selected', 'false');

    tabBBefore.focus();
    await user.keyboard('{Enter}');

    await waitFor(() =>
      expect(window.location.pathname).toBe(`/chats/${chatBeta.chatId}`)
    );
    expect(tabBBefore.isConnected).toBe(true);
    expect(tabBBefore).toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement).toBe(tabBBefore);
  });

  it('persists layout preferences to localStorage strictly once per committed update under React.StrictMode (WBX1-R2-02)', async () => {
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    try {
      const user = userEvent.setup();
      render(
        <StrictMode>
          <App />
        </StrictMode>
      );

      await screen.findByText('重构三列工作台');
      const initialWrites = setItemSpy.mock.calls.filter(
        ([key]) => key === SIDERA_LAYOUT_PREFS_STORAGE_KEY
      );
      expect(initialWrites).toHaveLength(0);

      setItemSpy.mockClear();
      await user.click(screen.getByRole('button', { name: '外观与布局' }));
      const dialog = await screen.findByRole('dialog', { name: '外观与布局' });
      await user.click(within(dialog).getByRole('button', { name: '深色' }));

      await waitFor(() => {
        const prefWrites = setItemSpy.mock.calls.filter(
          ([key]) => key === SIDERA_LAYOUT_PREFS_STORAGE_KEY
        );
        expect(prefWrites).toHaveLength(1);
      });
      const prefWrites = setItemSpy.mock.calls.filter(
        ([key]) => key === SIDERA_LAYOUT_PREFS_STORAGE_KEY
      );
      expect(JSON.parse(prefWrites[0]![1])).toMatchObject({ theme: 'dark' });
    } finally {
      setItemSpy.mockRestore();
    }
  });

  it('closes open narrow mobile drawer on Ctrl+B / Meta+B and restores focus to menu button (WBX1-R2-03)', async () => {
    stubMatchMedia({ narrow: true });
    const user = userEvent.setup();
    render(<App />);

    const menuBtn = await screen.findByRole('button', { name: '打开工作台侧栏' });
    await user.click(menuBtn);

    const drawer = await screen.findByRole('dialog', { name: '工作台导航与会话' });
    expect(drawer.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(document.activeElement!, { key: 'b', ctrlKey: true });
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '工作台导航与会话' })).not.toBeInTheDocument()
    );
    expect(document.activeElement).toBe(menuBtn);

    await user.click(menuBtn);
    await screen.findByRole('dialog', { name: '工作台导航与会话' });
    fireEvent.keyDown(document.activeElement!, { key: 'b', metaKey: true });
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '工作台导航与会话' })).not.toBeInTheDocument()
    );
    expect(document.activeElement).toBe(menuBtn);
  });

  it('omits uncontrolled right resize separator when ChatWorkspace is rendered without controlled width props (WBX1-R2-04)', async () => {
    window.innerWidth = 1440;
    stubMatchMedia({ dark: false, narrow: false, overlay: false });
    const user = userEvent.setup();

    render(
      <ChatWorkspace
        chat={chatAlpha}
        role={architectRole}
        roles={[architectRole]}
        configs={[codexConfig]}
        runtimes={[codexRuntime]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    const drawerToggle = (screen.queryByRole('button', { name: '工作区文件' }) ?? await screen.findByRole('button', { name: '打开工作区文件面板' }));
    await user.click(drawerToggle);
    await screen.findByRole('complementary', { name: '工作区文件与 Git 变更' });

    expect(
      screen.queryByRole('separator', { name: '调整右侧工作区面板宽度' })
    ).not.toBeInTheDocument();
  });

  it('does not let a late settlement from an unmounted chat steal focus into another session composer when focus falls to body (WBX1-R3-01)', async () => {
    const chatBeta: ChatSummary = {
      ...chatAlpha,
      chatId: 'chat-beta',
      roleId: reviewerRole.roleId,
      title: '防串扰目标会话'
    };
    api.listChats.mockResolvedValue([chatAlpha, chatBeta]);
    api.getChat.mockImplementation(async (chatId: string) =>
      chatId === chatBeta.chatId ? chatBeta : chatAlpha
    );

    let resolveSubmit!: (value: unknown) => void;
    let capturedInputId = '';
    api.submitInput.mockImplementationOnce(
      (_chatId: string, payload: { inputId: string }) =>
        new Promise((resolve) => {
          capturedInputId = payload.inputId;
          resolveSubmit = resolve;
        })
    );

    const user = userEvent.setup();
    render(<App />);

    // Open Chat A then Chat B in tabs, and switch back to Chat A
    await user.click(
      (await screen.findByText('重构三列工作台')).closest('button') as HTMLButtonElement
    );
    await screen.findByRole('tab', { name: chatAlpha.title });
    await user.click(
      (await screen.findByText('防串扰目标会话')).closest('button') as HTMLButtonElement
    );
    await screen.findByRole('tab', { name: chatBeta.title });
    await user.click(screen.getByRole('tab', { name: chatAlpha.title }));

    const composerA = await screen.findByLabelText(/给 架构设计师 发消息/);
    await user.type(composerA, '/unknowncmd');
    const ordinaryBtn = await screen.findByRole('button', { name: '作为普通消息发送' });
    ordinaryBtn.focus();
    await user.keyboard('{Enter}');

    await waitFor(() => expect(api.submitInput).toHaveBeenCalledTimes(1));

    // Switch to Chat B while Chat A submit is still in flight, then move focus to body
    await user.click(screen.getByRole('tab', { name: chatBeta.title }));
    const composerB = await screen.findByLabelText(/给 代码审查员 发消息/);
    expect(composerB).toBeInTheDocument();
    (document.activeElement as HTMLElement | null)?.blur?.();
    document.body.focus();
    expect(document.activeElement).toBe(document.body);

    // Late resolution for unmounted Chat A must not steal focus to Chat B composer
    resolveSubmit({
      inputId: capturedInputId,
      chatId: chatAlpha.chatId,
      status: 'accepted'
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(document.activeElement).toBe(document.body);
    expect(document.activeElement).not.toBe(composerB);
  });
});
