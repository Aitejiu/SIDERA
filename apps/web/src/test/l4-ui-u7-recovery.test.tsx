// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

vi.mock('../panels/chats/Stream', () => ({
  Stream: () => null,
  Rich: ({ text }: any) => <pre>{text}</pre>
}));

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

vi.mock('../panels/chats/Chat', () => ({
  Chat: () => <div className="chatStub">chat</div>
}));

import { App } from '../main';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers }
  });
}

function renderNode(node: ReactNode) {
  act(() => {
    flushSync(() => root.render(node));
  });
}

async function settle(rounds = 10) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

function click(el: Element | null | undefined) {
  expect(el, 'click target').toBeTruthy();
  act(() => {
    flushSync(() => (el as HTMLElement).click());
  });
}

function findButton(text: string): HTMLButtonElement | undefined {
  return [...document.body.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
    (btn.textContent || '').trim() === text
  );
}

const selfMachine = {
  machineId: 'mch_self',
  label: '主机甲',
  hostname: 'host-a.local',
  platform: 'darwin',
  isSelf: true,
  online: true,
  hasSnapshot: false,
  lastSeenAt: '2026-12-22T00:00:00.000Z',
  queuedOutboxCount: 0,
  endpoints: [] as Array<{ kind: string; url: string }>
};

const remoteMachine = {
  machineId: 'mch_remote',
  label: '书房电脑',
  hostname: 'study.local',
  platform: 'darwin',
  isSelf: false,
  online: true,
  hasSnapshot: false,
  lastSeenAt: '2026-12-22T00:00:00.000Z',
  queuedOutboxCount: 0,
  endpoints: [{ kind: 'overlay_ip', url: 'http://100.64.0.2:4519' }] as Array<{
    kind: string;
    url: string;
  }>
};

const federationStatus = {
  self: selfMachine,
  uplink: {
    configured: false,
    enabled: false,
    connected: false,
    hubUrl: null,
    hubMachineId: null,
    hubMachineLabel: null,
    lastConnectedAt: null,
    lastError: null
  },
  machines: [selfMachine, remoteMachine],
  traffic: {
    monthKey: '2026-12',
    relayApiBytes: 0,
    relayTransferBytes: 0,
    relayTotalBytes: 0,
    p2pTransferBytes: 0,
    softSingleLimitBytes: 20 * 1024 * 1024,
    hardMonthlyLimitBytes: 20 * 1024 * 1024 * 1024
  }
};

function panoramaMachine(machine: typeof selfMachine) {
  return {
    ...machine,
    alias: null,
    reachability: machine.isSelf ? 'local' : 'online',
    snapshotUpdatedAt: null,
    counts: {
      needsMeCount: 0,
      runningChatCount: 0,
      projectCount: 0,
      chatCount: 0,
      runtimeUpdateCount: null,
      runtimeIssueCount: 0,
      connectionIssueCount: null
    },
    projects: [],
    chats: [],
    runtimesSummary: { totalCount: 0, availableCount: 0, issueCount: 0, updatableCount: null },
    connectionsSummary: {
      mcpCount: 0,
      mcpIssueCount: 0,
      credentialCount: null,
      memoryCount: null,
      hasFullVisibility: true
    }
  };
}

const federationPanorama = {
  generatedAt: '2026-12-22T00:00:00.000Z',
  selfMachineId: 'mch_self',
  isFederated: true,
  machines: [panoramaMachine(selfMachine), panoramaMachine(remoteMachine)],
  roleAssets: [],
  skillAssets: []
};

let failDb = true;
let failRemote = true;

function installFetchMock() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/remote/status') {
        return jsonResponse({
          ok: true,
          data: {
            authenticated: true,
            authMode: 'local_loopback',
            remoteEnabled: false,
            machineId: 'mch_self',
            machineLabel: '主机甲'
          }
        });
      }
      if (url === '/api/federation/status') {
        return jsonResponse({ ok: true, data: federationStatus });
      }
      if (url === '/api/federation/panorama') {
        return jsonResponse({ ok: true, data: federationPanorama });
      }
      if (url.startsWith('/api/m/mch_remote/')) {
        if (failRemote) {
          return jsonResponse(
            { error: 'peer_unreachable', message: '远程机器暂时不可达' },
            502
          );
        }
      }
      if (url.startsWith('/api/m/')) {
        return jsonResponse({ ok: true, data: [] });
      }
      const path = url.split('?')[0] ?? url;
      if (failDb && path !== '/api/federation/status' && path !== '/api/federation/panorama') {
        return jsonResponse(
          { error: 'db_unavailable', message: '本地工作台暂时不可用' },
          502
        );
      }
      if (path === '/api/runtimes') {
        return jsonResponse({ ok: true, data: [], preferences: {} });
      }
      if (path === '/api/local-apps') {
        return jsonResponse({ ok: true, data: { apps: [] } });
      }
      if (path === '/api/task-space/summaries') {
        return jsonResponse({ ok: true, data: [] });
      }
      if (path === '/api/ui-events' || method === 'GET') {
        return jsonResponse({ ok: true, data: [] });
      }
      return jsonResponse({ ok: true, data: [] });
    })
  );
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  failDb = true;
  failRemote = true;
  localStorage.clear();
  sessionStorage.clear();
  Element.prototype.scrollIntoView = () => undefined;
  class MockEventSource extends EventTarget {
    readonly url: string;
    constructor(url: string) {
      super();
      this.url = url;
    }
    close() {}
  }
  vi.stubGlobal('EventSource', MockEventSource);
  installFetchMock();
});

afterEach(() => {
  act(() => {
    flushSync(() => root.render(null));
  });
  container.remove();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('L4-UI-U7 FUNC-03 workbench error recovery', () => {
  it('renders 重试连接 and 机器管理 when local refresh fails, opens the machine modal, and recovers on retry', async () => {
    renderNode(<App />);
    await waitFor(() => Boolean(findButton('重试连接')));
    await waitFor(() => Boolean(findButton('机器管理')));
    expect(document.body.textContent).toContain('本地工作台暂时不可用');
    expect(findButton('切回本机')).toBeUndefined();

    click(findButton('机器管理'));
    await settle();
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.getAttribute('aria-label')).toBe('机器管理');
    expect(document.body.querySelectorAll('.peerMachineCard')).toHaveLength(2);
    click(document.body.querySelector('button[aria-label="关闭弹窗"]'));
    await settle();

    failDb = false;
    click(findButton('重试连接'));
    await waitFor(() => Boolean(document.querySelector('.switcher')));
    expect(findButton('重试连接')).toBeUndefined();
    expect(document.body.textContent).not.toContain('本地工作台暂时不可用');
  });

  it('shows 切回本机 when a remote machine scope fails to load and returns to local after clicking it', async () => {
    failDb = false;
    renderNode(<App />);
    await waitFor(() => Boolean(document.querySelector('.switcher')));
    await waitFor(() => Boolean(document.querySelector('button.fedRailBtn')));

    click(document.querySelector('button.fedRailBtn'));
    await waitFor(() => Boolean(document.querySelector('.peerMachineCard')));
    const remoteCard = document.querySelector<HTMLElement>('[data-machine-id="mch_remote"]')!;
    const switchBtn = [...remoteCard.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => (btn.textContent || '').trim() === '切换至此机器'
    );
    click(switchBtn);
    await waitFor(() => Boolean(findButton('重试连接')));
    expect(document.body.textContent).toContain('远程机器暂时不可达');
    expect(findButton('切回本机')).toBeDefined();
    expect(findButton('机器管理')).toBeDefined();

    click(findButton('切回本机'));
    await waitFor(() => Boolean(document.querySelector('.switcher')));
    expect(findButton('切回本机')).toBeUndefined();
    expect(findButton('重试连接')).toBeUndefined();
  });
});
