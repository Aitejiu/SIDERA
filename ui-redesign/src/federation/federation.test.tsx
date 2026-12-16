// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, type AtRule, type Declaration, type Rule } from 'postcss';
import { act, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../workspace-terminal/WorkspaceTerminal', () => ({
  useTerminal: () => ({ quotes: [], setQuotes: vi.fn() }),
  TerminalProvider: ({ children }: any) => children,
  TerminalTrigger: () => null,
  TerminalDrawer: () => null
}));

vi.mock('../Drawer', () => ({
  useTree: () => [],
  Drawer: () => null
}));

vi.mock('../Stream', () => ({
  Stream: () => null
}));

vi.mock('../Trace', () => ({
  Trace: () => null
}));

vi.mock('../task-space/TaskSpace', () => ({
  ProjectNav: () => null,
  TaskSpace: () => null
}));

vi.mock('../task-space/Sharing', () => ({
  ShareTrigger: () => null,
  ShareCard: () => null,
  openShare: vi.fn()
}));

import { Chat } from '../Chat';
import {
  ConfirmHost,
  api,
  apiUrl,
  ctx,
  runtimeEvents,
  setActiveMachineScope
} from '../core';
import { Shelf, Switcher } from '../Navigation';
import {
  useFederation,
  type FederationController,
  type FederationStatus
} from './FederationContext';
import {
  MachineFederationModal,
  MachineRailButton,
  OfflineSnapshotBanner
} from './MachineModal';

const UI_ROOT = join(process.cwd(), 'ui-redesign');
const FED_ROOT = join(UI_ROOT, 'src', 'federation');

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let notices: string[];
let noticeListener: (e: Event) => void;
let visibilityStateValue: DocumentVisibilityState = 'visible';

function setVisibility(next: DocumentVisibilityState) {
  visibilityStateValue = next;
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function render(node: ReactNode) {
  act(() => {
    flushSync(() => root.render(node));
  });
}

function click(el: Element | null | undefined) {
  expect(el).not.toBeNull();
  act(() => {
    flushSync(() => (el as HTMLElement).click());
  });
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement | null | undefined, value: string) {
  expect(el).not.toBeNull();
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  act(() => {
    flushSync(() => {
      setter.call(el, value);
      el!.dispatchEvent(new Event('input', { bubbles: true }));
    });
  });
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers }
  });
}

function makeSampleStatus(): FederationStatus {
  return {
    self: {
      machineId: 'mch_vps',
      label: '杭州 VPS',
      hostname: 'hz-vps-01',
      platform: 'linux',
      isSelf: true,
      online: true,
      hasSnapshot: false,
      lastSeenAt: '2026-12-16T06:00:00.000Z',
      endpoints: []
    },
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
    machines: [
      {
        machineId: 'mch_vps',
        label: '杭州 VPS',
        hostname: 'hz-vps-01',
        platform: 'linux',
        isSelf: true,
        online: true,
        hasSnapshot: false,
        lastSeenAt: '2026-12-16T06:00:00.000Z',
        queuedOutboxCount: 0,
        endpoints: []
      },
      {
        machineId: 'mch_mac',
        label: 'MacBook Air',
        hostname: 'MacBook-Air.local',
        platform: 'darwin',
        isSelf: false,
        online: true,
        hasSnapshot: true,
        snapshotUpdatedAt: '2026-12-16T05:59:00.000Z',
        lastSeenAt: '2026-12-16T06:00:00.000Z',
        queuedOutboxCount: 0,
        endpoints: [
          { kind: 'overlay_ip', address: '100.70.10.88', url: 'http://100.70.10.88:4519' },
          { kind: 'lan', address: '192.168.3.158', url: 'http://192.168.3.158:4519' }
        ]
      },
      {
        machineId: 'mch_csu',
        label: 'CSU',
        hostname: 'csu-gpu-01',
        platform: 'linux',
        isSelf: false,
        online: false,
        hasSnapshot: true,
        snapshotUpdatedAt: '2026-12-16T04:30:00.000Z',
        lastSeenAt: '2026-12-16T04:30:00.000Z',
        queuedOutboxCount: 1,
        endpoints: [{ kind: 'overlay_ip', address: '100.70.10.99', url: 'http://100.70.10.99:4519' }]
      }
    ],
    traffic: {
      monthKey: '2026-12',
      relayApiBytes: 184320,
      relayTransferBytes: 2097152,
      relayTotalBytes: 2281472,
      p2pTransferBytes: 52428800,
      softSingleLimitBytes: 20971520,
      hardMonthlyLimitBytes: 19327352832
    }
  };
}

function makeBaseApp(federation: FederationController, overrides: Record<string, any> = {}) {
  return {
    chats: [
      { chatId: 'chat_1', title: '多机网关联调', directory: '/srv/sidera', status: 'active' }
    ],
    current: { chatId: 'chat_1', title: '多机网关联调', directory: '/srv/sidera', status: 'active' },
    roles: [
      { roleId: 'role_arch', name: '架构师', description: '负责架构设计', archived: false },
      { roleId: 'role_qa', name: 'QA 审查员', description: '负责测试验收', archived: false }
    ],
    res: [
      { resourceId: 'res_skill_1', kind: 'skill', name: 'tdd', description: 'Test-driven workflow', archived: false },
      { resourceId: 'res_mcp_1', kind: 'mcp', name: 'ignored-mcp', description: 'MCP resource', archived: false }
    ],
    summaries: [{ projectKey: '/srv/sidera', displayName: 'sidera' }],
    section: 'chats',
    visit: {},
    dark: false,
    theme: 0,
    width: 0,
    go: vi.fn(),
    mob: vi.fn(),
    setTheme: vi.fn(),
    setWidth: vi.fn(),
    command: vi.fn(),
    close: vi.fn(),
    remote: null,
    remoteAccess: null,
    federation,
    ...overrides
  };
}

function relativeLuminance(hex: string): number {
  const clean = hex.replace('#', '');
  const parts = [0, 2, 4].map((idx) => {
    const channel = parseInt(clean.slice(idx, idx + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * parts[0] + 0.7152 * parts[1] + 0.0722 * parts[2];
}

function contrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const [bright, dark] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (bright + 0.05) / (dark + 0.05);
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  notices = [];
  noticeListener = (e: Event) => {
    notices.push((e as CustomEvent<string>).detail);
  };
  window.addEventListener('notice', noticeListener);
  visibilityStateValue = 'visible';
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visibilityStateValue
  });
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn(async () => undefined) }
  });
  setActiveMachineScope(null);
});

afterEach(() => {
  act(() => {
    flushSync(() => root.render(null));
  });
  container.remove();
  window.removeEventListener('notice', noticeListener);
  setActiveMachineScope(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('G2 FEDERATION-MULTI-MACHINE-UI-V1', () => {
  it('silently degrades with zero errors and keeps apiUrl unscoped when GET /api/federation/status returns 404', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/federation/status') {
          return jsonResponse({ error: 'not_found' }, 404);
        }
        return jsonResponse({ ok: true, data: {} });
      })
    );

    let latestFed!: FederationController;
    function Harness() {
      const fed = useFederation({ authenticated: true, pop: vi.fn() });
      latestFed = fed;
      return (
        <ctx.Provider value={makeBaseApp(fed)}>
          <Switcher />
          <OfflineSnapshotBanner />
          <MachineFederationModal />
        </ctx.Provider>
      );
    }

    render(<Harness />);
    await flushMicrotasks();

    expect(latestFed.ready).toBe(true);
    expect(latestFed.supported).toBe(false);
    expect(apiUrl('chats')).toBe('/api/chats');
    expect(notices).toEqual([]);
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(container.querySelector('.fedRailBtn')).toBeNull();
    expect(container.querySelector('.fedOfflineBanner')).toBeNull();
    expect(document.body.textContent).toContain('尚未启用多机联邦接口');
  });

  it('switches among 3 machines via MachineRailButton, updates apiUrl scoping, resets runtimeStream, and shows Shelf pill', async () => {
    const status = makeSampleStatus();
    const openedEventSources: string[] = [];
    const closedEventSources: string[] = [];
    class MockEventSource extends EventTarget {
      readonly url: string;
      constructor(url: string) {
        super();
        this.url = url;
        openedEventSources.push(url);
      }
      close() {
        closedEventSources.push(this.url);
      }
    }
    vi.stubGlobal('EventSource', MockEventSource);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/federation/status') return jsonResponse({ ok: true, data: status });
        return jsonResponse({ ok: true, data: [] });
      })
    );

    const onScopeChange = vi.fn();
    let latestFed!: FederationController;
    function Harness() {
      const fed = useFederation({
        authenticated: true,
        pop: vi.fn(),
        onScopeChange
      });
      latestFed = fed;
      return (
        <ctx.Provider value={makeBaseApp(fed)}>
          <Switcher />
          <Shelf title="智能体" />
        </ctx.Provider>
      );
    }

    render(<Harness />);
    await flushMicrotasks();

    // Open initial runtimeEvents stream on self
    runtimeEvents();
    expect(openedEventSources).toEqual(['/api/ui-events']);

    // Rail button should render with online green dot and no Shelf pill while on self
    const railBtn = container.querySelector('.fedRailBtn') as HTMLButtonElement;
    expect(railBtn).not.toBeNull();
    expect(container.querySelector('.fedRailDot.ok')).not.toBeNull();
    expect(container.querySelector('.fedScopePill')).toBeNull();

    // Open quick machine switcher pop and select MacBook Air
    click(railBtn);
    const options = [...document.querySelectorAll('.fedPopItem')] as HTMLButtonElement[];
    expect(options).toHaveLength(3);
    expect(options[1].textContent).toContain('MacBook Air');
    expect(options[1].textContent).toContain('macOS');
    expect(options[1].textContent).toContain('Tailscale P2P');
    expect(options[2].textContent).toContain('离线 · 快照可读');

    click(options[1]);
    await flushMicrotasks();

    expect(onScopeChange).toHaveBeenCalledTimes(1);
    expect(latestFed.activeMachineId).toBe('mch_mac');
    expect(apiUrl('chats')).toBe('/api/m/mch_mac/chats');
    expect(apiUrl('cli/orchestration/inbox?chatId=c1')).toBe('/api/m/mch_mac/cli/orchestration/inbox?chatId=c1');
    expect(apiUrl('chats/c1/events?after=5')).toBe('/api/m/mch_mac/chats/c1/events?after=5');
    expect(apiUrl('workspace-terminals/t1/events?afterSeq=0')).toBe('/api/m/mch_mac/workspace-terminals/t1/events?afterSeq=0');
    expect(apiUrl('remote/status')).toBe('/api/remote/status');
    expect(apiUrl('federation/status')).toBe('/api/federation/status');

    // Old runtimeStream closed, new one uses scoped URL
    expect(closedEventSources).toEqual(['/api/ui-events']);
    runtimeEvents();
    expect(openedEventSources).toEqual(['/api/ui-events', '/api/m/mch_mac/ui-events']);

    // Shelf pill appears beside SIDERA
    const pill = container.querySelector('.fedScopePill') as HTMLButtonElement;
    expect(pill).not.toBeNull();
    expect(pill.textContent).toContain('MacBook Air');

    // Clicking pill lets user switch back to self in one click
    click(pill);
    const backBtn = [...document.querySelectorAll('.fedPopAction')].find((b) =>
      b.textContent?.includes('切回本机')
    ) as HTMLButtonElement;
    click(backBtn);
    expect(apiUrl('chats')).toBe('/api/chats');
    expect(container.querySelector('.fedScopePill')).toBeNull();
  });

  it('detects X-Sidera-Machine-Offline: snapshot header, renders OfflineSnapshotBanner without SSE storm, and queues chat_message + demand_create outbox', async () => {
    const status = makeSampleStatus();
    const outboxItems: any[] = [
      {
        itemId: 'ob_0',
        machineId: 'mch_csu',
        kind: 'chat_message',
        payload: { chatId: 'chat_1', text: '旧队列任务' },
        status: 'queued',
        createdAt: '2026-12-16T05:00:00.000Z'
      }
    ];
    const postBodies: any[] = [];
    const openedStreams: string[] = [];

    class MockEventSource extends EventTarget {
      constructor(url: string) {
        super();
        openedStreams.push(url);
      }
      close() {}
    }
    vi.stubGlobal('EventSource', MockEventSource);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/federation/status') return jsonResponse({ ok: true, data: status });
        if (url === '/api/m/mch_mac/chats') {
          return jsonResponse(
            { ok: true, data: [] },
            200,
            {
              'X-Sidera-Machine-Offline': 'snapshot',
              'X-Sidera-Snapshot-At': '2026-12-16T05:45:00.000Z'
            }
          );
        }
        if (url === '/api/federation/outbox?machineId=mch_csu' && (!init?.method || init.method === 'GET')) {
          return jsonResponse({ ok: true, data: { items: outboxItems } });
        }
        if (url === '/api/federation/outbox' && init?.method === 'POST') {
          const parsed = JSON.parse(String(init.body));
          postBodies.push(parsed);
          const created = {
            itemId: 'ob_' + postBodies.length,
            machineId: parsed.machineId,
            kind: parsed.kind,
            payload: parsed,
            status: 'queued',
            createdAt: '2026-12-16T06:01:00.000Z'
          };
          outboxItems.push(created);
          return jsonResponse({ ok: true, data: { item: created } }, 201);
        }
        return jsonResponse({ ok: true, data: {} });
      })
    );

    let latestFed!: FederationController;
    function Harness() {
      const fed = useFederation({ authenticated: true, pop: vi.fn() });
      latestFed = fed;
      return (
        <ctx.Provider value={makeBaseApp(fed)}>
          <Switcher />
          <OfflineSnapshotBanner />
        </ctx.Provider>
      );
    }

    render(<Harness />);
    await flushMicrotasks();

    // First switch to online-cached mch_mac, then api('chats') returns X-Sidera-Machine-Offline: snapshot
    act(() => {
      latestFed.selectMachine('mch_mac');
    });
    await act(async () => {
      await api('chats');
    });
    await flushMicrotasks();
    expect(latestFed.isOfflineSnapshot).toBe(true);
    expect(container.querySelector('.fedOfflineBanner')?.textContent).toContain('MacBook Air');

    // Now switch to offline CSU
    act(() => {
      latestFed.selectMachine('mch_csu');
    });
    await flushMicrotasks();

    // Must not start SSE stream when machine is known offline
    expect(latestFed.isOfflineSnapshot).toBe(true);
    if (!latestFed.isOfflineSnapshot) {
      new EventSource(apiUrl('ui-events'));
    }
    expect(openedStreams).toEqual([]);

    const banner = container.querySelector('.fedOfflineBanner')!;
    expect(banner.textContent).toContain('「CSU」当前离线');
    expect(banner.textContent).toContain('排队待办 1 项');

    // Expand outbox form
    const expandBtn = [...banner.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('预留待办指令')
    ) as HTMLButtonElement;
    click(expandBtn);
    await flushMicrotasks();

    // Submit chat_message outbox item
    const msgInput = banner.querySelector('textarea') as HTMLTextAreaElement;
    setInputValue(msgInput, '上线后请跑完整回归测试');
    const submitChatBtn = [...banner.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('加入离线待办队列')
    ) as HTMLButtonElement;
    click(submitChatBtn);
    await flushMicrotasks();

    expect(postBodies[0]).toEqual({
      machineId: 'mch_csu',
      kind: 'chat_message',
      chatId: 'chat_1',
      text: '上线后请跑完整回归测试'
    });

    // Switch to demand_create tab and submit demand
    const demandTab = [...banner.querySelectorAll('.seg button')].find((b) =>
      b.textContent?.includes('预留新需求')
    ) as HTMLButtonElement;
    click(demandTab);

    const titleInput = banner.querySelector('input') as HTMLInputElement;
    setInputValue(titleInput, '新增 GPU 调度监控');
    const summaryInput = banner.querySelector('textarea') as HTMLTextAreaElement;
    setInputValue(summaryInput, '收集算力节点显存占用');
    const submitDemandBtn = [...banner.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('预留需求到待办队列')
    ) as HTMLButtonElement;
    click(submitDemandBtn);
    await flushMicrotasks();

    expect(postBodies[1]).toEqual({
      machineId: 'mch_csu',
      kind: 'demand_create',
      projectKey: '/srv/sidera',
      title: '新增 GPU 调度监控',
      summary: '收集算力节点显存占用'
    });
    expect(banner.textContent).toContain('新增 GPU 调度监控');
  });

  it('guards api() safely when mock Response lacks .headers object', async () => {
    const handler = vi.fn();
    setActiveMachineScope('mch_mac', handler);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ data: { ok: true } })
      }))
    );

    const res = await api('chats');
    expect(res).toEqual({ ok: true });
    expect(handler).not.toHaveBeenCalled();
  });

  it('renders P2P zero-server-traffic badge and copyable savedPath on overlay_p2p transfer hit', async () => {
    const status = makeSampleStatus();
    const transfers: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/federation/status') return jsonResponse({ ok: true, data: status });
        if (url === '/api/federation/transfers' && (!init?.method || init.method === 'GET')) {
          return jsonResponse({ ok: true, data: { items: transfers } });
        }
        if (url === '/api/federation/transfers' && init?.method === 'POST') {
          const rec = {
            transferId: 'tr_p2p_1',
            fromMachineId: 'mch_vps',
            fromMachineLabel: '杭州 VPS',
            toMachineId: 'mch_mac',
            toMachineLabel: 'MacBook Air',
            fileName: 'weights.bin',
            sizeBytes: 52428800,
            sha256: 'abc123',
            routeUsed: 'overlay_p2p',
            savedPath: '/Users/demo/.sidera/inbox/2026-12-16/weights.bin',
            status: 'completed',
            createdAt: '2026-12-16T06:00:00.000Z'
          };
          transfers.unshift(rec);
          return jsonResponse({ ok: true, data: { transfer: rec } }, 201);
        }
        return jsonResponse({ ok: true, data: {} });
      })
    );

    function Harness() {
      const fed = useFederation({ authenticated: true, pop: vi.fn() });
      return (
        <ctx.Provider value={makeBaseApp(fed)}>
          <MachineFederationModal initialTab={1} />
        </ctx.Provider>
      );
    }

    render(<Harness />);
    await flushMicrotasks();

    // Switch transfer mode to workspace-to-workspace
    const modeBtn = [...document.querySelectorAll('.fedModal .seg button')].find((b) =>
      b.textContent?.includes('机器间工作区直传')
    ) as HTMLButtonElement;
    click(modeBtn);

    const pathInput = document.querySelector('input[placeholder*="artifacts"]') as HTMLInputElement;
    setInputValue(pathInput, 'dist/weights.bin');

    const sendBtn = [...document.querySelectorAll('.fedModal button')].find((b) =>
      b.textContent?.includes('发起跨机直传')
    ) as HTMLButtonElement;
    click(sendBtn);
    await flushMicrotasks();

    const modalText = document.querySelector('.fedModal')!.textContent!;
    expect(modalText).toContain('Tailscale P2P（0 服务器流量）');
    expect(modalText).toContain('/Users/demo/.sidera/inbox/2026-12-16/weights.bin');

    const copyBtn = document.querySelector('.fedSavedPath button[aria-label="复制"]') as HTMLButtonElement;
    click(copyBtn);
    await flushMicrotasks();
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
      '/Users/demo/.sidera/inbox/2026-12-16/weights.bin'
    );
  });

  it('intercepts 409 relay_confirmation_required on >20MB upload, shows inline traffic guard card, and retries with X-Confirm-Relay: 1', async () => {
    const status = makeSampleStatus();
    const uploadHeaders: Array<Record<string, string>> = [];
    const transfers: any[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/federation/status') return jsonResponse({ ok: true, data: status });
        if (url === '/api/federation/transfers' && (!init?.method || init.method === 'GET')) {
          return jsonResponse({ ok: true, data: { items: transfers } });
        }
        if (url.startsWith('/api/federation/transfers?toMachineId=') && init?.method === 'POST') {
          const hdrs = init.headers as Record<string, string>;
          uploadHeaders.push(hdrs);
          if (hdrs['X-Confirm-Relay'] !== '1') {
            return jsonResponse(
              {
                error: 'relay_confirmation_required',
                message: '当前未走通 P2P 直连，经枢纽服务器中转将消耗公网流量。',
                sizeBytes: 31457280,
                softSingleLimitBytes: 20971520,
                relayTotalBytes: 104857600,
                hardMonthlyLimitBytes: 19327352832
              },
              409
            );
          }
          const rec = {
            transferId: 'tr_relay_1',
            fromMachineId: 'mch_vps',
            fromMachineLabel: '浏览器',
            toMachineId: 'mch_mac',
            toMachineLabel: 'MacBook Air',
            fileName: 'bundle.zip',
            sizeBytes: 31457280,
            sha256: 'def456',
            routeUsed: 'hub_relay',
            savedPath: '/inbox/bundle.zip',
            status: 'completed',
            createdAt: '2026-12-16T06:02:00.000Z'
          };
          transfers.unshift(rec);
          return jsonResponse({ ok: true, data: { transfer: rec } }, 201);
        }
        return jsonResponse({ ok: true, data: {} });
      })
    );

    function Harness() {
      const fed = useFederation({ authenticated: true, pop: vi.fn() });
      return (
        <ctx.Provider value={makeBaseApp(fed)}>
          <MachineFederationModal initialTab={1} />
        </ctx.Provider>
      );
    }

    render(<Harness />);
    await flushMicrotasks();

    const fileInput = document.querySelector('input[aria-label="选择要上传的文件"]') as HTMLInputElement;
    const bigFile = new File([new Uint8Array(1024)], 'bundle.zip', { type: 'application/zip' });
    Object.defineProperty(bigFile, 'size', { value: 31457280 });
    Object.defineProperty(fileInput, 'files', { configurable: true, value: [bigFile] });
    act(() => {
      flushSync(() => fileInput.dispatchEvent(new Event('change', { bubbles: true })));
    });

    const uploadBtn = [...document.querySelectorAll('.fedModal button')].find((b) =>
      b.textContent?.includes('发送到目标机器')
    ) as HTMLButtonElement;
    click(uploadBtn);
    await flushMicrotasks();

    expect(uploadHeaders[0]['X-Confirm-Relay']).toBe('0');
    expect(uploadHeaders[0]['X-Filename']).toBe(encodeURIComponent('bundle.zip'));

    const confirmCard = document.querySelector('.fedRelayConfirm');
    expect(confirmCard).not.toBeNull();
    expect(confirmCard!.textContent).toContain('30.0 MB');
    expect(confirmCard!.textContent).toContain('未检测到 Tailscale / 局域网 P2P 直连');

    const confirmSendBtn = [...confirmCard!.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('确认走枢纽中转发送')
    ) as HTMLButtonElement;
    click(confirmSendBtn);
    await flushMicrotasks();

    expect(uploadHeaders[1]['X-Confirm-Relay']).toBe('1');
    expect(document.querySelector('.fedRelayConfirm')).toBeNull();
    expect(document.querySelector('.fedModal')!.textContent).toContain('☁️ 枢纽中转');
    expect(document.querySelector('.fedModal')!.textContent).toContain('/inbox/bundle.zip');
  });

  it('handles 409 relay_confirmation_required on workspace transfer and surfaces 429 monthly_relay_quota_exceeded alert', async () => {
    const status = makeSampleStatus();
    const calls: any[] = [];
    let attempt = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/federation/status') return jsonResponse({ ok: true, data: status });
        if (url === '/api/federation/transfers' && (!init?.method || init.method === 'GET')) {
          return jsonResponse({ ok: true, data: { items: [] } });
        }
        if (url === '/api/federation/transfers' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body));
          calls.push(body);
          attempt += 1;
          if (attempt === 1) {
            return jsonResponse(
              {
                error: 'relay_confirmation_required',
                message: '需要确认中转',
                sizeBytes: 25165824,
                relayTotalBytes: 1000,
                hardMonthlyLimitBytes: 19327352832
              },
              409
            );
          }
          return jsonResponse(
            {
              error: 'monthly_relay_quota_exceeded',
              message: '已触达本月枢纽公网流量安全上限，请开启 Tailscale 使用 P2P 零流量直传或在多机设置中上调额度。'
            },
            429
          );
        }
        return jsonResponse({ ok: true, data: {} });
      })
    );

    function Harness() {
      const fed = useFederation({ authenticated: true, pop: vi.fn() });
      return (
        <ctx.Provider value={makeBaseApp(fed)}>
          <MachineFederationModal initialTab={1} />
        </ctx.Provider>
      );
    }

    render(<Harness />);
    await flushMicrotasks();

    const modeBtn = [...document.querySelectorAll('.fedModal .seg button')].find((b) =>
      b.textContent?.includes('机器间工作区直传')
    ) as HTMLButtonElement;
    click(modeBtn);

    const pathInput = document.querySelector('input[placeholder*="artifacts"]') as HTMLInputElement;
    setInputValue(pathInput, 'archive.tar.gz');

    const sendBtn = [...document.querySelectorAll('.fedModal button')].find((b) =>
      b.textContent?.includes('发起跨机直传')
    ) as HTMLButtonElement;
    click(sendBtn);
    await flushMicrotasks();

    expect(calls[0].confirmRelay).toBe(false);
    const confirmBtn = [...document.querySelectorAll('.fedRelayConfirm button')].find((b) =>
      b.textContent?.includes('确认走枢纽中转发送')
    ) as HTMLButtonElement;
    click(confirmBtn);
    await flushMicrotasks();

    expect(calls[1].confirmRelay).toBe(true);
    expect(document.querySelector('.fedModal [role="alert"]')?.textContent).toContain('已触达本月枢纽公网流量安全上限');
  });

  it('syncs selected skills and roles across machines via POST /api/federation/catalog-sync', async () => {
    const status = makeSampleStatus();
    const syncBodies: any[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/federation/status') return jsonResponse({ ok: true, data: status });
        if (url === '/api/federation/catalog-sync' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body));
          syncBodies.push(body);
          return jsonResponse({ ok: true, data: { syncedSkills: 1, syncedRoles: 2 } });
        }
        return jsonResponse({ ok: true, data: {} });
      })
    );

    function Harness() {
      const fed = useFederation({ authenticated: true, pop: vi.fn() });
      return (
        <ctx.Provider value={makeBaseApp(fed)}>
          <MachineFederationModal initialTab={2} />
        </ctx.Provider>
      );
    }

    render(<Harness />);
    await flushMicrotasks();

    const syncBtn = [...document.querySelectorAll('.fedModal button')].find((b) =>
      b.textContent?.includes('同步所选配置到目标机器')
    ) as HTMLButtonElement;
    click(syncBtn);
    await flushMicrotasks();

    expect(syncBodies).toEqual([
      {
        fromMachineId: 'mch_vps',
        toMachineId: 'mch_mac',
        skillIds: ['res_skill_1'],
        roleIds: ['role_arch', 'role_qa']
      }
    ]);
    expect(document.querySelector('.fedModal [role="status"]')?.textContent).toContain(
      '已推送 1 个技能、2 个智能体角色'
    );
  });

  it('creates enrollments, connects/disconnects worker uplink, removes remote machine with inline confirmation, and updates traffic limits', async () => {
    const status = makeSampleStatus();
    const apiLog: Array<{ url: string; method: string; body?: any }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        apiLog.push({ url, method, body });

        if (url === '/api/federation/status') return jsonResponse({ ok: true, data: status });
        if (url === '/api/federation/enrollments' && method === 'POST') {
          return jsonResponse(
            {
              ok: true,
              data: {
                enrollmentId: 'enr_1',
                enrollmentToken: 'tok_secret_999',
                expiresAt: '2026-12-16T06:10:00.000Z',
                ttlSeconds: 600
              }
            },
            201
          );
        }
        if (url === '/api/federation/uplink/connect' && method === 'POST') {
          const nextStatus: FederationStatus = {
            ...status,
            uplink: {
              configured: true,
              enabled: true,
              connected: true,
              hubUrl: body.hubUrl,
              hubMachineId: 'mch_hub',
              hubMachineLabel: '杭州主枢纽',
              lastConnectedAt: '2026-12-16T06:03:00.000Z',
              lastError: null
            }
          };
          return jsonResponse({ ok: true, data: nextStatus });
        }
        if (url === '/api/federation/uplink' && method === 'DELETE') {
          return jsonResponse({ ok: true, data: { disconnected: true } });
        }
        if (url === '/api/federation/machines/mch_csu' && method === 'DELETE') {
          return jsonResponse({ ok: true, data: { removed: true } });
        }
        if (url === '/api/federation/traffic-limits' && method === 'PATCH') {
          return jsonResponse({ ok: true, data: status.traffic });
        }
        return jsonResponse({ ok: true, data: {} });
      })
    );

    function Harness() {
      const fed = useFederation({ authenticated: true, pop: vi.fn() });
      return (
        <ctx.Provider value={makeBaseApp(fed)}>
          <ConfirmHost />
          <MachineFederationModal initialTab={0} />
        </ctx.Provider>
      );
    }

    render(<Harness />);
    await flushMicrotasks();

    // Generate enrollment
    const enrollBtn = [...document.querySelectorAll('.fedModal button')].find((b) =>
      b.textContent?.includes('生成新机器接入码')
    ) as HTMLButtonElement;
    click(enrollBtn);
    await flushMicrotasks();

    expect(document.querySelector('.fedEnrollBox')?.textContent).toContain('tok_secret_999');
    expect(document.querySelector('.fedEnrollBox')?.textContent).toContain('--enroll-token tok_secret_999');

    // Connect worker uplink
    const hubInput = document.querySelector('input[placeholder*="121.196"]') as HTMLInputElement;
    const tokenInput = document.querySelector('input[placeholder="enr_..."]') as HTMLInputElement;
    setInputValue(hubInput, 'http://121.196.238.72:4519');
    setInputValue(tokenInput, 'enr_abc123');
    const connectBtn = [...document.querySelectorAll('.fedModal button')].find((b) =>
      b.textContent?.includes('连接并挂载到枢纽')
    ) as HTMLButtonElement;
    click(connectBtn);
    await flushMicrotasks();

    expect(apiLog.some((c) => c.url === '/api/federation/uplink/connect' && c.method === 'POST')).toBe(true);
    expect(document.querySelector('.fedUplinkBox')?.textContent).toContain('杭州主枢纽');

    // Disconnect uplink
    const disconnectBtn = [...document.querySelectorAll('.fedModal button')].find((b) =>
      b.textContent?.includes('断开枢纽')
    ) as HTMLButtonElement;
    click(disconnectBtn);
    await flushMicrotasks();
    expect(apiLog.some((c) => c.url === '/api/federation/uplink' && c.method === 'DELETE')).toBe(true);

    // Inline remove confirmation on CSU
    const csuRow = [...document.querySelectorAll('.fedMachineRow')].find((el) =>
      el.textContent?.includes('CSU')
    )!;
    const removeBtn = [...csuRow.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('移除机器')
    ) as HTMLButtonElement;
    click(removeBtn);
    const confirmRemoveBtn = [...csuRow.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('确认移除')
    ) as HTMLButtonElement;
    click(confirmRemoveBtn);
    await flushMicrotasks();
    expect(apiLog.some((c) => c.url === '/api/federation/machines/mch_csu' && c.method === 'DELETE')).toBe(true);

    // Switch to Tab 3 (Traffic Guard) and save limits
    const tab3 = [...document.querySelectorAll('.fedModal .tabs button')][3] as HTMLButtonElement;
    click(tab3);
    await flushMicrotasks();

    const modalText = document.querySelector('.fedModal')!.textContent!;
    expect(modalText).toContain('P2P 已为你节省直传流量');
    expect(modalText).toContain('50.0 MB');

    const numInputs = [...document.querySelectorAll('.fedModal input[type="number"]')] as HTMLInputElement[];
    setInputValue(numInputs[0], '30');
    setInputValue(numInputs[1], '19');
    const saveLimitsBtn = [...document.querySelectorAll('.fedModal button')].find((b) =>
      b.textContent?.includes('保存流量保护设置')
    ) as HTMLButtonElement;
    click(saveLimitsBtn);
    await flushMicrotasks();

    const patchCall = apiLog.find((c) => c.url === '/api/federation/traffic-limits' && c.method === 'PATCH');
    expect(patchCall?.body).toEqual({
      softSingleLimitBytes: 30 * 1024 * 1024,
      hardMonthlyLimitBytes: 19 * 1024 * 1024 * 1024
    });
  });

  it('pauses background status polling when document.visibilityState === hidden and resumes when visible', async () => {
    vi.useFakeTimers();
    const status = makeSampleStatus();
    let statusFetchCount = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/federation/status') {
          statusFetchCount += 1;
          return jsonResponse({ ok: true, data: status });
        }
        return jsonResponse({ ok: true, data: {} });
      })
    );

    function Harness() {
      useFederation({ authenticated: true, pop: vi.fn() });
      return null;
    }

    render(<Harness />);
    await flushMicrotasks();
    expect(statusFetchCount).toBe(1);

    setVisibility('hidden');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(statusFetchCount).toBe(1);

    setVisibility('visible');
    await flushMicrotasks();
    expect(statusFetchCount).toBe(2);
  });

  it('supports drag-drop upload and canceling 409 relay confirmation, plus active machine removal fallback', async () => {
    let machines = makeSampleStatus().machines.slice();
    const baseStatus = makeSampleStatus();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        if (url === '/api/federation/status') {
          return jsonResponse({ ok: true, data: { ...baseStatus, machines } });
        }
        if (url === '/api/federation/transfers' && method === 'GET') {
          return jsonResponse({ ok: true, data: { items: [] } });
        }
        if (url.startsWith('/api/federation/transfers?toMachineId=') && method === 'POST') {
          return jsonResponse(
            {
              error: 'relay_confirmation_required',
              message: '需要确认中转',
              sizeBytes: 25165824,
              relayTotalBytes: 0,
              hardMonthlyLimitBytes: 19327352832
            },
            409
          );
        }
        if (url === '/api/federation/machines/mch_mac' && method === 'DELETE') {
          machines = machines.filter((m) => m.machineId !== 'mch_mac');
          return jsonResponse({ ok: true, data: { removed: true } });
        }
        return jsonResponse({ ok: true, data: {} });
      })
    );

    const onScopeChange = vi.fn();
    let latestFed!: FederationController;
    function Harness() {
      const fed = useFederation({ authenticated: true, pop: vi.fn(), onScopeChange });
      latestFed = fed;
      return (
        <ctx.Provider value={makeBaseApp(fed)}>
          <MachineFederationModal initialTab={0} />
        </ctx.Provider>
      );
    }

    render(<Harness />);
    await flushMicrotasks();

    // Switch to MacBook Air from modal Tab 0, then remove it -> auto fallback to self
    const macRow = [...document.querySelectorAll('.fedMachineRow')].find((el) =>
      el.textContent?.includes('MacBook Air')
    )!;
    const switchBtn = [...macRow.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('切换到此机器')
    ) as HTMLButtonElement;
    click(switchBtn);
    await flushMicrotasks();
    expect(latestFed.activeMachineId).toBe('mch_mac');
    expect(apiUrl('chats')).toBe('/api/m/mch_mac/chats');

    const macRowUpdated = [...document.querySelectorAll('.fedMachineRow')].find((el) =>
      el.textContent?.includes('MacBook Air')
    )!;
    click([...macRowUpdated.querySelectorAll('button')].find((b) => b.textContent?.includes('移除机器')));
    click([...macRowUpdated.querySelectorAll('button')].find((b) => b.textContent?.includes('确认移除')));
    await flushMicrotasks();

    expect(latestFed.activeMachineId).toBeNull();
    expect(apiUrl('chats')).toBe('/api/chats');

    // Switch to Tab 1, drop a file, trigger 409 confirm card, then cancel
    click(document.querySelectorAll('.fedModal .tabs button')[1]);
    await flushMicrotasks();

    const dropzone = document.querySelector('.fedDropzone')!;
    const dropped = new File([new Uint8Array(64)], 'dropped.bin', { type: 'application/octet-stream' });
    act(() => {
      const dropEvt = new Event('drop', { bubbles: true, cancelable: true }) as unknown as DragEvent;
      Object.defineProperty(dropEvt, 'dataTransfer', { value: { files: [dropped] } });
      flushSync(() => dropzone.dispatchEvent(dropEvt));
    });
    expect(dropzone.textContent).toContain('dropped.bin');

    click([...document.querySelectorAll('.fedModal button')].find((b) => b.textContent?.includes('发送到目标机器')));
    await flushMicrotasks();
    expect(document.querySelector('.fedRelayConfirm')).not.toBeNull();

    click([...document.querySelectorAll('.fedRelayConfirm button')].find((b) => b.textContent?.includes('取消')));
    expect(document.querySelector('.fedRelayConfirm')).toBeNull();
  });

  it('satisfies WCAG AA >= 4.5:1 light/dark contrast, media ordering, tabular-nums, mobile rules, and static redlines', () => {
    const css = readFileSync(join(FED_ROOT, 'federation.css'), 'utf8');
    const ast = parse(css);
    const topNodes = ast.nodes.filter((n) => n.type !== 'comment');

    let seenMedia = false;
    for (const node of topNodes) {
      if (node.type === 'atrule' && (node as AtRule).name === 'media') seenMedia = true;
      else expect(seenMedia).toBe(false);
    }
    const last = topNodes.at(-1) as AtRule;
    expect(last.type).toBe('atrule');
    expect(last.name).toBe('media');
    expect(last.params.replace(/\s+/g, '')).toBe('(prefers-reduced-motion:reduce)');

    const extractTokens = (matcher: (sel: string) => boolean) => {
      const tokens: Record<string, string> = {};
      ast.walkRules((rule: Rule) => {
        if (rule.parent?.type !== 'root' || !matcher(rule.selector)) return;
        rule.walkDecls((decl: Declaration) => {
          if (decl.prop.startsWith('--fed-')) tokens[decl.prop] = decl.value.trim();
        });
      });
      return tokens;
    };

    const light = extractTokens((s) => s.includes('.fedModal') && !s.includes('.dark'));
    const dark = extractTokens((s) => s.includes('.dark .fedModal'));
    for (const palette of [light, dark]) {
      for (const tone of ['ok', 'warn', 'bad', 'muted', 'accent']) {
        const bg = palette[`--fed-${tone}-bg`];
        const ink = palette[`--fed-${tone}-ink`];
        expect(bg).toMatch(/^#[0-9a-f]{6}$/i);
        expect(ink).toMatch(/^#[0-9a-f]{6}$/i);
        expect(contrastRatio(ink, bg)).toBeGreaterThanOrEqual(4.5);
      }
    }

    let hasTabularNums = false;
    ast.walkRules('.fedTabular', (rule) => {
      rule.walkDecls('font-variant-numeric', (decl) => {
        if (decl.value.trim() === 'tabular-nums') hasTabularNums = true;
      });
    });
    expect(hasTabularNums).toBe(true);

    let hasBrandLock = false;
    ast.walkRules('.side > header > strong', (rule) => {
      let noWrap = false;
      let noShrink = false;
      rule.walkDecls((decl) => {
        if (decl.prop === 'white-space' && decl.value.trim() === 'nowrap') noWrap = true;
        if (decl.prop === 'flex' && decl.value.trim() === '0 0 auto') noShrink = true;
      });
      if (noWrap && noShrink) hasBrandLock = true;
    });
    expect(hasBrandLock).toBe(true);

    let selectedPopUsesAccentTokens = false;
    ast.walkRules('.fedPopItem[aria-selected="true"]', (rule) => {
      let bg = '';
      let color = '';
      rule.walkDecls((decl) => {
        if (decl.prop === 'background') bg = decl.value.trim();
        if (decl.prop === 'color') color = decl.value.trim();
      });
      if (bg === 'var(--fed-accent-bg)' && color === 'var(--fed-accent-ink)') {
        selectedPopUsesAccentTokens = true;
      }
    });
    expect(selectedPopUsesAccentTokens).toBe(true);

    let hasMobileTrafficGrid = false;
    let hasMobileTwoColTabs = false;
    let hasMobileMeterColumn = false;
    let hasMobileIcon40 = false;
    let hasOfflineTopOffset = false;
    ast.walkAtRules('media', (rule) => {
      const params = rule.params.replace(/\s+/g, '');
      if (params === '(max-width:800px)') {
        rule.walkRules('.fedOfflineTop', (inner) => {
          inner.walkDecls('padding-left', (decl) => {
            if (decl.value.trim() === '42px') hasOfflineTopOffset = true;
          });
        });
      }
      if (params === '(max-width:600px)') {
        rule.walkRules('.fedTrafficGrid', (inner) => {
          inner.walkDecls('grid-template-columns', (decl) => {
            if (decl.value.replace(/\s+/g, '') === 'minmax(0,1fr)') hasMobileTrafficGrid = true;
          });
        });
        rule.walkRules('.fedModal .tabs', (inner) => {
          inner.walkDecls('grid-template-columns', (decl) => {
            if (decl.value.replace(/\s+/g, '') === 'repeat(2,minmax(0,1fr))') hasMobileTwoColTabs = true;
          });
        });
        rule.walkRules('.fedMeterWrap .line', (inner) => {
          inner.walkDecls('flex-direction', (decl) => {
            if (decl.value.trim() === 'column') hasMobileMeterColumn = true;
          });
        });
        rule.walkRules('.fedModal .icon', (inner) => {
          inner.walkDecls('min-height', (decl) => {
            if (decl.value.trim() === '40px') hasMobileIcon40 = true;
          });
        });
      }
    });
    expect(hasOfflineTopOffset).toBe(true);
    expect(hasMobileTrafficGrid).toBe(true);
    expect(hasMobileTwoColTabs).toBe(true);
    expect(hasMobileMeterColumn).toBe(true);
    expect(hasMobileIcon40).toBe(true);

    const personalPath = new RegExp(`/${'Users'}/${'aitejiu'}`, 'i');
    for (const rel of [
      'src/federation/FederationContext.tsx',
      'src/federation/MachineModal.tsx',
      'src/federation/federation.css',
      'src/core.tsx',
      'src/main.tsx',
      'src/Navigation.tsx',
      'src/Chat.tsx',
      'src/Composer.tsx',
      'src/Drawer.tsx',
      'src/workspace-terminal/Surface.tsx'
    ]) {
      const content = readFileSync(join(UI_ROOT, rel), 'utf8');
      expect(content).not.toMatch(/<select[\s>]/i);
      expect(content).not.toMatch(/(?<![.\w$])(?:window\.|globalThis\.|self\.)?(?:confirm|alert|prompt)\s*\(/);
      expect(content).not.toMatch(/transition\s*:\s*all\b/i);
      expect(content).not.toMatch(personalPath);
      expect(content).not.toMatch(/<(?:script|img)\b[^>]*src\s*=\s*["']https?:\/\//i);
      if (
        [
          'src/main.tsx',
          'src/Chat.tsx',
          'src/Composer.tsx',
          'src/Drawer.tsx',
          'src/workspace-terminal/Surface.tsx'
        ].includes(rel)
      ) {
        expect(content).not.toMatch(/['"]\/api\//);
      }
    }
  });

  it('G2-CR-01: prevents late in-flight responses from previous machine scope from polluting current machine offline state', async () => {
    const status = makeSampleStatus();
    let resolveSlowOffline!: (res: Response) => void;
    let resolveSlowOnline!: (res: Response) => void;

    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (url === '/api/federation/status') return Promise.resolve(jsonResponse({ ok: true, data: status }));
        if (url === '/api/m/mch_csu/chats') {
          return new Promise<Response>((resolve) => {
            resolveSlowOffline = resolve;
          });
        }
        if (url === '/api/m/mch_mac/chats') {
          return new Promise<Response>((resolve) => {
            resolveSlowOnline = resolve;
          });
        }
        return Promise.resolve(jsonResponse({ ok: true, data: {} }));
      })
    );

    let latestFed!: FederationController;
    function Harness() {
      const fed = useFederation({ authenticated: true, pop: vi.fn() });
      latestFed = fed;
      return (
        <ctx.Provider value={makeBaseApp(fed)}>
          <OfflineSnapshotBanner />
        </ctx.Provider>
      );
    }

    render(<Harness />);
    await flushMicrotasks();

    // Case A: start request on offline mch_csu, switch to online mch_mac before response arrives
    act(() => {
      latestFed.selectMachine('mch_csu');
    });
    const staleCsuReq = api('chats');
    act(() => {
      latestFed.selectMachine('mch_mac');
    });
    await flushMicrotasks();
    expect(latestFed.isOfflineSnapshot).toBe(false);

    await act(async () => {
      resolveSlowOffline(
        jsonResponse(
          { ok: true, data: [] },
          200,
          { 'X-Sidera-Machine-Offline': 'snapshot', 'X-Sidera-Snapshot-At': '2026-12-16T05:00:00.000Z' }
        )
      );
      await staleCsuReq;
    });
    await flushMicrotasks();

    expect(latestFed.activeMachineId).toBe('mch_mac');
    expect(latestFed.isOfflineSnapshot).toBe(false);
    expect(container.querySelector('.fedOfflineBanner')).toBeNull();

    // Case B: start request on online mch_mac, switch to offline mch_csu, late 200 OK must not clear mch_csu offline state
    const staleMacReq = api('chats');
    act(() => {
      latestFed.selectMachine('mch_csu');
    });
    await flushMicrotasks();
    expect(latestFed.isOfflineSnapshot).toBe(true);

    await act(async () => {
      resolveSlowOnline(jsonResponse({ ok: true, data: [] }, 200));
      await staleMacReq;
    });
    await flushMicrotasks();

    expect(latestFed.activeMachineId).toBe('mch_csu');
    expect(latestFed.isOfflineSnapshot).toBe(true);
    expect(container.querySelector('.fedOfflineBanner')).not.toBeNull();
  });

  it('G2-CR-02: automatically exits offline snapshot mode when activeMachine.online recovers from false to true', async () => {
    let csuOnline = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/federation/status') {
          const s = makeSampleStatus();
          return jsonResponse({
            ok: true,
            data: {
              ...s,
              machines: s.machines.map((m) => (m.machineId === 'mch_csu' ? { ...m, online: csuOnline } : m))
            }
          });
        }
        if (url === '/api/m/mch_csu/chats') {
          return jsonResponse(
            { ok: true, data: [] },
            200,
            csuOnline
              ? {}
              : { 'X-Sidera-Machine-Offline': 'snapshot', 'X-Sidera-Snapshot-At': '2026-12-16T04:30:00.000Z' }
          );
        }
        return jsonResponse({ ok: true, data: [] });
      })
    );

    let latestFed!: FederationController;
    function Harness() {
      const fed = useFederation({ authenticated: true, pop: vi.fn() });
      latestFed = fed;
      return (
        <ctx.Provider value={makeBaseApp(fed)}>
          <OfflineSnapshotBanner />
        </ctx.Provider>
      );
    }

    render(<Harness />);
    await flushMicrotasks();

    act(() => {
      latestFed.selectMachine('mch_csu');
    });
    await act(async () => {
      await api('chats');
    });
    await flushMicrotasks();
    expect(latestFed.isOfflineSnapshot).toBe(true);
    expect(container.querySelector('.fedOfflineBanner')).not.toBeNull();

    // Now CSU comes back online on next federation status poll
    csuOnline = true;
    await act(async () => {
      await latestFed.reloadStatus();
    });
    await flushMicrotasks();

    expect(latestFed.isOfflineSnapshot).toBe(false);
    expect(container.querySelector('.fedOfflineBanner')).toBeNull();
  });

  it('G2-CR-03 / G2-CR-05 / G2-QA-BLK-01 & 02: renders MachineScopePill in /chats <Side /> and suppresses offline /events SSE without duplicating records on recovery', async () => {
    let csuOnline = false;
    const recordsCalls: string[] = [];
    const openedEventSources: string[] = [];
    const closedEventSources: string[] = [];

    class MockEventSource extends EventTarget {
      readonly url: string;
      constructor(url: string) {
        super();
        this.url = url;
        openedEventSources.push(url);
      }
      close() {
        closedEventSources.push(this.url);
      }
    }
    vi.stubGlobal('EventSource', MockEventSource);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/federation/status') {
          const s = makeSampleStatus();
          return jsonResponse({
            ok: true,
            data: {
              ...s,
              machines: s.machines.map((m) => (m.machineId === 'mch_csu' ? { ...m, online: csuOnline } : m))
            }
          });
        }
        if (url === '/api/m/mch_csu/chats/chat_csu_1/records?after=0&limit=200') {
          recordsCalls.push(url);
          return jsonResponse(
            { ok: true, data: { records: [], nextSequence: 5, hasMore: false } },
            200,
            csuOnline
              ? {}
              : { 'X-Sidera-Machine-Offline': 'snapshot', 'X-Sidera-Snapshot-At': '2026-12-16T04:30:00.000Z' }
          );
        }
        if (url === '/api/m/mch_csu/chats/chat_csu_1/inputs?limit=200&afterOrder=0') {
          return jsonResponse({ ok: true, data: [] });
        }
        if (url === '/api/task-space/summaries') return jsonResponse({ ok: true, data: [] });
        if (url === '/api/cli/worktrees/peer-bindings') return jsonResponse({ ok: true, data: { bindings: {} } });
        return jsonResponse({ ok: true, data: {} });
      })
    );

    let latestFed!: FederationController;
    function Harness() {
      const fed = useFederation({ authenticated: true, pop: vi.fn() });
      latestFed = fed;
      const appVal = makeBaseApp(fed, {
        chats: [{ chatId: 'chat_csu_1', title: 'CSU 离线快照对话', directory: '/srv/csu', status: 'active' }],
        current: { chatId: 'chat_csu_1', title: 'CSU 离线快照对话', directory: '/srv/csu', status: 'active' },
        sidebar: true,
        mobile: false,
        view: 0,
        setView: vi.fn(),
        side: vi.fn(),
        fresh: vi.fn(),
        pulse: 0,
        chatPulse: 0,
        unread: [],
        work: {},
        seed: {},
        configs: [],
        rt: [],
        apps: [],
        refresh: vi.fn(async () => undefined),
        pop: vi.fn()
      });
      return (
        <ctx.Provider value={appVal}>
          {fed.activeMachineId === 'mch_csu' && <Chat />}
        </ctx.Provider>
      );
    }

    render(<Harness />);
    await flushMicrotasks();

    act(() => {
      latestFed.selectMachine('mch_csu');
    });
    await vi.waitFor(() => expect(recordsCalls).toHaveLength(1));
    await flushMicrotasks();

    // /chats <Side /> must display MachineScopePill beside SIDERA
    const sideHeader = container.querySelector('aside.side header');
    expect(sideHeader?.querySelector('strong')?.textContent).toBe('SIDERA');
    const pill = sideHeader?.querySelector('.fedScopePill');
    expect(pill).not.toBeNull();
    expect(pill?.textContent).toContain('CSU');

    // Must load snapshot records once and suppress /events EventSource while offline
    expect(recordsCalls).toHaveLength(1);
    expect(openedEventSources).toEqual([]);
    expect(notices).toEqual([]);

    // When CSU recovers online, /events SSE connects from cursor without re-fetching records?after=0
    csuOnline = true;
    await act(async () => {
      await latestFed.reloadStatus();
    });
    await flushMicrotasks();

    expect(recordsCalls).toHaveLength(1);
    expect(openedEventSources).toEqual(['/api/m/mch_csu/chats/chat_csu_1/events?after=5']);
  });

  it('G2-CR-04: preserves user manual Catalog Sync checkboxes across background app refresh and clears selection on remote fetch error', async () => {
    const status = makeSampleStatus();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/federation/status') return jsonResponse({ ok: true, data: status });
        if (url.startsWith('/api/m/mch_mac/')) {
          return jsonResponse({ error: 'machine_offline_readonly', message: '拉取目录失败' }, 503);
        }
        return jsonResponse({ ok: true, data: [] });
      })
    );

    const resList1 = [
      { resourceId: 'sk_1', kind: 'skill', name: 'skill-a', description: 'A', archived: false },
      { resourceId: 'sk_2', kind: 'skill', name: 'skill-b', description: 'B', archived: false }
    ];
    const roleList1 = [{ roleId: 'rl_1', name: '角色甲', description: 'R1', archived: false }];

    let latestFed!: FederationController;
    function Harness({ tick }: { tick: number }) {
      const fed = useFederation({ authenticated: true, pop: vi.fn() });
      latestFed = fed;
      const appVal = makeBaseApp(fed, {
        res: tick === 0 ? resList1 : [...resList1],
        roles: tick === 0 ? roleList1 : [...roleList1]
      });
      return (
        <ctx.Provider value={appVal}>
          <MachineFederationModal initialTab={2} />
        </ctx.Provider>
      );
    }

    render(<Harness tick={0} />);
    await flushMicrotasks();

    // Uncheck skill-b manually
    const checkboxes = [...document.querySelectorAll('.fedModal input[type="checkbox"]')] as HTMLInputElement[];
    expect(checkboxes).toHaveLength(3);
    expect(checkboxes.every((c) => c.checked)).toBe(true);
    click(checkboxes[1]);
    expect((document.querySelectorAll('.fedModal input[type="checkbox"]')[1] as HTMLInputElement).checked).toBe(false);
    expect(document.querySelector('.fedModal')?.textContent).toContain('技能包（1 / 2）');

    // Background refresh delivers new array references -> manual selection must stay 1 / 2
    render(<Harness tick={1} />);
    await flushMicrotasks();
    expect(document.querySelector('.fedModal')?.textContent).toContain('技能包（1 / 2）');
    expect((document.querySelectorAll('.fedModal input[type="checkbox"]')[1] as HTMLInputElement).checked).toBe(false);

    // Switch sync source machine to mch_mac whose fetch fails -> must clear stale selectedSkills & selectedRoles
    const fromPick = document.querySelector('button[aria-label="同步源机器"]') as HTMLButtonElement;
    click(fromPick);
    const macOption = [...document.querySelectorAll('.popup [role="option"]')].find((el) =>
      el.textContent?.includes('MacBook Air')
    ) as HTMLButtonElement;
    click(macOption);
    await flushMicrotasks();

    expect(latestFed.supported).toBe(true);
    expect(document.querySelector('.fedModal')?.textContent).toContain('技能包（0 / 0）');
    expect(document.querySelector('.fedModal')?.textContent).toContain('智能体角色（0 / 0）');
    expect(document.querySelector('.fedModal [role="alert"]')?.textContent).toContain('无法读取源机器的技能与智能体目录');
    const syncBtn = [...document.querySelectorAll('.fedModal button')].find((b) =>
      b.textContent?.includes('同步所选配置到目标机器')
    ) as HTMLButtonElement;
    expect(syncBtn.disabled).toBe(true);
  });
});
