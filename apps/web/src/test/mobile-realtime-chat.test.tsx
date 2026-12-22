// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const capturedStreams: Array<{ records: any[]; inputs: any[] }> = [];
let useRealStream = false;

vi.mock('../panels/chats/workspace-terminal/WorkspaceTerminal', () => ({
  useTerminal: () => ({ quotes: [], setQuotes: vi.fn() }),
  TerminalProvider: ({ children }: any) => children,
  TerminalTrigger: () => null,
  TerminalDrawer: () => null
}));

vi.mock('../panels/chats/Drawer', () => ({
  useTree: () => [],
  Drawer: () => null
}));

vi.mock('../panels/chats/Stream', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../panels/chats/Stream')>();
  return {
    ...actual,
    Stream: (props: any) => {
      capturedStreams.push({ records: props.records, inputs: props.inputs });
      if (useRealStream) {
        return <actual.Stream {...props} />;
      }
      return (
        <div data-testid="mock-stream" data-record-count={props.records.length}>
          {props.records.map((r: any) => `${r.sequence}:${r.kind}:${r.data?.text ?? ''}`).join('|')}
        </div>
      );
    }
  };
});

vi.mock('../panels/chats/Trace', () => ({
  Trace: () => null
}));

vi.mock('../panels/task-space/TaskSpace', () => ({
  ProjectNav: () => null,
  TaskSpace: () => null
}));

vi.mock('../panels/task-space/Sharing', () => ({
  ShareTrigger: () => null,
  ShareCard: () => null,
  openShare: vi.fn()
}));

import { Chat, reconcileInputsWithRecords } from '../panels/chats/Chat';
import { Composer } from '../panels/chats/Composer';
import { ctx } from '../shared/core';
import { App } from '../main';

interface FetchRecord {
  readonly url: string;
  readonly method: string;
  readonly body: any;
}

class MockEventSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: MockEventSource[] = [];

  readonly url: string;
  readyState = MockEventSource.OPEN;
  closed = false;
  onopen: ((ev: Event) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;

  constructor(url: string) {
    super();
    this.url = url;
    MockEventSource.instances.push(this);
  }

  emitOpen() {
    act(() => {
      const ev = new Event('open');
      this.onopen?.(ev);
      this.dispatchEvent(ev);
    });
  }

  emitError() {
    act(() => {
      const ev = new Event('error');
      this.onerror?.(ev);
      this.dispatchEvent(ev);
    });
  }

  emitMessage(data: unknown, type = 'message') {
    act(() => {
      const ev = new MessageEvent(type, { data: JSON.stringify(data) });
      if (type === 'message') this.onmessage?.(ev);
      this.dispatchEvent(ev);
    });
  }

  close() {
    this.closed = true;
    this.readyState = MockEventSource.CLOSED;
  }
}

let container: HTMLDivElement;
let root: Root;
let calls: FetchRecord[];
let visibilityStateValue: DocumentVisibilityState = 'visible';
let hiddenValue = false;

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function setVisibility(state: DocumentVisibilityState) {
  visibilityStateValue = state;
  hiddenValue = state === 'hidden';
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

async function flushAsync(rounds = 8, advanceMs = 25) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
  await act(async () => {
    vi.advanceTimersByTime(advanceMs);
  });
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function renderNode(node: ReactNode) {
  act(() => {
    flushSync(() => root.render(node));
  });
}

function makeChatApp(overrides: Record<string, any> = {}) {
  const { current: currentOverrides, ...rest } = overrides;
  const role = { roleId: 'r1', name: 'Developer', runtimeConfigId: 'rc1', resources: [] };
  const cfg = {
    runtimeConfigId: 'rc1',
    runtimeId: 'rt1',
    model: { providerId: 'google', modelId: 'gemini-4', variant: 'high' }
  };
  const rt = {
    runtimeId: 'rt1',
    capabilities: { permissionModes: { constraints: { defaultMode: 'full-access', supportedModes: ['full-access'] } } }
  };
  const chat = {
    chatId: 'c1',
    title: 'Mobile Realtime Chat',
    roleId: 'r1',
    directory: '/repo/project',
    revision: 1,
    status: 'active',
    queuePaused: false,
    updatedAt: '2026-12-16T07:00:00.000Z',
    settings: {},
    ...currentOverrides
  };
  return {
    chats: [chat],
    roles: [role],
    configs: [cfg],
    rt: [rt],
    res: [],
    keys: [],
    mem: [],
    apps: [],
    work: {},
    seed: {},
    unread: [],
    running: '',
    pulse: 0,
    chatPulse: 0,
    sidebar: false,
    mobile: false,
    view: 0,
    setView: vi.fn(),
    side: vi.fn(),
    go: vi.fn(),
    fresh: vi.fn(),
    pop: vi.fn(),
    close: vi.fn(),
    mob: vi.fn(),
    setUnread: vi.fn(),
    invalidate: vi.fn(),
    R: vi.fn(),
    refresh: vi.fn(async () => undefined),
    refreshChats: vi.fn(async () => undefined),
    ...rest,
    current: currentOverrides === null ? null : chat
  };
}

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  sessionStorage.clear();
  localStorage.clear();
  calls = [];
  capturedStreams.length = 0;
  useRealStream = false;
  MockEventSource.instances = [];
  visibilityStateValue = 'visible';
  hiddenValue = false;
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visibilityStateValue
  });
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    get: () => hiddenValue
  });
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({
      matches: false,
      media: '',
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn()
    }))
  );
  vi.stubGlobal('EventSource', MockEventSource);
  Element.prototype.scrollIntoView = vi.fn();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  useRealStream = false;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  act(() => {
    flushSync(() => root.unmount());
  });
  delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  container.remove();
});

describe('F5 mobile realtime chat & anti-storm hotfix', () => {
  it('routes chats.changed / chat.metadata_updated / chat.unread through single-endpoint refreshChats() instead of 8-endpoint refresh()', async () => {
    let chatListTitle = '初始对话';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ url, method, body });
        if (url === '/api/remote/status') {
          return jsonResponse({
            ok: true,
            data: { authenticated: true, authMode: 'local_loopback', remoteEnabled: false, machineId: 'm1', machineLabel: 'Mac' }
          });
        }
        if (url === '/api/federation/status') {
          return jsonResponse({ error: 'not_found' }, 404);
        }
        if (url === '/api/chats?includeArchived=1') {
          return jsonResponse({
            ok: true,
            data: [
              {
                chatId: 'c1',
                title: chatListTitle,
                roleId: 'r1',
                status: 'active',
                updatedAt: '2026-12-16T07:00:00.000Z',
                settings: {}
              }
            ]
          });
        }
        if (url === '/api/runtimes') return jsonResponse({ ok: true, data: [], preferences: {} });
        if (url === '/api/local-apps') return jsonResponse({ ok: true, data: { apps: [] } });
        if (url === '/api/chats/c1/records?after=0&limit=200') {
          return jsonResponse({ ok: true, data: { records: [], nextSequence: 0, hasMore: false } });
        }
        return jsonResponse({ ok: true, data: [] });
      })
    );

    renderNode(<App />);
    await flushAsync();

    // Initial boot triggers 1 full 8-endpoint refresh
    expect(calls.some((c) => c.url === '/api/roles?includeArchived=true')).toBe(true);
    expect(calls.some((c) => c.url === '/api/chats?includeArchived=1')).toBe(true);

    const uiStream = MockEventSource.instances.find((s) => s.url === '/api/ui-events');
    expect(uiStream).toBeDefined();
    uiStream!.emitOpen(); // First open -> 0 extra refreshes

    // Burst of 4 chat-scoped ui-events within 60ms -> debounced to ONE /api/chats?includeArchived=1 call
    calls = [];
    chatListTitle = '弱网轻刷新标题';
    uiStream!.emitMessage({ id: '1', type: 'chats.changed', chatId: 'c1', reason: 'input_submitted' }, 'chats.changed');
    act(() => {
      vi.advanceTimersByTime(30);
    });
    uiStream!.emitMessage({ id: '2', type: 'chat.metadata_updated', chatId: 'c1' }, 'chat.metadata_updated');
    act(() => {
      vi.advanceTimersByTime(30);
    });
    uiStream!.emitMessage({ id: '3', type: 'chat.unread', chatId: 'c2' }, 'chat.unread');
    uiStream!.emitMessage({ id: '4', type: 'chats.changed', chatId: 'c1', reason: 'terminal' }, 'chats.changed');

    await flushAsync(8, 160);

    const apiUrls = calls.map((c) => c.url);
    expect(apiUrls.filter((u) => u === '/api/chats?includeArchived=1')).toHaveLength(1);
    expect(apiUrls.some((u) => u.includes('/api/roles'))).toBe(false);
    expect(apiUrls.some((u) => u.includes('/api/runtime-configs'))).toBe(false);
    expect(apiUrls.some((u) => u.includes('/api/runtimes'))).toBe(false);
    expect(apiUrls.some((u) => u.includes('/api/resources'))).toBe(false);
    expect(apiUrls.some((u) => u.includes('/api/credentials'))).toBe(false);
    expect(apiUrls.some((u) => u.includes('/api/memory-connections'))).toBe(false);
    expect(apiUrls.some((u) => u.includes('/api/local-apps'))).toBe(false);
    expect(container.querySelector('.crumb .title')?.textContent).toBe('弱网轻刷新标题');

    // catalog.changed triggers full 8-endpoint refresh
    calls = [];
    uiStream!.emitMessage({ id: '5', type: 'catalog.changed' }, 'catalog.changed');
    await flushAsync(8, 160);
    expect(calls.some((c) => c.url === '/api/roles?includeArchived=true')).toBe(true);
    expect(calls.some((c) => c.url === '/api/runtimes')).toBe(true);

    // Reconnect (second onopen) triggers full 8-endpoint refresh
    calls = [];
    uiStream!.emitOpen();
    await flushAsync(8, 160);
    expect(calls.some((c) => c.url === '/api/roles?includeArchived=true')).toBe(true);
  });

  it('clears draft, unlocks Composer, and triggers reload/jump immediately on 202 without awaiting refreshChats()', async () => {
    let resolveChatsRefresh!: () => void;
    const pendingRefreshChats = new Promise<void>((resolve) => {
      resolveChatsRefresh = resolve;
    });
    const refresh = vi.fn(async () => undefined);
    const refreshChats = vi.fn(() => pendingRefreshChats);
    const reload = vi.fn();
    const jump = vi.fn();
    let draft = 'hello fast send';
    const write = vi.fn((next: string) => {
      draft = next;
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ url, method, body });
        if (url === '/api/chats/c1/inputs' && method === 'POST') {
          return jsonResponse({ ok: true, data: { inputId: 'in-1', status: 'queued' } }, 202);
        }
        return jsonResponse({ ok: true, data: { models: [] } });
      })
    );

    const app = makeChatApp({ refresh, refreshChats });
    const renderView = () =>
      renderNode(
        <ctx.Provider value={app}>
          <Composer
            data={{ inputs: [], records: [] }}
            draft={draft}
            write={write}
            editDir={vi.fn()}
            attach={[]}
            setAttach={vi.fn()}
            dir="/repo/project"
            reload={reload}
            bottom={false}
            jump={jump}
          />
        </ctx.Provider>
      );

    renderView();
    const sendBtn = container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!;
    act(() => {
      flushSync(() => sendBtn.click());
    });
    await flushAsync();

    // Even while refreshChats() is still pending over slow RTT, input is cleared, reload & jump ran, and textarea is unlocked
    expect(calls.some((c) => c.url === '/api/chats/c1/inputs' && c.method === 'POST')).toBe(true);
    expect(write).toHaveBeenCalledWith('');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(jump).toHaveBeenCalledTimes(1);
    expect(refreshChats).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();

    renderView();
    const textarea = container.querySelector('textarea')!;
    expect(textarea.value).toBe('');
    expect(textarea.disabled).toBe(false);

    resolveChatsRefresh();
    await flushAsync();
  });

  it('uses lightweight refreshChats() before navigating on new chat creation', async () => {
    const refresh = vi.fn(async () => undefined);
    const refreshChats = vi.fn(async () => undefined);
    const go = vi.fn();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ url, method, body });
        if (url === '/api/chats' && method === 'POST') {
          return jsonResponse({ ok: true, data: { chatId: 'c-new', revision: 1 } }, 201);
        }
        if (url === '/api/chats/c-new/inputs' && method === 'POST') {
          return jsonResponse({ ok: true, data: { inputId: 'in-new', status: 'queued' } }, 202);
        }
        return jsonResponse({ ok: true, data: { models: [] } });
      })
    );

    const app = makeChatApp({ current: null, refresh, refreshChats, go });
    renderNode(
      <ctx.Provider value={app}>
        <Composer
          data={{ inputs: [], records: [] }}
          draft="first prompt"
          write={vi.fn()}
          editDir={vi.fn()}
          attach={[]}
          setAttach={vi.fn()}
          dir="/repo/project"
          reload={vi.fn()}
          bottom={false}
          jump={vi.fn()}
        />
      </ctx.Provider>
    );

    const sendBtn = container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!;
    act(() => {
      flushSync(() => sendBtn.click());
    });
    await flushAsync();

    expect(refreshChats).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();
    expect(go).toHaveBeenCalledWith('chats/c-new');
  });

  it('discards out-of-order refreshChats() responses superseded by a newer full refresh() or machine scope switch', async () => {
    let resolveSlowChats: ((res: Response) => void) | undefined;
    let resolveSlowFull: ((res: Response) => void) | undefined;
    let firstChats = true;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/remote/status') {
          return jsonResponse({
            ok: true,
            data: { authenticated: true, authMode: 'local_loopback', remoteEnabled: false, machineId: 'm1', machineLabel: 'Mac' }
          });
        }
        if (url === '/api/federation/status') return jsonResponse({ error: 'not_found' }, 404);
        if (url === '/api/chats?includeArchived=1') {
          if (firstChats) {
            firstChats = false;
            return jsonResponse({
              ok: true,
              data: [{ chatId: 'c1', title: '初始标题', roleId: 'r1', status: 'active', updatedAt: '2026-12-16T07:00:00.000Z', settings: {} }]
            });
          }
          if (resolveSlowChats === undefined) {
            return new Promise<Response>((resolve) => {
              resolveSlowChats = resolve;
            });
          }
          return jsonResponse({
            ok: true,
            data: [{ chatId: 'c1', title: '较新全量标题', roleId: 'r1', status: 'active', updatedAt: '2026-12-16T07:02:00.000Z', settings: {} }]
          });
        }
        if (url === '/api/roles?includeArchived=true' && resolveSlowChats !== undefined) {
          return new Promise<Response>((resolve) => {
            resolveSlowFull = resolve;
          });
        }
        if (url === '/api/runtimes') return jsonResponse({ ok: true, data: [], preferences: {} });
        if (url === '/api/local-apps') return jsonResponse({ ok: true, data: { apps: [] } });
        if (url === '/api/chats/c1/records?after=0&limit=200') {
          return jsonResponse({ ok: true, data: { records: [], nextSequence: 0, hasMore: false } });
        }
        return jsonResponse({ ok: true, data: [] });
      })
    );

    renderNode(<App />);
    await flushAsync();

    const uiStream = MockEventSource.instances.find((s) => s.url === '/api/ui-events')!;
    uiStream.emitOpen();

    // Start slow lightweight refreshChats()
    uiStream.emitMessage({ id: '1', type: 'chats.changed', chatId: 'c1' }, 'chats.changed');
    await flushAsync(4, 160);
    expect(resolveSlowChats).toBeDefined();

    // Supersede it with catalog.changed -> full refresh()
    uiStream.emitMessage({ id: '2', type: 'catalog.changed' }, 'catalog.changed');
    await flushAsync(4, 160);
    expect(resolveSlowFull).toBeDefined();

    // Full refresh finishes first with '较新全量标题'
    await act(async () => {
      resolveSlowFull!(jsonResponse({ ok: true, data: [] }));
    });
    await flushAsync();
    expect(container.querySelector('.crumb .title')?.textContent).toBe('较新全量标题');

    // Now the stale slow refreshChats() arrives with '过期旧标题' -> must be discarded
    await act(async () => {
      resolveSlowChats!(
        jsonResponse({
          ok: true,
          data: [{ chatId: 'c1', title: '过期旧标题', roleId: 'r1', status: 'active', updatedAt: '2026-12-16T06:00:00.000Z', settings: {} }]
        })
      );
    });
    await flushAsync();
    expect(container.querySelector('.crumb .title')?.textContent).toBe('较新全量标题');
  });

  it('F5-CR-01 Path A: slow full refresh() resolving after newer refreshChats() never rolls back db.chats', async () => {
    let phase: 'boot' | 'slow-full' | 'fast-chats' = 'boot';
    let resolveSlowRuntimes: ((res: Response) => void) | undefined;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/remote/status') {
          return jsonResponse({
            ok: true,
            data: { authenticated: true, authMode: 'local_loopback', remoteEnabled: false, machineId: 'm1', machineLabel: 'Mac' }
          });
        }
        if (url === '/api/federation/status') return jsonResponse({ error: 'not_found' }, 404);
        if (url === '/api/chats?includeArchived=1') {
          const title =
            phase === 'boot' ? '初始标题' : phase === 'slow-full' ? '慢全量旧标题' : '快单接口新对话标题';
          const list = [
            { chatId: 'c1', title, roleId: 'r1', status: 'active', updatedAt: '2026-12-16T07:00:00.000Z', settings: {} }
          ];
          if (phase === 'fast-chats') {
            list.push({
              chatId: 'c-new',
              title: '刚新建的对话',
              roleId: 'r1',
              status: 'active',
              updatedAt: '2026-12-16T07:05:00.000Z',
              settings: {}
            });
          }
          return jsonResponse({ ok: true, data: list });
        }
        if (url === '/api/runtimes') {
          if (phase === 'slow-full') {
            return new Promise<Response>((resolve) => {
              resolveSlowRuntimes = resolve;
            });
          }
          return jsonResponse({ ok: true, data: [], preferences: {} });
        }
        if (url === '/api/local-apps') return jsonResponse({ ok: true, data: { apps: [] } });
        if (url === '/api/chats/c1/records?after=0&limit=200') {
          return jsonResponse({ ok: true, data: { records: [], nextSequence: 0, hasMore: false } });
        }
        return jsonResponse({ ok: true, data: [] });
      })
    );

    renderNode(<App />);
    await flushAsync();
    expect(container.querySelector('.crumb .title')?.textContent).toBe('初始标题');

    const uiStream = MockEventSource.instances.find((s) => s.url === '/api/ui-events')!;
    uiStream.emitOpen();

    // t=0: start slow 8-endpoint refresh() (chats arrives with old snapshot, /runtimes stays pending)
    phase = 'slow-full';
    uiStream.emitMessage({ id: '1', type: 'catalog.changed' }, 'catalog.changed');
    await flushAsync(4, 160);
    expect(resolveSlowRuntimes).toBeDefined();

    // t=1: faster 1-endpoint refreshChats() completes with newer chats (including c-new sorted to top) before slow refresh() finishes
    phase = 'fast-chats';
    uiStream.emitMessage({ id: '2', type: 'chats.changed', chatId: 'c1' }, 'chats.changed');
    await flushAsync(8, 160);
    expect(container.querySelector('.crumb .title')?.textContent).toBe('刚新建的对话');

    // t=2: slow refresh() finally resolves -> must NOT overwrite newer db.chats or erase c-new
    await act(async () => {
      resolveSlowRuntimes!(jsonResponse({ ok: true, data: [], preferences: {} }));
    });
    await flushAsync();
    expect(container.querySelector('.crumb .title')?.textContent).toBe('刚新建的对话');
  });

  it('F5-CR-01 Path B: singleflight refreshChats() honors chatsDirtyRef even when superseded by concurrent full refresh()', async () => {
    let chatsCallIndex = 0;
    let resolveFlight1: ((res: Response) => void) | undefined;
    let fullRefreshTitle = '全量已落库标题';
    let dirtyFollowUpTitle = '脏标记续拉最新标题';

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push({ url, method: 'GET', body: undefined });
        if (url === '/api/remote/status') {
          return jsonResponse({
            ok: true,
            data: { authenticated: true, authMode: 'local_loopback', remoteEnabled: false, machineId: 'm1', machineLabel: 'Mac' }
          });
        }
        if (url === '/api/federation/status') return jsonResponse({ error: 'not_found' }, 404);
        if (url === '/api/chats?includeArchived=1') {
          chatsCallIndex += 1;
          if (chatsCallIndex === 1) {
            return jsonResponse({
              ok: true,
              data: [{ chatId: 'c1', title: '初始标题', roleId: 'r1', status: 'active', updatedAt: '2026-12-16T07:00:00.000Z', settings: {} }]
            });
          }
          if (chatsCallIndex === 2) {
            return new Promise<Response>((resolve) => {
              resolveFlight1 = resolve;
            });
          }
          if (chatsCallIndex === 3) {
            return jsonResponse({
              ok: true,
              data: [{ chatId: 'c1', title: fullRefreshTitle, roleId: 'r1', status: 'active', updatedAt: '2026-12-16T07:01:00.000Z', settings: {} }]
            });
          }
          return jsonResponse({
            ok: true,
            data: [{ chatId: 'c1', title: dirtyFollowUpTitle, roleId: 'r1', status: 'active', updatedAt: '2026-12-16T07:02:00.000Z', settings: {} }]
          });
        }
        if (url === '/api/runtimes') return jsonResponse({ ok: true, data: [], preferences: {} });
        if (url === '/api/local-apps') return jsonResponse({ ok: true, data: { apps: [] } });
        if (url === '/api/chats/c1/records?after=0&limit=200') {
          return jsonResponse({ ok: true, data: { records: [], nextSequence: 0, hasMore: false } });
        }
        return jsonResponse({ ok: true, data: [] });
      })
    );

    renderNode(<App />);
    await flushAsync();

    const uiStream = MockEventSource.instances.find((s) => s.url === '/api/ui-events')!;
    uiStream.emitOpen();

    // t=0: start refreshChats() #1 (remains pending)
    uiStream.emitMessage({ id: '1', type: 'chats.changed', chatId: 'c1' }, 'chats.changed');
    await flushAsync(4, 160);
    expect(resolveFlight1).toBeDefined();
    expect(chatsCallIndex).toBe(2);

    // t=1: concurrent full refresh() runs and finishes with '全量已落库标题'
    uiStream.emitMessage({ id: '2', type: 'catalog.changed' }, 'catalog.changed');
    await flushAsync(8, 160);
    expect(chatsCallIndex).toBe(3);
    expect(container.querySelector('.crumb .title')?.textContent).toBe(fullRefreshTitle);

    // t=2: another chats.changed merges into in-flight #1 -> sets chatsDirtyRef = true
    uiStream.emitMessage({ id: '3', type: 'chats.changed', chatId: 'c1' }, 'chats.changed');
    await flushAsync(4, 160);
    expect(chatsCallIndex).toBe(3);

    // t=3: flight #1 resolves with stale title -> must discard stale #1 AND re-fetch dirty follow-up (call #4)
    await act(async () => {
      resolveFlight1!(
        jsonResponse({
          ok: true,
          data: [{ chatId: 'c1', title: '过期#1标题', roleId: 'r1', status: 'active', updatedAt: '2026-12-16T06:00:00.000Z', settings: {} }]
        })
      );
    });
    await flushAsync();
    expect(chatsCallIndex).toBe(4);
    expect(container.querySelector('.crumb .title')?.textContent).toBe(dirtyFollowUpTitle);
  });

  it('F5-CR-02: paints newly fetched records immediately even when the subsequent /inputs request fails', async () => {
    let failInputsAfterInit = false;
    const serverRecords = [
      { sequence: 1, kind: 'input.submitted', data: { inputId: 'in-1', text: 'q1' } }
    ];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, method: init?.method ?? 'GET', body: undefined });
        if (url.startsWith('/api/chats/c1/records?')) {
          const afterMatch = /[?&]after=(\d+)/.exec(url);
          const after = afterMatch ? Number(afterMatch[1]) : 0;
          const delta = serverRecords.filter((r) => r.sequence > after);
          const nextSequence = delta.length ? delta.at(-1)!.sequence : after;
          return jsonResponse({ ok: true, data: { records: delta, nextSequence, hasMore: false } });
        }
        if (url.startsWith('/api/chats/c1/inputs?')) {
          if (failInputsAfterInit) {
            return jsonResponse({ error: 'gateway_timeout', message: 'weaknet timeout' }, 502);
          }
          return jsonResponse({
            ok: true,
            data: [{ inputId: 'in-1', kind: 'message', status: 'running', queueOrder: 1 }]
          });
        }
        return jsonResponse({ ok: true, data: [] });
      })
    );

    renderNode(
      <ctx.Provider value={makeChatApp()}>
        <Chat />
      </ctx.Provider>
    );
    await flushAsync();

    const sse = MockEventSource.instances[0]!;
    sse.emitOpen();

    // Server produces seq 2 while subsequent /inputs request fails on weak network
    serverRecords.push({ sequence: 2, kind: 'terminal', data: { inputId: 'in-1', text: 'instant-reply-despite-inputs-error' } });
    failInputsAfterInit = true;

    // Trigger catchUp(true) via reconnect open (silent background catchUp)
    sse.emitOpen();
    await flushAsync();

    const streamEl = container.querySelector('[data-testid="mock-stream"]')!;
    expect(streamEl.getAttribute('data-record-count')).toBe('2');
    expect(streamEl.textContent).toContain('2:terminal:instant-reply-despite-inputs-error');
  });

  it('catches up records + inputs on foreground resume (>=4s), online event, and reconnect without duplicates, and runs active-turn watchdog only when SSE stalls', async () => {
    const serverRecords: Array<{ sequence: number; kind: string; data: Record<string, any> }> = [
      { sequence: 1, kind: 'input.submitted', data: { inputId: 'in-1', text: 'question' } }
    ];
    let serverInputs = [
      { inputId: 'in-1', kind: 'message', status: 'running', queueOrder: 1 }
    ];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, method: init?.method ?? 'GET', body: undefined });
        if (url.startsWith('/api/chats/c1/records?')) {
          const afterMatch = /[?&]after=(\d+)/.exec(url);
          const after = afterMatch ? Number(afterMatch[1]) : 0;
          const delta = serverRecords.filter((r) => r.sequence > after);
          const nextSequence = delta.length ? delta.at(-1)!.sequence : after;
          return jsonResponse({ ok: true, data: { records: delta, nextSequence, hasMore: false } });
        }
        if (url.startsWith('/api/chats/c1/inputs?')) {
          return jsonResponse({ ok: true, data: serverInputs });
        }
        return jsonResponse({ ok: true, data: [] });
      })
    );

    const app = makeChatApp();
    renderNode(
      <ctx.Provider value={app}>
        <Chat />
      </ctx.Provider>
    );
    await flushAsync();

    expect(MockEventSource.instances).toHaveLength(1);
    const sse1 = MockEventSource.instances[0]!;
    expect(sse1.url).toBe('/api/chats/c1/events?after=1');
    sse1.emitOpen(); // Initial open -> 0 extra catchUp calls

    // While healthy SSE delivers reply.delta every 1_000ms for 4_000ms, watchdog triggers 0 extra polls
    calls = [];
    for (let seq = 2; seq <= 5; seq += 1) {
      await act(async () => {
        vi.advanceTimersByTime(1_000);
      });
      const rec = { sequence: seq, kind: 'reply.delta', data: { text: `part-${seq}` } };
      serverRecords.push(rec);
      sse1.emitMessage(rec);
      await flushAsync(4, 20);
    }
    expect(calls.some((c) => c.url.includes('/records?'))).toBe(false);

    // Go hidden for 5_000ms while SSE silently drops; server finishes turn with seq 6 & seq 7
    setVisibility('hidden');
    serverRecords.push(
      { sequence: 6, kind: 'reply.delta', data: { text: 'missed-bg' } },
      { sequence: 7, kind: 'terminal', data: { text: 'done' } }
    );
    serverInputs = [{ inputId: 'in-1', kind: 'message', status: 'succeeded', queueOrder: 1 }];

    // While hidden for 5_000ms -> 0 background polls
    calls = [];
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(calls).toHaveLength(0);

    // Return to foreground -> immediate catchUp(true) + old SSE closed + new SSE opened + zero duplicates
    setVisibility('visible');
    await flushAsync();

    expect(calls.some((c) => c.url === '/api/chats/c1/records?after=5&limit=200')).toBe(true);
    expect(sse1.closed).toBe(true);
    expect(MockEventSource.instances).toHaveLength(2);
    const sse2 = MockEventSource.instances[1]!;
    sse2.emitOpen(); // Initial open on rebuilt SSE

    // Duplicate arrival of seq 6 & 7 from SSE after catchUp already loaded them -> strictly ignored
    sse2.emitMessage({ sequence: 6, kind: 'reply.delta', data: { text: 'missed-bg' } });
    sse2.emitMessage({ sequence: 7, kind: 'terminal', data: { text: 'done' } });
    await flushAsync();

    const streamEl = container.querySelector('[data-testid="mock-stream"]')!;
    expect(streamEl.getAttribute('data-record-count')).toBe('7');
    expect(streamEl.textContent).toContain('6:reply.delta:missed-bg');
    expect(streamEl.textContent).toContain('7:terminal:done');

    // Simulate a new active turn starting while SSE drops and reconnects (second onopen)
    serverRecords.push({ sequence: 8, kind: 'input.submitted', data: { inputId: 'in-2', text: 'q2' } });
    serverInputs = [{ inputId: 'in-2', kind: 'message', status: 'running', queueOrder: 2 }];
    sse2.emitOpen(); // Reconnect open -> triggers catchUp(true)
    await flushAsync();
    expect(streamEl.getAttribute('data-record-count')).toBe('8');

    // Now server produces reply via DB without SSE delivering it -> active-turn watchdog catches up within 2.5s
    serverRecords.push({ sequence: 9, kind: 'terminal', data: { text: 'watchdog-recovered' } });
    serverInputs = [{ inputId: 'in-2', kind: 'message', status: 'succeeded', queueOrder: 2 }];

    calls = [];
    await act(async () => {
      vi.advanceTimersByTime(2_600);
    });
    await flushAsync();

    expect(calls.some((c) => c.url === '/api/chats/c1/records?after=8&limit=200')).toBe(true);
    expect(streamEl.getAttribute('data-record-count')).toBe('9');
    expect(streamEl.textContent).toContain('9:terminal:watchdog-recovered');

    // Once input is succeeded, watchdog stops completely
    calls = [];
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(calls).toHaveLength(0);

    // Network online event triggers catchUp(true) and rebuilds SSE
    serverRecords.push({ sequence: 10, kind: 'reply.delta', data: { text: 'online-sync' } });
    calls = [];
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    await flushAsync();

    expect(sse2.closed).toBe(true);
    expect(MockEventSource.instances).toHaveLength(3);
    expect(calls.some((c) => c.url === '/api/chats/c1/records?after=9&limit=200')).toBe(true);
    expect(streamEl.getAttribute('data-record-count')).toBe('10');
  });

  it('calls lightweight app.refreshChats (not 8-endpoint app.refresh) when chat SSE receives terminal', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, method: init?.method ?? 'GET', body: undefined });
        if (url.startsWith('/api/chats/c1/records?')) {
          return jsonResponse({ ok: true, data: { records: [], nextSequence: 0, hasMore: false } });
        }
        return jsonResponse({ ok: true, data: [] });
      })
    );

    const refresh = vi.fn(async () => undefined);
    const refreshChats = vi.fn(async () => undefined);
    const app = makeChatApp({ refresh, refreshChats });

    renderNode(
      <ctx.Provider value={app}>
        <Chat />
      </ctx.Provider>
    );
    await flushAsync();

    const sse = MockEventSource.instances[0]!;
    sse.emitMessage({ sequence: 1, kind: 'terminal', data: { text: 'finished' } });
    await flushAsync();

    expect(refreshChats).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('F5-QA-R2-01: renders new background turn immediately in real <Stream /> when GET /records succeeds and GET /inputs returns 502, then converges via bounded retry with zero duplicates', async () => {
    useRealStream = true;
    const t0 = '2026-12-16T07:00:00.000Z';
    const t1 = '2026-12-16T07:01:00.000Z';
    const serverRecords: Array<{ sequence: number; kind: string; executionId?: string; createdAt: string; data: Record<string, any> }> = [
      {
        sequence: 1,
        kind: 'input.submitted',
        createdAt: t0,
        data: { inputId: 'seed-1', kind: 'message', text: '旧问题', queueOrder: 1 }
      },
      {
        sequence: 2,
        kind: 'input.accepted',
        executionId: 'exec-1',
        createdAt: t0,
        data: { inputId: 'seed-1', operationId: 'op-1', executionId: 'exec-1' }
      },
      {
        sequence: 3,
        kind: 'terminal',
        executionId: 'exec-1',
        createdAt: t0,
        data: { outcome: 'succeeded', text: '旧回答' }
      }
    ];
    const seedInput = {
      inputId: 'seed-1',
      kind: 'message',
      text: '旧问题',
      queueOrder: 1,
      executionId: 'exec-1',
      status: 'succeeded',
      createdAt: t0,
      updatedAt: t0
    };
    const turn2Input = {
      inputId: 'turn-2',
      kind: 'message',
      text: '新问题：弱网实测',
      queueOrder: 2,
      executionId: 'exec-2',
      status: 'succeeded',
      createdAt: t1,
      updatedAt: t1
    };
    let serverInputs: any[] = [seedInput];
    let inputs502Remaining = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, method: init?.method ?? 'GET', body: undefined });
        if (url.startsWith('/api/chats/c1/records?')) {
          const afterMatch = /[?&]after=(\d+)/.exec(url);
          const after = afterMatch ? Number(afterMatch[1]) : 0;
          const delta = serverRecords.filter((r) => r.sequence > after);
          const nextSequence = delta.length ? delta.at(-1)!.sequence : after;
          return jsonResponse({ ok: true, data: { records: delta, nextSequence, hasMore: false } });
        }
        if (url.startsWith('/api/chats/c1/inputs?')) {
          if (inputs502Remaining > 0) {
            inputs502Remaining -= 1;
            return jsonResponse({ error: 'bad_gateway', message: 'inputs 502' }, 502);
          }
          return jsonResponse({ ok: true, data: serverInputs });
        }
        return jsonResponse({ ok: true, data: [] });
      })
    );

    renderNode(
      <ctx.Provider value={makeChatApp()}>
        <Chat />
      </ctx.Provider>
    );
    await flushAsync();

    // Real <Stream /> initially shows only seed-1
    expect(container.querySelectorAll('.reader article')).toHaveLength(1);
    expect(container.querySelector('.reader')?.textContent).toContain('旧问题');
    expect(container.querySelector('.reader')?.textContent).toContain('旧回答');

    // Go hidden for 5_000ms while background turn-2 completes on server
    setVisibility('hidden');
    serverRecords.push(
      {
        sequence: 4,
        kind: 'input.submitted',
        createdAt: t1,
        data: { inputId: 'turn-2', kind: 'message', text: '新问题：弱网实测', queueOrder: 2 }
      },
      {
        sequence: 5,
        kind: 'input.accepted',
        executionId: 'exec-2',
        createdAt: t1,
        data: { inputId: 'turn-2', operationId: 'op-2', executionId: 'exec-2' }
      },
      {
        sequence: 6,
        kind: 'reply.delta',
        executionId: 'exec-2',
        createdAt: t1,
        data: { delta: '最终已收敛回复' }
      },
      {
        sequence: 7,
        kind: 'terminal',
        executionId: 'exec-2',
        createdAt: t1,
        data: { outcome: 'succeeded', text: '最终已收敛回复' }
      },
      {
        sequence: 8,
        kind: 'input.finished',
        executionId: 'exec-2',
        createdAt: t1,
        data: { inputId: 'turn-2', state: 'succeeded' }
      }
    );
    serverInputs = [seedInput, turn2Input];
    inputs502Remaining = 1; // 1st GET /inputs after resume returns 502!

    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });

    // Return to foreground: /records returns 200 (seq 4..8), while 1st /inputs fails with 502
    calls = [];
    setVisibility('visible');
    await flushAsync();

    const inputsRequestsBeforeRetry = calls.filter((c) => c.url.startsWith('/api/chats/c1/inputs?'));
    expect(inputsRequestsBeforeRetry).toHaveLength(1);

    // IMMEDIATELY upon 1st 502 (without waiting for retry), real <Stream /> already renders turn-2 question + reply!
    const articlesImmediate = container.querySelectorAll('.reader article');
    expect(articlesImmediate).toHaveLength(2);
    expect(articlesImmediate[1]?.textContent).toContain('新问题：弱网实测');
    expect(articlesImmediate[1]?.textContent).toContain('最终已收敛回复');

    // Advance 1_200ms -> bounded retry triggers 2nd GET /inputs (200 OK) and keeps exactly 2 articles (zero duplicates)
    await act(async () => {
      vi.advanceTimersByTime(1_250);
    });
    await flushAsync();

    const inputsRequestsAfterRetry = calls.filter((c) => c.url.startsWith('/api/chats/c1/inputs?'));
    expect(inputsRequestsAfterRetry).toHaveLength(2);
    const articlesAfterRetry = container.querySelectorAll('.reader article');
    expect(articlesAfterRetry).toHaveLength(2);
    expect(articlesAfterRetry[1]?.textContent).toContain('新问题：弱网实测');
    expect(articlesAfterRetry[1]?.textContent).toContain('最终已收敛回复');
  });

  it('bounds GET /inputs backoff retries to 1200ms -> 2400ms -> 4800ms (max 3) and clears timers on unmount', async () => {
    let totalInputsCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, method: init?.method ?? 'GET', body: undefined });
        if (url.startsWith('/api/chats/c1/records?')) {
          return jsonResponse({ ok: true, data: { records: [], nextSequence: 0, hasMore: false } });
        }
        if (url.startsWith('/api/chats/c1/inputs?')) {
          totalInputsCalls += 1;
          if (totalInputsCalls === 1) return jsonResponse({ ok: true, data: [] });
          return jsonResponse({ error: 'bad_gateway', message: 'still failing' }, 502);
        }
        return jsonResponse({ ok: true, data: [] });
      })
    );

    renderNode(
      <ctx.Provider value={makeChatApp()}>
        <Chat />
      </ctx.Provider>
    );
    await flushAsync();

    const sse = MockEventSource.instances[0]!;
    sse.emitOpen();

    // Trigger catchUp via reconnect open -> initial retryable 502 failure
    calls = [];
    sse.emitOpen();
    await flushAsync();
    const inputCount = () => calls.filter((c) => c.url.startsWith('/api/chats/c1/inputs?')).length;
    expect(inputCount()).toBe(1);

    // Retry 1 at 1200ms (flushAsync already advanced 25ms)
    await act(async () => {
      vi.advanceTimersByTime(1_174);
    });
    expect(inputCount()).toBe(1);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    await flushAsync(4, 10);
    expect(inputCount()).toBe(2);

    // Retry 2 at +2400ms (flushAsync already advanced 10ms)
    await act(async () => {
      vi.advanceTimersByTime(2_389);
    });
    expect(inputCount()).toBe(2);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    await flushAsync(4, 10);
    expect(inputCount()).toBe(3);

    // Retry 3 at +4800ms (flushAsync already advanced 10ms)
    await act(async () => {
      vi.advanceTimersByTime(4_789);
    });
    expect(inputCount()).toBe(3);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    await flushAsync(4, 10);
    expect(inputCount()).toBe(4);

    // No 4th retry even after another 20_000ms
    await act(async () => {
      vi.advanceTimersByTime(20_000);
    });
    await flushAsync(4, 10);
    expect(inputCount()).toBe(4);

    // Reconnect triggers fresh failure -> unmount cancels pending 1200ms timer cleanly
    sse.emitOpen();
    await flushAsync(4, 10);
    expect(inputCount()).toBe(5);
    act(() => {
      flushSync(() => root.render(null));
    });
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(inputCount()).toBe(5);
  });

  it('reconcileInputsWithRecords upgrades queued/running inputs, deduplicates synthetic execution fallback, and preserves reference identity when unchanged', () => {
    const t0 = '2026-12-16T07:00:00.000Z';
    const baseInput = {
      inputId: 'in-1',
      kind: 'message',
      text: 'hello',
      queueOrder: 1,
      status: 'queued',
      createdAt: t0,
      updatedAt: t0
    };
    const recordsWithAccepted = [
      { sequence: 1, kind: 'input.accepted', executionId: 'exec-1', createdAt: t0, data: { inputId: 'in-1', executionId: 'exec-1' } }
    ];
    const upgraded = reconcileInputsWithRecords([baseInput], recordsWithAccepted);
    expect(upgraded).toHaveLength(1);
    expect(upgraded[0]).toMatchObject({ inputId: 'in-1', executionId: 'exec-1', status: 'running' });

    // Unchanged on repeated call with identical terminal state
    const settled = [{ ...upgraded[0], status: 'succeeded' }];
    expect(reconcileInputsWithRecords(settled, recordsWithAccepted)).toBe(settled);

    // Orphaned executionId synthesizes synthetic-exec item, then disappears once authoritative input arrives
    const orphanRecords = [
      { sequence: 2, kind: 'reply.delta', executionId: 'exec-orphan', createdAt: t0, data: { delta: 'hi' } }
    ];
    const withOrphan = reconcileInputsWithRecords(settled, orphanRecords);
    expect(withOrphan.some((x) => x.inputId === 'synthetic-exec:exec-orphan' && x.executionId === 'exec-orphan')).toBe(true);

    const reconciledWithReal = reconcileInputsWithRecords(
      [...withOrphan, { inputId: 'real-2', kind: 'message', text: 'q', queueOrder: 2, executionId: 'exec-orphan', status: 'running', createdAt: t0, updatedAt: t0 }],
      orphanRecords
    );
    expect(reconciledWithReal.some((x) => x.inputId === 'synthetic-exec:exec-orphan')).toBe(false);
    expect(reconciledWithReal.filter((x) => x.executionId === 'exec-orphan')).toHaveLength(1);
  });
});
