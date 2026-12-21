// @vitest-environment jsdom
import * as React from 'react';
import '@testing-library/jest-dom/vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ChatDetailResponse,
  ChatSummary,
  RemoteStatus
} from '../src/shared/types';
import { WorkspaceDrawer } from '../src/panels/chats/WorkspaceDrawer';
import { WorkspaceTerminalDrawer } from '../src/panels/chats/WorkspaceTerminalDrawer';
import { ChatsPanel } from '../src/panels/chats';
import { ChatSidebar } from '../src/panels/chats/ChatSidebar';
import { ContextMenuHost } from '../src/shared/context-menu';

class MockEventSource {
  static instances: MockEventSource[] = [];
  readonly url: string;
  readyState = 1;
  closed = false;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }
  close(): void {
    this.closed = true;
    this.readyState = 2;
  }
  emit(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }
}

interface CallRecord {
  readonly method: string;
  readonly url: string;
  readonly path: string;
  readonly body: unknown;
}
type RouteHandler = (call: CallRecord) => unknown;

function installFetch(handlers: Record<string, RouteHandler> = {}): {
  readonly calls: CallRecord[];
} {
  const calls: CallRecord[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      const rawUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(rawUrl, 'http://localhost');
      let body: unknown;
      if (typeof init?.body === 'string' && init.body.length > 0) {
        try {
          body = JSON.parse(init.body);
        } catch {
          body = init.body;
        }
      }
      const call: CallRecord = { method, url: rawUrl, path: url.pathname, body };
      calls.push(call);
      const handler = handlers[`${method} ${url.pathname}`];
      const payload = handler ? handler(call) : {};
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify(payload);
        }
      } as unknown as Response;
    })
  );
  return { calls };
}

const NOW = '2026-12-21T08:00:00.000Z';

const SAMPLE_ROLES = [
  {
    id: 'assistant',
    name: '日常助手',
    description: '通用助手',
    avatar: 'pixel:assistant',
    skillSlugs: [],
    mcpServerNames: []
  },
  {
    id: 'manager',
    name: '项目总管',
    description: '统筹项目',
    avatar: 'pixel:manager',
    skillSlugs: [],
    mcpServerNames: []
  }
];

const LOOPBACK_STATUS: RemoteStatus = {
  authMode: 'local_loopback',
  remoteEnabled: false,
  machineLabel: 'Studio Mac',
  addresses: [],
  devices: []
};

beforeEach(() => {
  MockEventSource.instances = [];
  vi.stubGlobal('EventSource', MockEventSource as unknown as typeof EventSource);
  window.localStorage.clear();
  vi.restoreAllMocks();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('L4-V2-B WorkspaceDrawer & WorkspaceTerminalDrawer', () => {
  it('previews highlighted lines from focus request, quotes selected line range, switches Git Unified/Split, and opens local editor', async () => {
    const { calls } = installFetch({
      'GET /api/workspace/tree': () => ({
        root: '/tmp/project',
        path: '',
        entries: [
          { name: 'App.tsx', path: 'src/App.tsx', kind: 'file', size: 24, ignoredOrHeavy: false }
        ]
      }),
      'GET /api/workspace/file': (call) => ({
        root: '/tmp/project',
        path: new URL(call.url, 'http://localhost').searchParams.get('path') ?? 'src/App.tsx',
        size: 24,
        truncated: false,
        binary: false,
        content: 'const a = 1;\nconst b = 2;\n'
      }),
      'GET /api/workspace/git-status': () => ({
        isGitRepo: true,
        branch: 'main',
        files: [{ path: 'src/App.tsx', status: 'M' }]
      }),
      'GET /api/workspace/git-diff': () => ({
        isGitRepo: true,
        path: 'src/App.tsx',
        diff: 'diff --git a/src/App.tsx b/src/App.tsx\n@@ -1 +1 @@\n-old line\n+new line\n',
        truncated: false
      }),
      'GET /api/local-apps': () => ({
        apps: [
          { id: 'cursor', name: 'Cursor', kind: 'editor', installed: true },
          { id: 'finder', name: 'Finder', kind: 'system', installed: true }
        ],
        installedIds: ['cursor', 'finder'],
        platform: 'darwin'
      }),
      'POST /api/workspace/open-local': () => ({ opened: true })
    });
    const onQuoteFile = vi.fn();
    const onGitStats = vi.fn();
    const onClose = vi.fn();
    render(
      <WorkspaceDrawer
        open
        authMode="local_loopback"
        cwd="/tmp/project"
        focusRequest={{ nonce: 1, path: 'src/App.tsx', lineStart: 2, lineEnd: 2 }}
        onClose={onClose}
        onQuoteFile={onQuoteFile}
        onGitStats={onGitStats}
      />
    );
    const preview = await screen.findByTestId('file-preview');
    expect(preview.textContent).toContain('const b = 2;');
    expect(preview.querySelector('[data-line="2"]')?.className).toContain('hl');
    fireEvent.click(screen.getByRole('button', { name: '选择第 2 行' }));
    fireEvent.click(screen.getByRole('button', { name: /引用选中行段/ }));
    expect(onQuoteFile).toHaveBeenCalledWith('src/App.tsx', '2');

    const editorButton = await screen.findByRole('button', { name: '在 Cursor 打开' });
    fireEvent.click(editorButton);
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === 'POST' &&
            call.path === '/api/workspace/open-local' &&
            (call.body as Record<string, unknown> | undefined)?.appId === 'cursor' &&
            (call.body as Record<string, unknown> | undefined)?.directory === '/tmp/project'
        )
      ).toBe(true)
    );

    fireEvent.click(screen.getByRole('tab', { name: /Git 变更/ }));
    expect(await screen.findByText('src/App.tsx')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /查看全部 Diff/ }));
    expect(await screen.findByLabelText('Unified Diff')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Split' }));
    expect(screen.getByLabelText('Split Diff')).toBeTruthy();
    expect(screen.getByLabelText('Split Diff').textContent).toContain('+new line');
    fireEvent.click(screen.getByRole('button', { name: '关闭文件抽屉' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('runs the terminal drawer with tab lifecycle, SSE replay, fallback input, selection quote, collapse keep-alive and external terminal split button', async () => {
    const { calls } = installFetch({
      'GET /api/chats/s1/terminals': () => ({ terminals: [] }),
      'POST /api/chats/s1/terminals': () => ({
        terminal: {
          terminalId: 'term-1',
          id: 'term-1',
          chatId: 's1',
          title: '终端 1',
          cwd: '/tmp/project',
          shell: '/bin/zsh',
          cols: 120,
          rows: 30,
          status: 'running',
          running: true,
          exited: false,
          createdAt: NOW
        }
      }),
      'POST /api/workspace-terminals/term-1/input': () => ({ ok: true }),
      'DELETE /api/workspace-terminals/term-1': () => ({ closed: true, terminalId: 'term-1' }),
      'GET /api/local-apps': () => ({
        apps: [{ id: 'ghostty', name: 'Ghostty', kind: 'terminal', installed: true }],
        installedIds: ['ghostty'],
        platform: 'darwin'
      }),
      'POST /api/workspace/open-local': () => ({ opened: true })
    });
    const onQuote = vi.fn();
    const onCollapse = vi.fn();
    const onRequestOpen = vi.fn();
    const onActiveChange = vi.fn();
    const { rerender } = render(
      <WorkspaceTerminalDrawer
        open
        chatId="s1"
        cwd="/tmp/project"
        authMode="local_loopback"
        height={260}
        onHeightChange={vi.fn()}
        onCollapse={onCollapse}
        onRequestOpen={onRequestOpen}
        onQuote={onQuote}
        onActiveChange={onActiveChange}
      />
    );
    await waitFor(() =>
      expect(calls.some((call) => call.method === 'POST' && call.path === '/api/chats/s1/terminals')).toBe(true)
    );
    await waitFor(() =>
      expect(
        MockEventSource.instances.some((instance) =>
          instance.url.includes('/api/workspace-terminals/term-1/events?afterSeq=0')
        )
      ).toBe(true)
    );
    const source = MockEventSource.instances.find((instance) =>
      instance.url.includes('/api/workspace-terminals/term-1/events')
    )!;
    act(() => {
      source.emit({
        seq: 0,
        kind: 'snapshot',
        terminalId: 'term-1',
        data: '',
        latestSeq: 0,
        terminal: {
          terminalId: 'term-1',
          id: 'term-1',
          chatId: 's1',
          title: '终端 1',
          cwd: '/tmp/project',
          shell: '/bin/zsh',
          cols: 120,
          rows: 30,
          status: 'running',
          running: true,
          exited: false,
          createdAt: NOW
        }
      });
      source.emit({
        seq: 1,
        kind: 'output',
        terminalId: 'term-1',
        data: 'hello terminal\r\n'
      });
    });
    const fallback = await screen.findByTestId('terminal-fallback');
    expect(fallback.textContent).toContain('hello terminal');
    expect(onActiveChange).toHaveBeenCalledWith(true);

    const input = screen.getByLabelText('终端输入');
    fireEvent.change(input, { target: { value: 'ls' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.path === '/api/workspace-terminals/term-1/input' &&
            (call.body as Record<string, unknown> | undefined)?.data === 'ls\r' &&
            (call.body as Record<string, unknown> | undefined)?.repairBracketedPaste === true
        )
      ).toBe(true)
    );

    vi.spyOn(window, 'getSelection').mockReturnValue({
      toString: () => 'hello terminal'
    } as unknown as Selection);
    fireEvent.mouseUp(fallback);
    const quoteBtn = await screen.findByTestId('terminal-quote-selection');
    fireEvent.click(quoteBtn);
    expect(onQuote).toHaveBeenCalledWith('hello terminal');

    const extButton = await screen.findByRole('button', { name: /在 Ghostty 打开/ });
    fireEvent.click(extButton);
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.path === '/api/workspace/open-local' &&
            (call.body as Record<string, unknown> | undefined)?.appId === 'ghostty'
        )
      ).toBe(true)
    );

    fireEvent.click(screen.getByRole('button', { name: '收起终端' }));
    expect(onCollapse).toHaveBeenCalled();
    rerender(
      <WorkspaceTerminalDrawer
        open={false}
        chatId="s1"
        cwd="/tmp/project"
        authMode="local_loopback"
        height={260}
        onHeightChange={vi.fn()}
        onCollapse={onCollapse}
        onRequestOpen={onRequestOpen}
        onQuote={onQuote}
        onActiveChange={onActiveChange}
      />
    );
    expect(screen.getByText(/后台保活 1 个标签/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '展开终端' }));
    expect(onRequestOpen).toHaveBeenCalled();
    rerender(
      <WorkspaceTerminalDrawer
        open
        chatId="s1"
        cwd="/tmp/project"
        authMode="local_loopback"
        height={260}
        onHeightChange={vi.fn()}
        onCollapse={onCollapse}
        onRequestOpen={onRequestOpen}
        onQuote={onQuote}
        onActiveChange={onActiveChange}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '关闭终端 终端 1' }));
    await waitFor(() =>
      expect(calls.some((call) => call.method === 'DELETE' && call.path === '/api/workspace-terminals/term-1')).toBe(true)
    );
  });
});

const baseChat = (overrides: Partial<ChatSummary> = {}): ChatSummary => ({
  id: 's1',
  sessionId: 's1',
  title: '跨 CLI 对话',
  pinned: false,
  archived: false,
  createdAt: NOW,
  updatedAt: NOW,
  runtimeId: 'claude',
  cwd: '/tmp/project',
  profileId: 'assistant',
  model: 'sonnet',
  effort: null,
  turnCount: 1,
  running: false,
  status: 'idle',
  ...overrides
});

const baseDetail = (chat: ChatSummary, assistantText = '请看 `App.tsx:42`'): ChatDetailResponse => ({
  chat,
  state: {
    sessionId: chat.id,
    runtimeId: chat.runtimeId,
    cwd: chat.cwd ?? '/tmp/project',
    profileId: chat.profileId,
    model: chat.model,
    effort: chat.effort,
    turnCount: chat.turnCount,
    nativeCursors: {},
    queuedInputs: [],
    createdAt: NOW,
    updatedAt: NOW
  },
  running: chat.running,
  latestEventSeq: 1,
  ledger: [
    {
      kind: 'turn_completed',
      seq: 1,
      turnNumber: 1,
      turnId: 'turn-1',
      runtimeId: chat.runtimeId,
      model: chat.model,
      userText: '请检查这个文件',
      assistantText,
      toolSummaries: [],
      timestamp: NOW
    }
  ],
  pendingAskUser: null,
  queuedInputs: []
});

function commonRoutes(overrides: Record<string, RouteHandler> = {}): Record<string, RouteHandler> {
  return {
    'GET /api/remote/status': () => LOOPBACK_STATUS,
    'GET /api/task-spaces': () => ({ spaces: [] }),
    'GET /api/roles': () => ({ roles: SAMPLE_ROLES, avatars: [] }),
    'GET /api/runtimes': () => ({ runtimes: [] }),
    'GET /api/skills': () => ({ skills: [] }),
    'GET /api/chats': () => ({ chats: [] }),
    ...overrides
  };
}

describe('L4-V2-B chats sidebar, cold draft hero, /btw card, smart file chips & Ctrl+` terminal drawer', () => {
  it('renders pinned/project/branch tree, unread/stop/archive states, performs IME-safe inline rename and creates chats only on draft send', async () => {
    const siblings = [
      baseChat({ id: 's-pin', title: '置顶对话', pinned: true }),
      baseChat({ id: 's-root', title: '主对话', cwd: '/tmp/project', repoRoot: '/tmp/project' }),
      baseChat({
        id: 's-child',
        title: '子任务对话',
        cwd: '/tmp/project',
        repoRoot: '/tmp/project',
        parentChatId: 's-root',
        branch: 'feat/child',
        unreadCompletedAt: NOW
      }),
      baseChat({
        id: 's-run',
        title: '运行中对话',
        cwd: '/tmp/project',
        repoRoot: '/tmp/project',
        running: true,
        status: 'running'
      }),
      baseChat({
        id: 's-arch',
        title: '旧归档对话',
        cwd: '/tmp/project',
        repoRoot: '/tmp/project',
        archived: true
      })
    ];
    const createdChat = baseChat({
      id: 'new-1',
      sessionId: 'new-1',
      title: '新对话',
      unbound: true,
      cwd: null
    });
    const { calls } = installFetch(
      commonRoutes({
        'GET /api/chats': () => ({ chats: siblings }),
        'POST /api/chats': () => ({
          chat: createdChat,
          state: baseDetail(createdChat).state,
          id: 'new-1',
          sessionId: 'new-1'
        }),
        'POST /api/chats/new-1/messages': () => ({ mode: 'started', sessionId: 'new-1' }),
        'GET /api/chats/new-1': () => ({
          ...baseDetail(createdChat, ''),
          ledger: []
        }),
        'POST /api/chats/s-run/interrupt': () => ({ accepted: true })
      })
    );
    render(<ChatsPanel authMode="local_loopback" />);
    expect(await screen.findByRole('heading', { name: '对话' })).toBeTruthy();
    expect(await screen.findByText('置顶')).toBeTruthy();
    expect(screen.getByText('project')).toBeTruthy();
    expect(screen.getAllByText(/feat\/child/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByTestId('unread-dot')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '停止对话' }));
    await waitFor(() =>
      expect(calls.some((call) => call.path === '/api/chats/s-run/interrupt')).toBe(true)
    );
    fireEvent.click(await screen.findByRole('button', { name: /已归档 · 1/ }));
    expect(await screen.findByText('旧归档对话')).toBeTruthy();
    expect(screen.getByRole('button', { name: '恢复对话' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '彻底删除对话' })).toBeTruthy();

    expect(calls.some((call) => call.method === 'POST' && call.path === '/api/chats')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '新建对话' }));
    const draft = await screen.findByTestId('chat-draft-hero');
    expect(draft.getAttribute('data-draft-slot')).toBe('__new__');
    expect(screen.getAllByTestId('draft-hero-capsule')).toHaveLength(4);
    const textarea = screen.getByLabelText('新对话消息内容');
    fireEvent.change(textarea, { target: { value: '第一条草稿消息' } });
    fireEvent.click(screen.getByRole('combobox', { name: '草稿智能体' }));
    fireEvent.click(screen.getByRole('option', { name: /项目总管/ }));
    expect((textarea as HTMLTextAreaElement).value).toBe('第一条草稿消息');
    expect(calls.some((call) => call.method === 'POST' && call.path === '/api/chats')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '发送第一条消息' }));
    await waitFor(() =>
      expect(calls.some((call) => call.method === 'POST' && call.path === '/api/chats')).toBe(true)
    );
    const createCall = calls.find((call) => call.method === 'POST' && call.path === '/api/chats')!;
    expect(createCall.body).toMatchObject({
      profileId: 'manager',
      runtimeId: 'claude',
      unbound: true,
      cwd: null
    });
    expect(
      calls.some(
        (call) =>
          call.path === '/api/chats/new-1/messages' &&
          (call.body as Record<string, unknown> | undefined)?.text === '第一条草稿消息'
      )
    ).toBe(true);

    cleanup();
    const onRename = vi.fn();
    render(
      <>
        <ChatSidebar
          chats={[baseChat({ id: 'rename-me', title: '待改名对话' })]}
          loading={false}
          selectedId={null}
          query=""
          onQueryChange={vi.fn()}
          onNewChat={vi.fn()}
          onSelect={vi.fn()}
          onTogglePin={vi.fn()}
          onToggleArchive={vi.fn()}
          onInterrupt={vi.fn()}
          onDelete={vi.fn()}
          onRename={onRename}
          onMarkUnread={vi.fn()}
        />
        <ContextMenuHost />
      </>
    );
    const row = document.querySelector('.chat-sidebar-row') as HTMLElement;
    fireEvent.contextMenu(row, { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByRole('menuitem', { name: '重命名' }));
    const renameInput = screen.getByLabelText('重命名对话');
    fireEvent.change(renameInput, { target: { value: '新名字' } });
    fireEvent.compositionStart(renameInput);
    fireEvent.keyDown(renameInput, { key: 'Enter' });
    expect(onRename).not.toHaveBeenCalled();
    fireEvent.compositionEnd(renameInput);
    fireEvent.keyDown(renameInput, { key: 'Enter' });
    await waitFor(() => expect(onRename).toHaveBeenCalled());
    expect(onRename.mock.calls[0]?.[1]).toBe('新名字');
  }, 20_000);

  it('runs /btw card, !shell card, smart file chip into highlighted drawer, share/trace modals, find bar and Ctrl+` terminal drawer', async () => {
    const chat = baseChat({ id: 's1', title: '主对话', repoRoot: '/tmp/project' });
    let shellChat = chat;
    const { calls } = installFetch(
      commonRoutes({
        'GET /api/chats': () => ({ chats: [chat] }),
        'GET /api/chats/s1': () => baseDetail(chat),
        'GET /api/workspace/file-index': () => ({
          root: '/tmp/project',
          files: ['src/App.tsx'],
          total: 1,
          limit: 5000,
          truncated: false
        }),
        'GET /api/workspace/git-status': () => ({
          isGitRepo: false,
          branch: null,
          files: []
        }),
        'GET /api/workspace/tree': () => ({ root: '/tmp/project', path: '', entries: [] }),
        'GET /api/workspace/file': () => ({
          root: '/tmp/project',
          path: 'src/App.tsx',
          size: 16,
          truncated: false,
          binary: false,
          content: 'const x = 1;\n'
        }),
        'GET /api/local-apps': () => ({
          apps: [{ id: 'cursor', name: 'Cursor', kind: 'editor', installed: true }],
          installedIds: ['cursor'],
          platform: 'darwin'
        }),
        'POST /api/chats/s1/side-question': (call) => ({
          ok: true,
          question: (call.body as Record<string, unknown>).question,
          answer: '原生旁路答案',
          usage: { inputTokens: 8, outputTokens: 3 },
          mechanism: 'native_fork',
          runtimeId: 'claude',
          answeredAt: NOW
        }),
        'POST /api/chats/s1/shell': () => {
          const record = {
            id: 'shl-1',
            command: 'echo hi',
            cwd: '/tmp/project',
            exitCode: 0,
            stdout: 'hi\n',
            stderr: '',
            truncated: false,
            timedOut: false,
            startedAt: NOW,
            completedAt: NOW,
            durationMs: 8
          };
          shellChat = { ...chat, shellRecords: [record] };
          return { ok: true, record, shellRecord: record, chat: shellChat };
        },
        'GET /api/chats/s1/terminals': () => ({ terminals: [] }),
        'POST /api/chats/s1/terminals': () => ({
          terminal: {
            terminalId: 'term-1',
            id: 'term-1',
            chatId: 's1',
            title: '终端 1',
            cwd: '/tmp/project',
            shell: '/bin/zsh',
            cols: 120,
            rows: 30,
            status: 'running',
            running: true,
            exited: false,
            createdAt: NOW
          }
        })
      })
    );
    render(<ChatsPanel authMode="local_loopback" />);
    const chatButton = await screen.findByRole('button', { name: /主对话/ });
    fireEvent.click(chatButton);
    expect(await screen.findByText('请检查这个文件')).toBeTruthy();
    const chip = await screen.findByRole('button', { name: 'App.tsx:42' });
    fireEvent.click(chip);
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === 'GET' &&
            call.path === '/api/workspace/file' &&
            (() => {
              const url = new URL(call.url, 'http://localhost');
              return url.searchParams.get('path') === 'src/App.tsx';
            })()
        )
      ).toBe(true)
    );
    expect(document.querySelector('.workspace-drawer')).toBeTruthy();

    const textarea = screen.getByLabelText('消息内容') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '/btw 为什么这样做？' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.path === '/api/chats/s1/side-question' &&
            (call.body as Record<string, unknown> | undefined)?.question === '为什么这样做？'
        )
      ).toBe(true)
    );
    const card = await screen.findByTestId('side-question-card');
    expect(card.textContent).toContain('旁路快问 · 未计入主对话上下文');
    expect(card.textContent).toContain('原生 fork');
    fireEvent.click(within(card).getByRole('button', { name: /引用到输入框/ }));
    expect(textarea.value).toContain('> 原生旁路答案');

    fireEvent.change(textarea, { target: { value: '' } });
    fireEvent.change(textarea, { target: { value: '!echo hi' } });
    fireEvent.click(screen.getByRole('button', { name: '运行命令' }));
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.path === '/api/chats/s1/shell' &&
            (call.body as Record<string, unknown> | undefined)?.command === 'echo hi'
        )
      ).toBe(true)
    );
    const shellCard = await screen.findByTestId('shell-command-card');
    expect(shellCard.textContent).toContain('退出码 0');
    expect(shellCard.textContent).toContain('echo hi');

    fireEvent.keyDown(window, { key: 'f', metaKey: true });
    expect(await screen.findByLabelText('会话内查找')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '分享' }));
    expect(await screen.findByRole('dialog', { name: '分享对话' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));

    fireEvent.click(screen.getByRole('button', { name: '更多对话操作' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '查看全量 Trace 轨迹' }));
    expect(await screen.findByTestId('trace-modal')).toBeTruthy();
    expect(screen.getByText(/输入 \| 模型 \| 工具 三泳道/)).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: '关闭' })[0]!);

    fireEvent.keyDown(window, { key: '`', ctrlKey: true });
    await waitFor(() =>
      expect(
        calls.some((call) => call.method === 'POST' && call.path === '/api/chats/s1/terminals')
      ).toBe(true)
    );
    await waitFor(() =>
      expect(
        MockEventSource.instances.some((instance) =>
          instance.url.includes('/api/workspace-terminals/term-1/events?afterSeq=0')
        )
      ).toBe(true)
    );
    expect(await screen.findByRole('tab', { name: /终端 1/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '收起终端' }));
    expect(await screen.findByRole('button', { name: '展开终端' })).toBeTruthy();
  }, 25_000);
});
