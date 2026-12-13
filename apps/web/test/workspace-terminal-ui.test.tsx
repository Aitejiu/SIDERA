// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import fs from 'node:fs';
import path from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface MockTerminalRecord {
  readonly written: string[];
  readonly options: Record<string, unknown>;
  selection: string;
  focused: boolean;
  disposed: boolean;
  cols: number;
  rows: number;
  readonly emitData: (data: string) => void;
  readonly triggerSelection: (text: string) => void;
}

const xtermHarness = vi.hoisted(() => ({
  instances: [] as MockTerminalRecord[],
  fitDimensions: null as { cols: number; rows: number } | null
}));

vi.mock('@xterm/xterm', () => {
  class MockTerminal {
    cols: number;
    rows: number;
    options: Record<string, unknown>;
    private dataListeners = new Set<(data: string) => void>();
    private selectionListeners = new Set<() => void>();
    private record: MockTerminalRecord;
    private hostEl: HTMLElement | null = null;

    constructor(options: Record<string, unknown> = {}) {
      this.cols = typeof options.cols === 'number' ? options.cols : 80;
      this.rows = typeof options.rows === 'number' ? options.rows : 24;
      this.options = { ...options };
      this.record = {
        written: [],
        options: this.options,
        selection: '',
        focused: false,
        disposed: false,
        cols: this.cols,
        rows: this.rows,
        emitData: (data: string) => {
          for (const listener of [...this.dataListeners]) listener(data);
        },
        triggerSelection: (text: string) => {
          this.record.selection = text;
          for (const listener of [...this.selectionListeners]) listener();
        }
      };
      xtermHarness.instances.push(this.record);
    }

    loadAddon(addon: { activate?: (terminal: unknown) => void }) {
      addon?.activate?.(this);
    }

    open(container: HTMLElement) {
      this.hostEl = document.createElement('div');
      this.hostEl.className = 'xterm';
      container.appendChild(this.hostEl);
    }

    write(data: string) {
      this.record.written.push(data);
      if (this.hostEl) {
        this.hostEl.textContent = (this.hostEl.textContent ?? '') + data;
      }
    }

    reset() {
      this.record.written.length = 0;
      if (this.hostEl) this.hostEl.textContent = '';
    }

    focus() {
      this.record.focused = true;
    }

    getSelection() {
      return this.record.selection;
    }

    clearSelection() {
      this.record.selection = '';
      for (const listener of [...this.selectionListeners]) listener();
    }

    onData(listener: (data: string) => void) {
      this.dataListeners.add(listener);
      return { dispose: () => this.dataListeners.delete(listener) };
    }

    onSelectionChange(listener: () => void) {
      this.selectionListeners.add(listener);
      return { dispose: () => this.selectionListeners.delete(listener) };
    }

    dispose() {
      this.record.disposed = true;
      this.dataListeners.clear();
      this.selectionListeners.clear();
    }
  }
  return { Terminal: MockTerminal };
});

vi.mock('@xterm/addon-fit', () => {
  class MockFitAddon {
    private terminal: { cols: number; rows: number } | null = null;
    activate(terminal: { cols: number; rows: number }) {
      this.terminal = terminal;
    }
    fit() {
      if (this.terminal !== null && xtermHarness.fitDimensions !== null) {
        this.terminal.cols = xtermHarness.fitDimensions.cols;
        this.terminal.rows = xtermHarness.fitDimensions.rows;
      }
    }
    dispose() {
      this.terminal = null;
    }
  }
  return { FitAddon: MockFitAddon };
});

import { ChatHeaderBar } from '../src/features/chat/ChatHeaderBar.js';
import {
  OpenInAppButton,
  clearLocalAppsCacheForTest
} from '../src/features/chat/OpenInAppButton.js';
import type { ChatSummary, LocalAppDescriptor, RoleSummary } from '../src/features/chat/types.js';
import {
  OPEN_IN_TERMINAL_CHOICE_STORAGE_KEY,
  WORKSPACE_TERMINAL_HEIGHT_STORAGE_KEY,
  WorkspaceTerminalDrawerSlot,
  WorkspaceTerminalTrigger,
  resetWorkspaceTerminalStoreForTests
} from '../src/features/workspace-terminal/index.js';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly url: string;
  closed = false;
  onopen: ((ev: Event) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  private listeners = new Map<string, Set<(ev: MessageEvent) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: (ev: MessageEvent) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (ev: MessageEvent) => void) {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, payload: unknown) {
    if (this.closed) return;
    const ev = new MessageEvent(type, { data: JSON.stringify(payload) });
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(ev);
    }
  }

  close() {
    this.closed = true;
  }
}

const CHAT_ID = '11111111-1111-4111-8111-111111111111';
const DAILY_CHAT_ID = '22222222-2222-4222-8222-222222222222';
const TERM_1_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TERM_2_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const NOW = '2026-12-13T15:00:00.000Z';

const LOCAL_APPS: readonly LocalAppDescriptor[] = [
  { id: 'reveal', name: '在访达中显示', kind: 'system', available: true, supportsLine: false },
  { id: 'system-default', name: '默认应用打开', kind: 'system', available: true, supportsLine: false },
  { id: 'cursor', name: 'Cursor', kind: 'editor', available: true, supportsLine: true },
  { id: 'ghostty', name: 'Ghostty', kind: 'terminal', available: true, supportsLine: false },
  { id: 'iterm2', name: 'iTerm2', kind: 'terminal', available: true, supportsLine: false },
  { id: 'apple-terminal', name: '系统终端', kind: 'terminal', available: true, supportsLine: false }
];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function makeChat(overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    chatId: CHAT_ID,
    roleId: 'role-1',
    title: '项目终端测试对话',
    directory: '/workspace/my-repo',
    status: 'active',
    queuePaused: false,
    settings: {},
    revision: 1,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides
  };
}

const ROLE: RoleSummary = {
  roleId: 'role-1',
  name: '全栈开发',
  description: '',
  instructions: '',
  revision: 1,
  createdAt: NOW,
  updatedAt: NOW,
  archived: false,
  resources: [],
  missing: [],
  runnable: true
};

function renderHeader(chat: ChatSummary) {
  return render(
    <ChatHeaderBar
      chat={chat}
      role={ROLE}
      projectLabel={chat.directory ? 'my-repo' : '日常对话'}
      workspaceSummary={null}
      workspaceDrawerOpen={false}
      workspaceTab="tree"
      workspaceFilePreviewOpen={false}
      latestTurnDiff={null}
      turnDiffReview={null}
      gitDirtyCount={0}
      workspaceToggleRef={createRef<HTMLButtonElement>()}
      onToggleWorkspaceFiles={() => undefined}
      onOpenWorkspaceTab={() => undefined}
      onToggleTurnDiff={() => undefined}
      directorySuggestions={[]}
      directorySuggestionsState="idle"
      dirSwitchBlockedReason={null}
      onRequestDirectorySuggestions={() => undefined}
      onSelectDirectory={async () => true}
      menuOpen={false}
      menuRef={createRef<HTMLDivElement>()}
      menuTriggerRef={createRef<HTMLButtonElement>()}
      onMenuOpenChange={() => undefined}
      onMenuKeyDown={() => undefined}
      onOpenRolePicker={() => undefined}
      roleSwitchBlocked={false}
      settingsOpen={false}
      onOpenTrajectory={() => undefined}
      unknown={false}
      onReconcile={() => undefined}
      onArchive={() => undefined}
      onExportMarkdown={() => undefined}
      onChatChanged={() => undefined}
      onError={() => undefined}
    />
  );
}

beforeEach(() => {
  localStorage.clear();
  xtermHarness.instances.length = 0;
  xtermHarness.fitDimensions = null;
  FakeEventSource.instances.length = 0;
  clearLocalAppsCacheForTest();
  resetWorkspaceTerminalStoreForTests();
  vi.stubGlobal('EventSource', FakeEventSource);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Task 3: Workspace Terminal Drawer & Native Terminal Launcher UI', () => {
  it('renders zero terminal triggers/drawers and ignores Ctrl+` on directory-less daily chats', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const dailyChat = makeChat({ chatId: DAILY_CHAT_ID, directory: undefined });

    render(
      <div>
        <WorkspaceTerminalTrigger chatId={dailyChat.chatId} chatDirectory={dailyChat.directory} />
        <WorkspaceTerminalDrawerSlot
          chatId={dailyChat.chatId}
          chatDirectory={dailyChat.directory}
          onQuoteText={() => undefined}
        />
      </div>
    );

    expect(screen.queryByRole('button', { name: '工作区终端' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('工作区终端抽屉')).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: '`', code: 'Backquote', ctrlKey: true });
    expect(screen.queryByLabelText('工作区终端抽屉')).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();

    // Also verify ChatHeaderBar thin slot renders zero triggers for daily chat
    cleanup();
    renderHeader(dailyChat);
    expect(screen.queryByRole('button', { name: '工作区终端' })).not.toBeInTheDocument();
  });

  it('toggles drawer via header button & Ctrl+`, auto-creates Terminal 1, creates Terminal 2, and separates collapse vs close', async () => {
    let createCount = 0;
    const sessions: Array<{
      terminalId: string;
      chatId: string;
      title: string;
      cwd: string;
      shell: string;
      cols: number;
      rows: number;
      status: 'running' | 'exited';
      exitCode: number | null;
      signal: string | null;
      pid: number | null;
      latestSeq: number;
      createdAt: string;
      exitedAt: string | null;
    }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === '/api/local-apps' && method === 'GET') {
        return jsonResponse({ data: { apps: LOCAL_APPS } });
      }
      if (url === `/api/chats/${CHAT_ID}/terminals` && method === 'GET') {
        return jsonResponse({ data: { items: [...sessions] } });
      }
      if (url === `/api/chats/${CHAT_ID}/terminals` && method === 'POST') {
        createCount += 1;
        const id = createCount === 1 ? TERM_1_ID : TERM_2_ID;
        const created = {
          terminalId: id,
          chatId: CHAT_ID,
          title: `终端 ${createCount}`,
          cwd: '/workspace/my-repo',
          shell: '/bin/zsh',
          cols: 120,
          rows: 30,
          status: 'running' as const,
          exitCode: null,
          signal: null,
          pid: 1000 + createCount,
          latestSeq: 0,
          createdAt: NOW,
          exitedAt: null
        };
        sessions.push(created);
        return jsonResponse({ data: created }, 201);
      }
      if (url.startsWith('/api/workspace-terminals/') && method === 'DELETE') {
        const id = url.split('/').at(-1)!;
        const idx = sessions.findIndex((s) => s.terminalId === id);
        if (idx >= 0) sessions.splice(idx, 1);
        return jsonResponse({ data: { closed: true, terminalId: id } });
      }
      if (url.endsWith('/input') || url.endsWith('/resize')) {
        return jsonResponse({ data: { accepted: true, cols: 120, rows: 30 } });
      }
      return jsonResponse({ error: 'not_found', message: `Unhandled ${method} ${url}` }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <div>
        <WorkspaceTerminalTrigger chatId={CHAT_ID} chatDirectory="/workspace/my-repo" />
        <WorkspaceTerminalDrawerSlot
          chatId={CHAT_ID}
          chatDirectory="/workspace/my-repo"
          gitBranch="feat/workspace-terminal"
          onQuoteText={() => undefined}
        />
      </div>
    );

    const trigger = screen.getByRole('button', { name: '工作区终端' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger.querySelector('.wt-trigger__live-dot')).toBeNull();

    // Open via header button -> auto-creates Terminal 1
    fireEvent.click(trigger);
    const drawer = await screen.findByLabelText('工作区终端抽屉');
    expect(drawer).toBeVisible();
    expect(await screen.findByRole('tab', { name: /终端 1/ })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(trigger.querySelector('.wt-trigger__live-dot')).not.toBeNull();

    // Push snapshot + output through EventSource and verify cursor advances to seq 2
    await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThanOrEqual(1));
    const es1 = FakeEventSource.instances[0]!;
    expect(es1.url).toBe(`/api/workspace-terminals/${TERM_1_ID}/events?afterSeq=0`);
    act(() => {
      es1.emit('snapshot', {
        type: 'snapshot',
        terminalId: TERM_1_ID,
        seq: 1,
        earliestSeq: 0,
        data: '$ ',
        status: 'running',
        cols: 120,
        rows: 30,
        exitCode: null,
        signal: null
      });
      es1.emit('output', {
        type: 'output',
        terminalId: TERM_1_ID,
        seq: 2,
        data: 'echo ok\r\nok\r\n'
      });
    });

    // Click '+' to open Terminal 2 & switch between tabs
    fireEvent.click(screen.getByRole('button', { name: '新建终端' }));
    const tab2 = await screen.findByRole('tab', { name: /终端 2/ });
    expect(tab2).toHaveAttribute('aria-selected', 'true');

    fireEvent.click(screen.getByRole('tab', { name: /终端 1/ }));
    expect(screen.getByRole('tab', { name: /终端 1/ })).toHaveAttribute('aria-selected', 'true');

    // Collapse drawer via [− 收起] -> drawer hides, NO DELETE called, green live dot stays visible
    fireEvent.click(screen.getByRole('button', { name: '收起终端抽屉' }));
    expect(screen.queryByLabelText('工作区终端抽屉')).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger.querySelector('.wt-trigger__live-dot')).not.toBeNull();
    expect(
      fetchMock.mock.calls.some(([, init]) => (init?.method ?? 'GET').toUpperCase() === 'DELETE')
    ).toBe(false);

    // Re-open via Ctrl + ` -> resumes Terminal 1 with afterSeq=2 (does NOT create Terminal 3)
    fireEvent.keyDown(window, { key: '`', code: 'Backquote', ctrlKey: true });
    expect(await screen.findByLabelText('工作区终端抽屉')).toBeVisible();
    expect(createCount).toBe(2);
    await waitFor(() => {
      const latestEs = FakeEventSource.instances.at(-1)!;
      expect(latestEs.url).toBe(`/api/workspace-terminals/${TERM_1_ID}/events?afterSeq=2`);
    });

    // Close Terminal 1 via tab [×] -> sends DELETE
    fireEvent.click(screen.getByRole('button', { name: '关闭 终端 1' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/workspace-terminals/${TERM_1_ID}`,
        expect.objectContaining({ method: 'DELETE' })
      )
    );
    expect(screen.queryByRole('tab', { name: /终端 1/ })).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /终端 2/ })).toHaveAttribute('aria-selected', 'true');

    // Close last session (Terminal 2) -> drawer collapses & green live dot disappears
    fireEvent.click(screen.getByRole('button', { name: '关闭 终端 2' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/workspace-terminals/${TERM_2_ID}`,
        expect.objectContaining({ method: 'DELETE' })
      )
    );
    await waitFor(() =>
      expect(screen.queryByLabelText('工作区终端抽屉')).not.toBeInTheDocument()
    );
    expect(trigger.querySelector('.wt-trigger__live-dot')).toBeNull();
  });

  it('surfaces [引用到对话] on terminal text selection and passes formatted snippet to onQuoteText', async () => {
    const onQuoteText = vi.fn();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === '/api/local-apps') return jsonResponse({ data: { apps: LOCAL_APPS } });
      if (url === `/api/chats/${CHAT_ID}/terminals` && method === 'GET') {
        return jsonResponse({
          data: {
            items: [
              {
                terminalId: TERM_1_ID,
                chatId: CHAT_ID,
                title: '终端 1',
                cwd: '/workspace/my-repo',
                shell: '/bin/zsh',
                cols: 120,
                rows: 30,
                status: 'running',
                exitCode: null,
                signal: null,
                pid: 2001,
                latestSeq: 0,
                createdAt: NOW,
                exitedAt: null
              }
            ]
          }
        });
      }
      return jsonResponse({ data: { accepted: true } });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <div>
        <WorkspaceTerminalTrigger chatId={CHAT_ID} chatDirectory="/workspace/my-repo" />
        <WorkspaceTerminalDrawerSlot
          chatId={CHAT_ID}
          chatDirectory="/workspace/my-repo"
          gitBranch="feat/workspace-terminal"
          onQuoteText={onQuoteText}
        />
      </div>
    );

    fireEvent.click(screen.getByRole('button', { name: '工作区终端' }));
    await screen.findByLabelText('工作区终端抽屉');
    await waitFor(() => expect(xtermHarness.instances.length).toBeGreaterThanOrEqual(1));

    expect(screen.queryByRole('button', { name: /引用到对话/ })).not.toBeInTheDocument();

    const termInstance = xtermHarness.instances.at(-1)!;
    act(() => {
      termInstance.triggerSelection('TypeError: Cannot read properties of undefined');
    });

    const quoteBtn = await screen.findByRole('button', { name: /引用到对话/ });
    expect(quoteBtn).toBeVisible();

    fireEvent.click(quoteBtn);
    expect(onQuoteText).toHaveBeenCalledTimes(1);
    expect(onQuoteText).toHaveBeenCalledWith(
      '[终端 · my-repo · feat/workspace-terminal]\nTypeError: Cannot read properties of undefined'
    );
    expect(screen.queryByRole('button', { name: /引用到对话/ })).not.toBeInTheDocument();
  });

  it('lists kind="terminal" apps, persists sidera.open-in-terminal.choice, closes via overlayStack on Escape, and opens local workspace', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === '/api/local-apps' && method === 'GET') {
        return jsonResponse({ data: { apps: LOCAL_APPS } });
      }
      if (url === `/api/chats/${CHAT_ID}/terminals` && method === 'GET') {
        return jsonResponse({
          data: {
            items: [
              {
                terminalId: TERM_1_ID,
                chatId: CHAT_ID,
                title: '终端 1',
                cwd: '/workspace/my-repo',
                shell: '/bin/zsh',
                cols: 120,
                rows: 30,
                status: 'running',
                exitCode: null,
                signal: null,
                pid: 3001,
                latestSeq: 0,
                createdAt: NOW,
                exitedAt: null
              }
            ]
          }
        });
      }
      if (url === `/api/chats/${CHAT_ID}/workspace/open-local` && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { appId?: string };
        return jsonResponse({
          data: {
            opened: true,
            appId: body.appId ?? 'ghostty',
            targetPath: '/workspace/my-repo',
            command: 'open',
            args: ['-a', '/Applications/Ghostty.app', '/workspace/my-repo']
          }
        });
      }
      return jsonResponse({ data: { accepted: true } });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <div>
        <WorkspaceTerminalTrigger chatId={CHAT_ID} chatDirectory="/workspace/my-repo" />
        <WorkspaceTerminalDrawerSlot
          chatId={CHAT_ID}
          chatDirectory="/workspace/my-repo"
          onQuoteText={() => undefined}
        />
      </div>
    );

    fireEvent.click(screen.getByRole('button', { name: '工作区终端' }));
    await screen.findByLabelText('工作区终端抽屉');

    // Primary split button defaults to first terminal app (Ghostty)
    const primaryOpen = await screen.findByRole('button', { name: '在 Ghostty 打开' });
    fireEvent.click(primaryOpen);
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/chats/${CHAT_ID}/workspace/open-local`,
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ appId: 'ghostty' })
        })
      )
    );

    // Caret opens custom menu with ONLY kind === 'terminal' apps (zero <select>)
    const caret = screen.getByRole('button', { name: '选择外部终端' });
    fireEvent.click(caret);
    const menu = await screen.findByRole('menu', { name: '外部终端列表' });
    expect(within(menu).getByRole('menuitemradio', { name: /Ghostty/ })).toBeVisible();
    expect(within(menu).getByRole('menuitemradio', { name: /iTerm2/ })).toBeVisible();
    expect(within(menu).getByRole('menuitemradio', { name: /系统终端/ })).toBeVisible();
    expect(within(menu).queryByRole('menuitemradio', { name: /Cursor/ })).not.toBeInTheDocument();
    expect(document.querySelectorAll('select')).toHaveLength(0);

    // Pressing Escape closes dropdown via overlayStack and returns focus to caret trigger
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu', { name: '外部终端列表' })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(caret);

    // Re-open and select iTerm2 -> persists in sidera.open-in-terminal.choice and launches iTerm2
    fireEvent.click(caret);
    const itermOption = await screen.findByRole('menuitemradio', { name: /iTerm2/ });
    fireEvent.click(itermOption);
    expect(localStorage.getItem(OPEN_IN_TERMINAL_CHOICE_STORAGE_KEY)).toBe('iterm2');
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/chats/${CHAT_ID}/workspace/open-local`,
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ appId: 'iterm2' })
        })
      )
    );

    // Resize separator adjusts height via keyboard and persists in localStorage
    const separator = screen.getByRole('separator', { name: '调整工作区终端高度' });
    fireEvent.keyDown(separator, { key: 'ArrowUp' });
    expect(Number(localStorage.getItem(WORKSPACE_TERMINAL_HEIGHT_STORAGE_KEY))).toBeGreaterThan(260);
  });

  it('displays kind="terminal" apps inside OpenInAppButton menu alongside editors', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/local-apps') {
        return jsonResponse({ data: { apps: LOCAL_APPS } });
      }
      return jsonResponse({ data: { opened: true, appId: 'ghostty', targetPath: '/workspace/my-repo', command: 'open', args: [] } });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<OpenInAppButton chatId={CHAT_ID} />);
    await screen.findByRole('button', { name: /Cursor/ });
    fireEvent.click(screen.getByRole('button', { name: '选择打开方式' }));
    const menu = await screen.findByRole('menu', { name: '打开方式列表' });
    expect(within(menu).getByRole('menuitemradio', { name: /Ghostty/ })).toBeVisible();
    expect(within(menu).getByRole('menuitemradio', { name: /iTerm2/ })).toBeVisible();
  });

  it('forwards terminal keystrokes, syncs light/dark theme live, and reflects exited status', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === '/api/local-apps') return jsonResponse({ data: { apps: LOCAL_APPS } });
      if (url === `/api/chats/${CHAT_ID}/terminals` && method === 'GET') {
        return jsonResponse({
          data: {
            items: [
              {
                terminalId: TERM_1_ID,
                chatId: CHAT_ID,
                title: '终端 1',
                cwd: '/workspace/my-repo',
                shell: '/bin/zsh',
                cols: 120,
                rows: 30,
                status: 'running',
                exitCode: null,
                signal: null,
                pid: 4001,
                latestSeq: 0,
                createdAt: NOW,
                exitedAt: null
              }
            ]
          }
        });
      }
      if (url === `/api/workspace-terminals/${TERM_1_ID}/input` && method === 'POST') {
        return jsonResponse({ data: { accepted: true } });
      }
      return jsonResponse({ data: { accepted: true } });
    });
    vi.stubGlobal('fetch', fetchMock);
    document.documentElement.setAttribute('data-theme', 'light');

    render(
      <div>
        <WorkspaceTerminalTrigger chatId={CHAT_ID} chatDirectory="/workspace/my-repo" />
        <WorkspaceTerminalDrawerSlot
          chatId={CHAT_ID}
          chatDirectory="/workspace/my-repo"
          onQuoteText={() => undefined}
        />
      </div>
    );

    const trigger = screen.getByRole('button', { name: '工作区终端' });
    fireEvent.click(trigger);
    await screen.findByLabelText('工作区终端抽屉');
    await waitFor(() => expect(xtermHarness.instances.length).toBeGreaterThanOrEqual(1));

    const termInstance = xtermHarness.instances.at(-1)!;
    expect((termInstance.options.theme as { background?: string }).background).toBe('#ffffff');

    // Theme switch updates xterm options live
    act(() => {
      document.documentElement.setAttribute('data-theme', 'dark');
    });
    await waitFor(() =>
      expect((termInstance.options.theme as { background?: string }).background).toBe('#16171b')
    );

    // Keystrokes forward to POST /input
    act(() => {
      termInstance.emitData('git status\r');
    });
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/workspace-terminals/${TERM_1_ID}/input`,
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ data: 'git status\r' })
        })
      )
    );

    // Exit SSE event clears green live dot and displays exited status banner
    await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThanOrEqual(1));
    act(() => {
      FakeEventSource.instances.at(-1)!.emit('exit', {
        type: 'exit',
        terminalId: TERM_1_ID,
        seq: 3,
        exitCode: 1,
        signal: null,
        exitedAt: NOW
      });
    });

    expect(await screen.findByText(/进程已结束（退出码 1）/)).toBeVisible();
    expect(trigger.querySelector('.wt-trigger__live-dot')).toBeNull();
    document.documentElement.removeAttribute('data-theme');
  });

  it('syncs POST /resize when FitAddon resolves to 80x24 against a 120x30 backend session', async () => {
    xtermHarness.fitDimensions = { cols: 80, rows: 24 };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === '/api/local-apps') return jsonResponse({ data: { apps: LOCAL_APPS } });
      if (url === `/api/chats/${CHAT_ID}/terminals` && method === 'GET') {
        return jsonResponse({
          data: {
            items: [
              {
                terminalId: TERM_1_ID,
                chatId: CHAT_ID,
                title: '终端 1',
                cwd: '/workspace/my-repo',
                shell: '/bin/zsh',
                cols: 120,
                rows: 30,
                status: 'running',
                exitCode: null,
                signal: null,
                pid: 4101,
                latestSeq: 0,
                createdAt: NOW,
                exitedAt: null
              }
            ]
          }
        });
      }
      if (url === `/api/workspace-terminals/${TERM_1_ID}/resize` && method === 'POST') {
        return jsonResponse({ data: { cols: 80, rows: 24 } });
      }
      return jsonResponse({ data: { accepted: true } });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <div>
        <WorkspaceTerminalTrigger chatId={CHAT_ID} chatDirectory="/workspace/my-repo" />
        <WorkspaceTerminalDrawerSlot
          chatId={CHAT_ID}
          chatDirectory="/workspace/my-repo"
          onQuoteText={() => undefined}
        />
      </div>
    );

    fireEvent.click(screen.getByRole('button', { name: '工作区终端' }));
    await screen.findByLabelText('工作区终端抽屉');

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/workspace-terminals/${TERM_1_ID}/resize`,
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ cols: 80, rows: 24 })
        })
      )
    );
    expect(xtermHarness.instances.at(-1)?.options.cols).toBe(120);
    expect(xtermHarness.instances.at(-1)?.options.rows).toBe(30);
  });

  it('complies strictly with SIDERA Web UI redlines across features/workspace-terminal', () => {
    const featureDir = path.resolve(
      process.cwd(),
      'apps/web/src/features/workspace-terminal'
    );
    const files = fs.readdirSync(featureDir);
    expect(files.length).toBeGreaterThanOrEqual(6);
    for (const file of files) {
      const content = fs.readFileSync(path.join(featureDir, file), 'utf8');
      expect(content, `${file} must not use native <select>`).not.toMatch(/<select\b/i);
      expect(content, `${file} must not use undefined var(--text)`).not.toContain('var(--text)');
      expect(content, `${file} must not use bare var(--accent)`).not.toContain('var(--accent)');
      expect(content, `${file} must not use transition: all`).not.toMatch(/transition\s*:\s*all\b/i);
      expect(content, `${file} must not contain personal paths`).not.toMatch(
        /\/Users\/[a-z0-9._-]+\//i
      );
    }
  });
});
