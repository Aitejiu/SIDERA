// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, type AtRule, type Declaration, type Rule } from 'postcss';
import { act, useRef, useState, type ReactNode } from 'react';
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
  Stream: () => null,
  Rich: ({ text }: any) => <pre>{text}</pre>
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
import {
  computeMachineDisplayMap,
  MachineRangeFilter,
  MachineChatGroups,
  TargetMachinePicker,
  AssetDistributionBadge,
  AssetInstanceBar,
  AssetDistributePopover,
  SystemsMachineList
} from './PanoramaWidgets';
import type {
  FederationPanorama,
  PanoramaMachine,
  PanoramaRoleAsset,
  PanoramaSkillAsset
} from './FederationContext';
import { Studio } from '../Studio';
import { Runtime, Connections } from '../Systems';
import { Composer } from '../Composer';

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

function makePanoramaMachine(
  machineId: string,
  overrides: Partial<Omit<PanoramaMachine, 'counts'>> & {
    counts?: Partial<PanoramaMachine['counts']>;
  } & Record<string, any> = {}
): PanoramaMachine {
  const online = overrides.online ?? true;
  const isSelf = overrides.isSelf ?? false;
  const snapshotUpdatedAt = overrides.snapshotUpdatedAt ?? null;
  const reachability =
    overrides.reachability ??
    (isSelf ? 'local' : online ? 'online' : snapshotUpdatedAt ? 'offline_snapshot' : 'unreachable_unknown');
  const label = overrides.label ?? machineId;
  const chats = overrides.chats ?? [];
  const projects = overrides.projects ?? [];
  const needsFromChats = chats.filter((c: any) => c.needsAttention && c.status !== 'archived').length;
  const needsFromProjects = projects.reduce((sum: number, p: any) => sum + Number(p.needsMeCount || 0), 0);
  return {
    machineId,
    label,
    alias: overrides.alias ?? null,
    hostname: overrides.hostname ?? `${machineId}.local`,
    platform: overrides.platform ?? 'linux',
    isSelf,
    online,
    reachability,
    snapshotUpdatedAt,
    lastSeenAt: overrides.lastSeenAt ?? '2026-12-16T06:00:00.000Z',
    queuedOutboxCount: overrides.queuedOutboxCount ?? 0,
    counts: {
      needsMeCount: overrides.counts?.needsMeCount ?? Math.max(needsFromChats, needsFromProjects),
      runningChatCount:
        overrides.counts?.runningChatCount ??
        chats.filter((c: any) => c.isRunning && c.status !== 'archived').length,
      projectCount: overrides.counts?.projectCount ?? projects.length,
      chatCount: overrides.counts?.chatCount ?? chats.filter((c: any) => c.status !== 'archived').length,
      runtimeUpdateCount: overrides.counts?.runtimeUpdateCount ?? null,
      runtimeIssueCount: overrides.counts?.runtimeIssueCount ?? 0,
      connectionIssueCount: overrides.counts?.connectionIssueCount ?? null,
      ...overrides.counts
    },
    projects,
    chats,
    runtimesSummary: overrides.runtimesSummary ?? {
      totalCount: 0,
      availableCount: 0,
      issueCount: overrides.counts?.runtimeIssueCount ?? 0,
      updatableCount: overrides.counts?.runtimeUpdateCount ?? null
    },
    connectionsSummary: overrides.connectionsSummary ?? {
      mcpCount: 0,
      mcpIssueCount: 0,
      credentialCount: null,
      memoryCount: null,
      hasFullVisibility: true
    }
  };
}

function makePanorama(
  machines: PanoramaMachine[],
  overrides: Partial<FederationPanorama> & Record<string, any> = {}
): FederationPanorama {
  const self = machines.find((m) => m.isSelf) || machines[0];
  return {
    generatedAt: '2026-12-16T06:00:00.000Z',
    selfMachineId: self?.machineId || '',
    isFederated: overrides.isFederated ?? machines.length > 1,
    machines,
    roleAssets: overrides.roleAssets ?? [],
    skillAssets: overrides.skillAssets ?? []
  };
}

function makeMockFederation(panorama: FederationPanorama, overrides: Record<string, any> = {}): FederationController {
  const machines = panorama.machines;
  const self = machines.find((m) => m.isSelf) || machines[0];
  const displayMap = computeMachineDisplayMap(
    machines.map((m) => ({ machineId: m.machineId, label: m.label, alias: m.alias, hostname: m.hostname }))
  );
  const base: any = {
    supported: true,
    ready: true,
    isFederated: panorama.isFederated,
    status: makeSampleStatus(),
    panorama,
    panoramaSupported: true,
    panoramaSource: 'server',
    machines,
    selfMachine: self,
    activeMachineId: null,
    activeMachine: self,
    activeScopeKey: 'self',
    activeScopeMachineId: self?.machineId || '',
    isRemoteMachine: false,
    isOfflineSnapshot: false,
    snapshotAt: null,
    displayMap,
    localDisplayPrefs: {},
    rangeFilters: {
      chats: { selectedMachineIds: null, quickActive: false },
      roles: { selectedMachineIds: null, quickActive: false },
      skills: { selectedMachineIds: null, quickActive: false }
    },
    systemsFilters: {
      runtimes: { query: '', onlyIssues: false, onlyUpdatable: false },
      connections: { query: '', onlyIssues: false, onlyUpdatable: false }
    },
    outbox: [],
    transfers: [],
    openModal: vi.fn(),
    reloadStatus: vi.fn(async () => base.status),
    reloadPanorama: vi.fn(async () => panorama),
    schedulePanoramaRefresh: vi.fn(),
    selectMachine: vi.fn(),
    openScopedTarget: vi.fn(),
    setRangeFilter: vi.fn(),
    locateMachineInFilter: vi.fn(),
    setSystemsFilter: vi.fn(),
    updateMachineDisplay: vi.fn(async () => ({ persisted: 'server' as const })),
    clearMachineDisplayPref: vi.fn(async () => undefined),
    distributeCatalog: vi.fn(async () => ({ sourceFingerprint: 'fp', results: [] })),
    loadOutbox: vi.fn(async () => []),
    queueOutbox: vi.fn(async () => null),
    createEnrollment: vi.fn(),
    connectUplink: vi.fn(),
    disconnectUplink: vi.fn(),
    removeMachine: vi.fn(),
    loadTransfers: vi.fn(async () => []),
    sendWorkspaceFile: vi.fn(),
    uploadFileToMachine: vi.fn(),
    syncCatalog: vi.fn(),
    updateTrafficLimits: vi.fn(),
    ...overrides
  };
  return base as FederationController;
}

function useMockFederation(
  panorama: FederationPanorama,
  opts: Record<string, any> = {}
): FederationController {
  const self = panorama.machines.find((m: any) => m.isSelf) || panorama.machines[0];
  const [rangeFilters, setRangeFilters] = useState<any>(() => ({
    chats: { selectedMachineIds: null, quickActive: false },
    roles: { selectedMachineIds: null, quickActive: false },
    skills: { selectedMachineIds: null, quickActive: false },
    ...(opts.rangeFilters || {})
  }));
  const [systemsFilters, setSystemsFilters] = useState<any>({
    runtimes: { query: '', onlyIssues: false, onlyUpdatable: false },
    connections: { query: '', onlyIssues: false, onlyUpdatable: false },
    ...(opts.systemsFilters || {})
  });
  const [activeScopeMachineId, setActiveScopeMachineId] = useState<string>(
    opts.activeScopeMachineId || self?.machineId || ''
  );
  const liveRef = useRef({ rangeFilters, systemsFilters, activeScopeMachineId });
  liveRef.current = { rangeFilters, systemsFilters, activeScopeMachineId };
  const selectMachine = (id: string | null) => {
    const next = id || self?.machineId || '';
    opts.onSelectMachine?.(id);
    setActiveScopeMachineId(next);
  };
  const openScopedTarget = (id: string | null, path: string, extra?: any) => {
    opts.onOpenScopedTarget?.(id, path, extra);
    const next = id || self?.machineId || '';
    setActiveScopeMachineId(next);
    opts.onNavigate?.(path, extra);
  };
  const setRangeFilter = (section: any, patch: any) => {
    opts.onSetRangeFilter?.(section, patch);
    setRangeFilters((prev: any) => ({ ...prev, [section]: { ...prev[section], ...patch } }));
  };
  const locateMachineInFilter = (section: any, machineId: string) => {
    opts.onLocate?.(section, machineId);
    setRangeFilters((prev: any) => {
      const cur = prev[section];
      const selected = cur.selectedMachineIds
        ? cur.selectedMachineIds.includes(machineId)
          ? cur.selectedMachineIds
          : [...cur.selectedMachineIds, machineId]
        : null;
      return { ...prev, [section]: { selectedMachineIds: selected, quickActive: false } };
    });
  };
  const setSystemsFilter = (section: any, patch: any) => {
    opts.onSetSystemsFilter?.(section, patch);
    setSystemsFilters((prev: any) => ({ ...prev, [section]: { ...prev[section], ...patch } }));
  };
  const activeId = activeScopeMachineId || self?.machineId || '';
  const displayMap = computeMachineDisplayMap(
    panorama.machines.map((m: any) => ({
      machineId: m.machineId,
      label: m.label,
      alias: m.alias,
      hostname: m.hostname
    }))
  );
  return makeMockFederation(panorama, {
    ...opts,
    activeScopeMachineId: activeId,
    activeMachineId: activeId === self?.machineId ? null : activeId,
    activeMachine: panorama.machines.find((m: any) => m.machineId === activeId) || self,
    activeScopeKey: activeId === self?.machineId ? 'self' : activeId,
    isRemoteMachine: activeId !== self?.machineId,
    displayMap,
    rangeFilters,
    systemsFilters,
    selectMachine,
    openScopedTarget,
    setRangeFilter,
    locateMachineInFilter,
    setSystemsFilter,
    distributeCatalog:
      opts.onDistribute ??
      vi.fn(async () => ({ sourceFingerprint: 'fp', results: [] })),
    updateMachineDisplay: opts.onUpdateMachineDisplay ?? vi.fn(async () => ({ persisted: 'server' as const })),
    clearMachineDisplayPref: opts.onClearMachineDisplayPref ?? vi.fn(async () => undefined)
  });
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
  localStorage.clear();
  sessionStorage.clear();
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

  it('switches among 3 machines via MachineRailButton, updates apiUrl scoping, resets runtimeStream, and never renders topbar MachineScopePill', async () => {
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
    expect(onScopeChange).toHaveBeenCalledWith({ machineId: 'mch_mac', preserveRoute: true });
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

    // Topbar global restart-style MachineScopePill is completely removed; rail management remains.
    expect(container.querySelector('.fedScopePill')).toBeNull();
    expect(container.querySelector('aside.side header strong')?.textContent).toBe('SIDERA');

    // Switching back through the rail pop still restores the unscoped self API URL.
    click(container.querySelector('.fedRailBtn') as HTMLButtonElement);
    const backBtn = [...document.querySelectorAll('.fedPopItem')].find((b) =>
      b.textContent?.includes('杭州 VPS')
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

  it('G2-CR-03 / G2-CR-05 / G2-QA-BLK-01 & 02: removes topbar MachineScopePill in /chats <Side />, renders range filter, and suppresses offline /events SSE without duplicating records on recovery', async () => {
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

    // /chats <Side /> must not display the removed topbar MachineScopePill; range filter takes its place.
    const sideHeader = container.querySelector('aside.side header');
    expect(sideHeader?.querySelector('strong')?.textContent).toBe('SIDERA');
    expect(container.querySelector('.fedScopePill')).toBeNull();
    expect(container.querySelector('.side .fedRangeBar')).not.toBeNull();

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

describe('H2 UNIFIED-MULTI-MACHINE-WORKBENCH-UI-V2', () => {
  it('H2-REG-01: single-machine non-federated keeps zero range filter bar, zero asset ratio badges and zero instance bar', async () => {
    const self = makePanoramaMachine('mch_self', {
      label: '单机工作台',
      hostname: 'solo.local',
      isSelf: true,
      online: true
    });
    const panorama = makePanorama([self], {
      isFederated: false,
      roleAssets: [
        {
          assetKey: 'role:architect',
          name: '架构师',
          description: '负责架构设计',
          avatar: null,
          ephemeral: false,
          installedCount: 1,
          applicableCount: 1,
          unknownMachineIds: [],
          hasVariantDiff: false,
          activeSessionCount: 0,
          instances: [
            {
              machineId: 'mch_self',
              roleId: 'role_arch',
              name: '架构师',
              definitionFingerprint: 'fp_arch',
              runtimeLabel: null,
              missingSkillCount: 0,
              activeSessionCount: 0,
              archived: false,
              isSnapshot: false,
              updatedAt: '2026-12-16T05:00:00.000Z'
            }
          ]
        }
      ]
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ ok: true, data: [] }))
    );

    function Harness() {
      const fed = useMockFederation(panorama, { activeScopeMachineId: 'mch_self' });
      const appValue = makeBaseApp(fed, {
        section: 'roles',
        key: 'role_arch',
        visit: {},
        roles: [
          {
            roleId: 'role_arch',
            name: '架构师',
            description: '负责架构设计',
            instructions: 'x',
            runtimeConfigId: 'rc1',
            revision: 1,
            archived: false,
            runnable: true,
            resources: []
          }
        ],
        res: [],
        configs: [{ runtimeConfigId: 'rc1', runtimeId: 'rt1', model: { modelId: 'm1' } }],
        rt: [{ runtimeId: 'rt1', kind: 'codex', brand: { name: 'Codex' } }],
        seed: {},
        pulse: 0,
        prefs: {},
        keys: [],
        apps: [],
        refresh: vi.fn(async () => undefined),
        fresh: vi.fn(),
        pop: vi.fn(),
        close: vi.fn(),
        command: vi.fn(),
        mode: 0
      });
      return (
        <ctx.Provider value={appValue}>
          <MachineRangeFilter section="roles" />
          <AssetDistributionBadge asset={panorama.roleAssets[0]} kind="role" />
          <AssetInstanceBar />
          <SystemsMachineList section="runtimes" />
          <Studio />
        </ctx.Provider>
      );
    }

    render(<Harness />);
    await flushMicrotasks();

    expect(container.querySelector('.fedRangeBar')).toBeNull();
    expect(container.querySelector('.fedAssetSlot')).toBeNull();
    expect(container.querySelector('.fedAssetBadge')).toBeNull();
    expect(container.querySelector('.fedAssetInstanceBar')).toBeNull();
    expect(container.querySelector('.fedSysMachinePanel')).toBeNull();
    expect(container.textContent).toContain('架构师');
    expect(container.querySelectorAll('.fedAssetInstanceBar')).toHaveLength(0);
  });

  it('H2-DYN-01: computeMachineDisplayMap derives dynamic short labels, alias priority and stable collision codes without hardcoded names', () => {
    const inputs = [
      { machineId: 'mch_gpu', label: 'gpu-node-07.internal', hostname: 'gpu-node-07.internal' },
      { machineId: 'mch_iz', label: 'iZbp156lz8r9ztnptknh0uZ', hostname: 'iZbp156lz8r9ztnptknh0uZ' },
      { machineId: 'mch_alias', label: '杭州阿里云 VPS 枢纽', alias: '杭云', hostname: 'hz-vps-01' },
      { machineId: 'mch_dup_a', label: '研发工作站', hostname: 'dup-a' },
      { machineId: 'mch_dup_b', label: '研发工作站', hostname: 'dup-b' },
      { machineId: 'mch_alias_dup', label: '另一个长名字', alias: '研发', hostname: 'alias-a' }
    ];
    const map = computeMachineDisplayMap(inputs);
    expect(map.get('mch_gpu')!.shortLabel).toBe('gpu…07');
    expect(map.get('mch_iz')!.shortLabel).toBe('iZ…0uZ');
    expect(map.get('mch_alias')!.shortLabel).toBe('杭云');
    expect(map.get('mch_alias')!.fullLabel).toBe('杭州阿里云 VPS 枢纽');

    const dupA = map.get('mch_dup_a')!;
    const dupB = map.get('mch_dup_b')!;
    expect(dupA.hasCollision).toBe(true);
    expect(dupB.hasCollision).toBe(true);
    expect(dupA.shortLabel).not.toBe(dupB.shortLabel);
    expect(dupA.shortLabel).toMatch(/#[0-9a-f]{2,}$/);
    expect(dupB.shortLabel).toMatch(/#[0-9a-f]{2,}$/);
    expect(dupA.headerLabel).toContain(dupA.collisionCode);
    expect(dupB.headerLabel).toContain(dupB.collisionCode);

    const reversed = computeMachineDisplayMap([...inputs].reverse());
    expect(reversed.get('mch_dup_a')!.shortLabel).toBe(dupA.shortLabel);
    expect(reversed.get('mch_dup_b')!.shortLabel).toBe(dupB.shortLabel);
    expect(reversed.get('mch_gpu')!.shortLabel).toBe('gpu…07');
    expect(reversed.get('mch_iz')!.shortLabel).toBe('iZ…0uZ');

    const source = readFileSync(join(FED_ROOT, 'PanoramaWidgets.tsx'), 'utf8');
    expect(source).not.toMatch(/MacBook|杭州 VPS|CSU/);
  });

  it('H2-DYN-02: 1 -> 3 -> 15 machines keep one-line MachineRangeFilter with search, multi-select and zero scope mutation', async () => {
    const makeMachineSet = (count: number) =>
      Array.from({ length: count }, (_, i) =>
        makePanoramaMachine(`mch_${i}`, {
          isSelf: i === 0,
          label:
            i === 2
              ? 'gpu-node-07.internal'
              : i === 5
                ? 'iZbp156lz8r9ztnptknh0uZ'
                : `工作节点 ${String(i).padStart(2, '0')}`,
          alias: i === 3 ? '杭云' : null,
          hostname: i === 2 ? 'gpu-node-07.internal' : `host-${String(i).padStart(2, '0')}.local`,
          online: i < 12,
          reachability: i < 12 ? 'online' : i < 14 ? 'offline_snapshot' : 'unreachable_unknown',
          snapshotUpdatedAt: i >= 12 && i < 14 ? '2026-12-16T04:30:00.000Z' : null,
          counts: { needsMeCount: i === 1 ? 2 : 0, runningChatCount: i === 4 ? 1 : 0 }
        })
      );

    const selectSpy = vi.fn();
    const openScopedSpy = vi.fn();
    const setFilterSpy = vi.fn();

    function RangeHarness({
      panorama,
      activeScopeMachineId
    }: {
      panorama: FederationPanorama;
      activeScopeMachineId: string;
    }) {
      const fed = useMockFederation(panorama, {
        activeScopeMachineId,
        onSelectMachine: selectSpy,
        onOpenScopedTarget: openScopedSpy,
        onSetRangeFilter: setFilterSpy
      });
      const appValue = makeBaseApp(fed, {
        section: 'roles',
        key: 'role_arch',
        roles: [],
        res: [],
        configs: [],
        rt: [],
        seed: {},
        pulse: 0,
        refresh: vi.fn(),
        fresh: vi.fn(),
        pop: vi.fn(),
        close: vi.fn(),
        go: vi.fn()
      });
      return (
        <ctx.Provider value={appValue}>
          <span data-testid="active-scope">{fed.activeScopeMachineId}</span>
          <MachineRangeFilter section="chats" />
        </ctx.Provider>
      );
    }

    const pano1 = makePanorama(makeMachineSet(1), { isFederated: true });
    render(<RangeHarness panorama={pano1} activeScopeMachineId="mch_0" />);
    await flushMicrotasks();
    expect(container.querySelector('.fedRangeTrigger')?.textContent).toContain('机器: 全部 (1)');
    expect(container.querySelector('.fedRangeQuick')?.textContent).toBe('待处理');

    const pano3 = makePanorama(makeMachineSet(3));
    render(<RangeHarness panorama={pano3} activeScopeMachineId="mch_0" />);
    await flushMicrotasks();
    expect(container.querySelector('.fedRangeTrigger')?.textContent).toContain('机器: 全部 (3)');

    const pano15 = makePanorama(makeMachineSet(15));
    render(<RangeHarness panorama={pano15} activeScopeMachineId="mch_0" />);
    await flushMicrotasks();
    expect(container.querySelector('.fedRangeTrigger')?.textContent).toContain('机器: 全部 (15)');
    expect(container.querySelector('[data-testid="active-scope"]')?.textContent).toBe('mch_0');

    click(container.querySelector('.fedRangeTrigger'));
    const search = document.querySelector('.fedRangePop input') as HTMLInputElement;
    expect(search).not.toBeNull();
    setInputValue(search, 'gpu');
    await flushMicrotasks();
    const searchedRows = [...document.querySelectorAll('.fedRangeOptionRow')];
    expect(searchedRows).toHaveLength(1);
    expect(searchedRows[0].textContent).toContain('gpu-node-07.internal');

    setInputValue(search, '');
    await flushMicrotasks();
    expect(document.querySelectorAll('.fedRangeOptionRow')).toHaveLength(15);
    click(document.querySelector('.fedRangeAllBtn'));
    expect(document.querySelector('.fedRangeAllBtn')?.getAttribute('aria-checked')).toBe('false');
    click(document.querySelector('.fedRangeOptionRow[data-machine-id="mch_2"] .fedRangeOption'));
    click(document.querySelector('.fedRangeOptionRow[data-machine-id="mch_3"] .fedRangeOption'));
    const applyBtn = [...document.querySelectorAll('.fedRangePop button')].find((b) =>
      b.textContent?.includes('应用')
    ) as HTMLButtonElement;
    expect(applyBtn.textContent).toContain('应用 (2)');
    click(applyBtn);
    await flushMicrotasks();

    expect(setFilterSpy).toHaveBeenCalledWith('chats', { selectedMachineIds: ['mch_2', 'mch_3'] });
    expect(container.querySelector('.fedRangeTrigger')?.textContent).toContain('已选 2 台');
    expect(container.querySelector('.fedRangeTrigger')?.textContent).not.toContain('gpu…07');
    expect(selectSpy).not.toHaveBeenCalled();
    expect(openScopedSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="active-scope"]')?.textContent).toBe('mch_0');

    // Clearing then selecting a single machine shows its short alias, never a chip wall.
    click(container.querySelector('.fedRangeTrigger'));
    const clearBtn = [...document.querySelectorAll('.fedRangePop button')].find((b) =>
      b.textContent?.includes('清除筛选')
    ) as HTMLButtonElement;
    click(clearBtn);
    await flushMicrotasks();
    expect(container.querySelector('.fedRangeTrigger')?.textContent).toContain('机器: 全部 (15)');

    click(container.querySelector('.fedRangeTrigger'));
    click(document.querySelector('.fedRangeAllBtn'));
    click(document.querySelector('.fedRangeOptionRow[data-machine-id="mch_3"] .fedRangeOption'));
    click(
      [...document.querySelectorAll('.fedRangePop button')].find((b) =>
        b.textContent?.includes('应用')
      ) as HTMLButtonElement
    );
    await flushMicrotasks();
    expect(container.querySelector('.fedRangeTrigger')?.textContent).toContain('杭云');

    click(container.querySelector('.fedRangeQuick'));
    expect(setFilterSpy).toHaveBeenLastCalledWith('chats', { quickActive: true });
    expect(container.querySelector('.fedRangeQuick')?.getAttribute('aria-pressed')).toBe('true');

    // Keyboard Escape closes the popover and restores focus without applying.
    click(container.querySelector('.fedRangeTrigger'));
    expect(document.querySelector('.fedRangePop')).not.toBeNull();
    act(() => {
      flushSync(() =>
        document
          .querySelector('.fedRangePop')!
          .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      );
    });
    expect(document.querySelector('.fedRangePop')).toBeNull();
  });

  it('H2-CHAT-01: desktop /chats groups by machine with <=2 auto-expanded groups, >8 overflow row, cross-machine navigation and pinned badges', async () => {
    const machines = Array.from({ length: 12 }, (_, i) => {
      const online = i < 11;
      const projects =
        i === 0
          ? [{ projectKey: '/srv/a', directory: '/srv/a', displayName: 'sidera', activeDemandCount: 1, needsMeCount: 0, updatedAt: null }]
          : i === 1
            ? [{ projectKey: '/srv/b', directory: '/srv/b', displayName: 'billing', activeDemandCount: 1, needsMeCount: 2, updatedAt: null }]
            : i === 2
              ? [{ projectKey: '/srv/c', directory: '/srv/c', displayName: 'render', activeDemandCount: 0, needsMeCount: 0, updatedAt: null }]
              : [];
      const mkChat = (chatId: string, title: string, extra: Record<string, any> = {}) => ({
        chatId,
        title,
        roleId: null,
        directory: extra.directory ?? null,
        topic: null,
        subtopic: null,
        branch: null,
        repoRoot: extra.repoRoot ?? null,
        isWorktree: false,
        pinnedAt: extra.pinnedAt ?? null,
        status: 'active',
        runState: null,
        isRunning: Boolean(extra.isRunning),
        needsAttention: Boolean(extra.needsAttention),
        updatedAt: extra.updatedAt ?? '2026-12-16T05:00:00.000Z'
      });
      const chats: any[] = [];
      if (i === 0) {
        chats.push(
          mkChat('chat_m0_pin', '本机置顶对话', {
            directory: '/srv/a',
            repoRoot: '/srv/a',
            pinnedAt: '2026-12-16T05:50:00.000Z'
          }),
          mkChat('chat_m0', '本机普通对话', { directory: '/srv/a', repoRoot: '/srv/a' })
        );
      }
      if (i === 1) {
        chats.push(
          mkChat('chat_m1_need', '等待处理对话', {
            directory: '/srv/b',
            repoRoot: '/srv/b',
            needsAttention: true,
            updatedAt: '2026-12-16T05:59:00.000Z'
          }),
          mkChat('chat_m1_other', '第二对话', { directory: '/srv/b', repoRoot: '/srv/b' })
        );
      }
      if (i === 2) chats.push(mkChat('chat_m2', '渲染对话', { directory: '/srv/c', repoRoot: '/srv/c' }));
      if (i >= 3 && i <= 9) chats.push(mkChat(`chat_m${i}`, `节点 ${i} 对话`));
      if (i === 10) chats.push(mkChat('chat_hidden_need', '隐藏待办对话', { needsAttention: true }));
      if (i === 11) chats.push(mkChat('chat_offline', '离线快照对话', { needsAttention: true }));
      return makePanoramaMachine(`mch_${i}`, {
        label:
          i === 0
            ? '杭州 VPS'
            : i === 2
              ? '研发工作站'
              : i === 7
                ? 'gpu-node-07.internal'
                : `构建节点 ${String(i).padStart(2, '0')}`,
        hostname: i === 2 ? 'render-box.local' : `box-${i}.local`,
        isSelf: i === 0,
        online,
        reachability: i === 0 ? 'local' : online ? 'online' : 'offline_snapshot',
        snapshotUpdatedAt: online ? null : '2026-12-16T04:30:00.000Z',
        projects,
        chats
      });
    });
    const panorama = makePanorama(machines);
    const openSpy = vi.fn();

    function TreeHarness({ pano, mobile = false }: { pano: FederationPanorama; mobile?: boolean }) {
      const fed = useMockFederation(pano, {
        activeScopeMachineId: 'mch_0',
        onOpenScopedTarget: openSpy,
        onNavigate: vi.fn()
      });
      const appValue = makeBaseApp(fed, {
        section: 'chats',
        mobile,
        current: { chatId: 'chat_m0', title: '本机普通对话' },
        chats: [],
        pulse: 0,
        refresh: vi.fn(),
        fresh: vi.fn(),
        pop: vi.fn(),
        close: vi.fn(),
        go: vi.fn(),
        work: {},
        unread: [],
        seed: {}
      });
      return (
        <ctx.Provider value={appValue}>
          <MachineChatGroups />
        </ctx.Provider>
      );
    }

    render(<TreeHarness pano={panorama} />);
    await flushMicrotasks();

    const expanded = container.querySelectorAll('.fedMachineGroup.expanded');
    expect(expanded.length).toBeGreaterThan(0);
    expect(expanded.length).toBeLessThanOrEqual(2);
    expect(container.querySelector('.fedMachineGroup[data-machine-id="mch_0"].expanded')).not.toBeNull();
    expect(container.querySelector('.fedMachineGroup[data-machine-id="mch_1"].expanded')).not.toBeNull();

    const overflowBtn = container.querySelector('.fedOtherMachinesBtn') as HTMLButtonElement;
    expect(overflowBtn).not.toBeNull();
    expect(overflowBtn.textContent).toContain('其余 4 台');
    expect(overflowBtn.textContent).toMatch(/待处理/);

    // Cross-machine pinned row carries a short machine badge.
    const pinnedBlock = container.querySelector('.fedPinnedBlock')!;
    expect(pinnedBlock.textContent).toContain('本机置顶对话');
    expect(pinnedBlock.querySelector('.fedMachineShortBadge')?.textContent).toBe('杭州 VPS');
    click(pinnedBlock.querySelector('.thread button'));
    expect(openSpy).toHaveBeenLastCalledWith('mch_0', 'chats/chat_m0_pin', undefined);

    // Overflow click reveals hidden machines; expand and click a hidden pending chat.
    click(overflowBtn);
    expect(container.querySelectorAll('.fedMachineGroup')).toHaveLength(12);
    click(container.querySelector('.fedMachineGroup[data-machine-id="mch_10"] .fedMachineGroupHead'));
    click(container.querySelector('.fedMachineGroup[data-machine-id="mch_10"] .fedMachineChatRow button'));
    expect(openSpy).toHaveBeenLastCalledWith('mch_10', 'chats/chat_hidden_need', undefined);

    // Expand project machine, click 需求空间 and project + (inherits machine).
    click(container.querySelector('.fedMachineGroup[data-machine-id="mch_2"] .fedMachineGroupHead'));
    const m2 = container.querySelector('.fedMachineGroup[data-machine-id="mch_2"]') as HTMLElement;
    const spaceBtn = [...m2.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('需求空间')
    ) as HTMLButtonElement;
    click(spaceBtn);
    expect(openSpy).toHaveBeenLastCalledWith('mch_2', 'chats', { projectKey: '/srv/c' });
    click(m2.querySelector('button[aria-label="在 render 新建对话"]'));
    expect(openSpy).toHaveBeenLastCalledWith('mch_2', 'chats/new', {
      seed: { machineId: 'mch_2', directory: '/srv/c' }
    });

    // Manual collapse persists across heartbeat re-render (counts update never re-opens it).
    click(container.querySelector('.fedMachineGroup[data-machine-id="mch_0"] .fedMachineGroupHead'));
    expect(container.querySelector('.fedMachineGroup[data-machine-id="mch_0"].expanded')).toBeNull();
    const heartbeat = makePanorama(
      machines.map((m) =>
        m.machineId === 'mch_0'
          ? { ...m, counts: { ...m.counts, runningChatCount: 3, needsMeCount: 1 } }
          : m
      )
    );
    render(<TreeHarness pano={heartbeat} />);
    await flushMicrotasks();
    expect(container.querySelector('.fedMachineGroup[data-machine-id="mch_0"].expanded')).toBeNull();
    expect(container.querySelector('.fedMachineGroup[data-machine-id="mch_0"] .fedGroupStatus')?.textContent).toContain('!1');

    // Mobile first open (fresh storage): <=1 auto-expanded, >5 machines collapse tail into 其余 M 台.
    localStorage.clear();
    render(<TreeHarness key="mobile-fresh" pano={panorama} mobile />);
    await flushMicrotasks();
    expect(container.querySelectorAll('.fedMachineGroup.expanded').length).toBeLessThanOrEqual(1);
    expect(container.querySelectorAll('.fedMachineGroup.expanded').length).toBeGreaterThan(0);
    expect(container.querySelector('.fedOtherMachinesBtn')?.textContent).toContain('其余 7 台');
  });

  it('H2-CHAT-02: /chats defaults to 按机器 view menu and preserves switching to 按工作区; /chats/new TargetMachinePicker switches target while keeping draft', async () => {
    vi.stubGlobal(
      'EventSource',
      class MockEventSource extends EventTarget {
        close() {}
      }
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('task-space/summaries')) return jsonResponse({ ok: true, data: [] });
        if (url.includes('peer-bindings')) return jsonResponse({ ok: true, data: { bindings: {} } });
        if (url.includes('auth-status')) return jsonResponse({ ok: true, data: { models: [] } });
        return jsonResponse({ ok: true, data: [] });
      })
    );
    const panorama = makePanorama([
      makePanoramaMachine('mch_0', { isSelf: true, label: '杭州 VPS', hostname: 'hz-vps-01' }),
      makePanoramaMachine('mch_1', { label: '研发工作站', hostname: 'research-01.local' }),
      makePanoramaMachine('mch_2', { label: '备用节点', hostname: 'backup-01.local' })
    ]);
    const selectSpy = vi.fn();

    function ChatPageHarness() {
      const fed = useMockFederation(panorama, {
        activeScopeMachineId: 'mch_0',
        onSelectMachine: selectSpy,
        onOpenScopedTarget: vi.fn(),
        onNavigate: vi.fn()
      });
      const appValue = makeBaseApp(fed, {
        section: 'chats',
        sidebar: true,
        mobile: false,
        chats: [],
        current: undefined,
        roles: [{ roleId: 'role_0', name: '架构师', archived: false, resources: [] }],
        res: [],
        configs: [],
        rt: [],
        seed: {},
        visit: {},
        setView: vi.fn(),
        side: vi.fn(),
        fresh: vi.fn(),
        pulse: 0,
        chatPulse: 0,
        unread: [],
        work: {},
        command: vi.fn(),
        refresh: vi.fn(async () => undefined),
        refreshChats: vi.fn(async () => undefined),
        invalidate: vi.fn(),
        pop: vi.fn()
      });
      return (
        <ctx.Provider value={appValue}>
          <Chat />
        </ctx.Provider>
      );
    }

    render(<ChatPageHarness />);
    await flushMicrotasks();
    expect(container.querySelector('.fedChatTree')).not.toBeNull();
    const modeBtn = container.querySelector('.side header .mode') as HTMLButtonElement;
    expect(modeBtn).not.toBeNull();
    expect(container.querySelector('.fedRangeBar')).not.toBeNull();
    click(modeBtn);
    const viewMenuButtons = [...document.querySelectorAll('.viewMenu button')] as HTMLButtonElement[];
    expect(viewMenuButtons.map((b) => b.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining('按机器'), expect.stringContaining('按工作区'), expect.stringContaining('最近活跃的 Agent')])
    );
    expect(viewMenuButtons.find((b) => b.textContent?.includes('按机器'))?.getAttribute('aria-pressed')).toBe('true');
    click(viewMenuButtons.find((b) => b.textContent?.includes('按工作区')));
    await flushMicrotasks();
    expect(container.querySelector('.fedChatTree')).toBeNull();

    // Composer /chats/new target machine picker keeps plain-text draft and refreshes target machine.
    const refreshSpy = vi.fn(async () => undefined);
    function NewChatHarness() {
      const fed = useMockFederation(panorama, {
        activeScopeMachineId: 'mch_0',
        onSelectMachine: selectSpy,
        onNavigate: vi.fn()
      });
      const [draft, setDraft] = useState('这是一段需要保留的纯文本草稿');
      const [dir, setDir] = useState('/old/workdir');
      const appValue = makeBaseApp(fed, {
        section: 'chats',
        sidebar: true,
        mobile: false,
        chats: [],
        current: undefined,
        roles: [{ roleId: 'role_0', name: '架构师', description: '', runtimeConfigId: 'rc1', archived: false, resources: [] }],
        res: [],
        configs: [{ runtimeConfigId: 'rc1', runtimeId: 'rt1', model: { providerId: 'p', modelId: 'm1' } }],
        rt: [{ runtimeId: 'rt1', kind: 'codex', brand: { name: 'Codex' }, capabilities: { permissionModes: { constraints: {} } } }],
        seed: { machineId: 'mch_0' },
        visit: {},
        work: {},
        unread: [],
        running: '',
        pulse: 0,
        refresh: refreshSpy,
        refreshChats: vi.fn(async () => undefined),
        invalidate: vi.fn(),
        pop: vi.fn()
      });
      return (
        <ctx.Provider value={appValue}>
          <Composer
            data={{ records: [], inputs: [] }}
            draft={draft}
            write={setDraft}
            editDir={vi.fn()}
            attach={[]}
            setAttach={vi.fn()}
            dir={dir}
            setDir={setDir}
            reload={vi.fn()}
            bottom={false}
            jump={vi.fn()}
          />
        </ctx.Provider>
      );
    }

    render(<NewChatHarness />);
    await flushMicrotasks();
    const pickerBtn = container.querySelector('.fedTargetPickerBtn') as HTMLButtonElement;
    expect(pickerBtn).not.toBeNull();
    expect(pickerBtn.textContent).toContain('在 杭州 VPS');
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea.value).toBe('这是一段需要保留的纯文本草稿');
    click(pickerBtn);
    const options = [...document.querySelectorAll('.fedTargetPop .fedTargetOption')] as HTMLButtonElement[];
    expect(options.length).toBe(3);
    const researchOption = options.find((b) => b.textContent?.includes('研发工作站')) as HTMLButtonElement;
    expect(researchOption).not.toBeNull();
    click(researchOption);
    await flushMicrotasks();
    expect(selectSpy).toHaveBeenCalledWith('mch_1');
    expect(refreshSpy).toHaveBeenCalled();
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe(
      '这是一段需要保留的纯文本草稿'
    );
    expect(container.querySelector('.fedTargetPickerBtn')?.textContent).toContain('在 研发工作站');
    expect(container.textContent).toContain('选择工作目录');
  });
});

describe('H2 UNIFIED-MULTI-MACHINE ASSETS & SYSTEMS', () => {
  function makeAssetPanorama() {
    const machines = [
      makePanoramaMachine('mch_0', {
        label: '设计工位',
        hostname: 'design-box.local',
        isSelf: true,
        online: true,
        reachability: 'local',
        runtimesSummary: { totalCount: 2, availableCount: 2, issueCount: 0, updatableCount: 2 },
        counts: { runtimeUpdateCount: 2, runtimeIssueCount: 0, connectionIssueCount: 0 } as any,
        connectionsSummary: { mcpCount: 2, mcpIssueCount: 0, credentialCount: 2, memoryCount: 1, hasFullVisibility: true }
      }),
      makePanoramaMachine('mch_1', {
        label: '构建节点 07',
        hostname: 'gpu-node-07.internal',
        online: true,
        runtimesSummary: { totalCount: 2, availableCount: 1, issueCount: 1, updatableCount: 0 },
        counts: { runtimeUpdateCount: 0, runtimeIssueCount: 1, connectionIssueCount: 1 } as any,
        connectionsSummary: { mcpCount: 1, mcpIssueCount: 1, credentialCount: 1, memoryCount: 0, hasFullVisibility: true }
      }),
      makePanoramaMachine('mch_2', {
        label: '归档主机',
        hostname: 'archive-box.local',
        online: false,
        reachability: 'offline_snapshot',
        snapshotUpdatedAt: '2026-12-16T04:30:00.000Z',
        counts: { runtimeUpdateCount: null, runtimeIssueCount: 0, connectionIssueCount: null } as any
      }),
      makePanoramaMachine('mch_3', {
        label: '备用节点 03',
        hostname: 'spare-03.local',
        online: true
      }),
      makePanoramaMachine('mch_4', {
        label: '新接入节点 04',
        hostname: 'new-04.local',
        online: true
      }),
      makePanoramaMachine('mch_5', {
        label: '未知旧主机',
        hostname: 'legacy-05.local',
        online: false,
        reachability: 'unreachable_unknown'
      })
    ];
    const roleAssets: PanoramaRoleAsset[] = [
      {
        assetKey: 'role:ego-browser',
        name: 'ego-browser',
        description: '浏览器自动化',
        avatar: null,
        ephemeral: false,
        installedCount: 3,
        applicableCount: 6,
        unknownMachineIds: [],
        hasVariantDiff: true,
        activeSessionCount: 0,
        instances: [
          {
            machineId: 'mch_0',
            roleId: 'role_ego',
            name: 'ego-browser',
            definitionFingerprint: 'fp_ego_a',
            runtimeLabel: 'Codex',
            missingSkillCount: 0,
            activeSessionCount: 0,
            archived: false,
            isSnapshot: false,
            updatedAt: '2026-12-16T05:00:00.000Z'
          },
          {
            machineId: 'mch_1',
            roleId: 'role_ego_m1',
            name: 'ego-browser',
            definitionFingerprint: 'fp_ego_a',
            runtimeLabel: 'Codex',
            missingSkillCount: 0,
            activeSessionCount: 0,
            archived: false,
            isSnapshot: false,
            updatedAt: '2026-12-16T05:00:00.000Z'
          },
          {
            machineId: 'mch_3',
            roleId: 'role_ego_m3',
            name: 'ego-browser',
            definitionFingerprint: 'fp_ego_b',
            runtimeLabel: 'Codex',
            missingSkillCount: 1,
            activeSessionCount: 0,
            archived: false,
            isSnapshot: false,
            updatedAt: '2026-12-16T05:00:00.000Z'
          }
        ]
      },
      {
        assetKey: 'role:solo-role',
        name: 'solo-role',
        description: '单机角色',
        avatar: null,
        ephemeral: false,
        installedCount: 1,
        applicableCount: 6,
        unknownMachineIds: [],
        hasVariantDiff: false,
        activeSessionCount: 0,
        instances: [
          {
            machineId: 'mch_0',
            roleId: 'role_solo',
            name: 'solo-role',
            definitionFingerprint: 'fp_solo',
            runtimeLabel: null,
            missingSkillCount: 0,
            activeSessionCount: 0,
            archived: false,
            isSnapshot: false,
            updatedAt: '2026-12-16T05:00:00.000Z'
          }
        ]
      },
      {
        assetKey: 'role:unknown-role',
        name: 'unknown-role',
        description: '未知机器角色',
        avatar: null,
        ephemeral: false,
        installedCount: 2,
        applicableCount: 6,
        unknownMachineIds: ['mch_5'],
        hasVariantDiff: false,
        activeSessionCount: 0,
        instances: [
          {
            machineId: 'mch_0',
            roleId: 'role_unknown',
            name: 'unknown-role',
            definitionFingerprint: 'fp_unknown',
            runtimeLabel: null,
            missingSkillCount: 0,
            activeSessionCount: 0,
            archived: false,
            isSnapshot: false,
            updatedAt: '2026-12-16T05:00:00.000Z'
          },
          {
            machineId: 'mch_1',
            roleId: 'role_unknown_m1',
            name: 'unknown-role',
            definitionFingerprint: 'fp_unknown',
            runtimeLabel: null,
            missingSkillCount: 0,
            activeSessionCount: 0,
            archived: false,
            isSnapshot: false,
            updatedAt: '2026-12-16T05:00:00.000Z'
          }
        ]
      }
    ];
    const skillAssets: PanoramaSkillAsset[] = [
      {
        assetKey: 'skill:tdd',
        skillSlug: 'tdd',
        name: 'tdd',
        description: '测试驱动',
        installedCount: 2,
        applicableCount: 6,
        unknownMachineIds: [],
        hasVariantDiff: false,
        instances: [
          {
            machineId: 'mch_0',
            resourceId: 'res_tdd_m0',
            name: 'tdd',
            skillSlug: 'tdd',
            packageHash: 'hash_tdd',
            sourceKind: 'local',
            enabled: true,
            distributable: true,
            archived: false,
            isSnapshot: false,
            updatedAt: '2026-12-16T05:00:00.000Z'
          },
          {
            machineId: 'mch_1',
            resourceId: 'res_tdd_m1',
            name: 'tdd',
            skillSlug: 'tdd',
            packageHash: 'hash_tdd',
            sourceKind: 'local',
            enabled: false,
            distributable: true,
            archived: false,
            isSnapshot: false,
            updatedAt: '2026-12-16T05:00:00.000Z'
          }
        ]
      },
      {
        assetKey: 'skill:diff-skill',
        skillSlug: 'diff-skill',
        name: 'diff-skill',
        description: '有差异技能',
        installedCount: 3,
        applicableCount: 6,
        unknownMachineIds: [],
        hasVariantDiff: true,
        instances: [
          {
            machineId: 'mch_0',
            resourceId: 'res_diff_m0',
            name: 'diff-skill',
            skillSlug: 'diff-skill',
            packageHash: 'h1',
            sourceKind: 'local',
            enabled: true,
            distributable: true,
            archived: false,
            isSnapshot: false,
            updatedAt: '2026-12-16T05:00:00.000Z'
          },
          {
            machineId: 'mch_1',
            resourceId: 'res_diff_m1',
            name: 'diff-skill',
            skillSlug: 'diff-skill',
            packageHash: 'h2',
            sourceKind: 'local',
            enabled: true,
            distributable: true,
            archived: false,
            isSnapshot: false,
            updatedAt: '2026-12-16T05:00:00.000Z'
          },
          {
            machineId: 'mch_3',
            resourceId: 'res_diff_m3',
            name: 'diff-skill',
            skillSlug: 'diff-skill',
            packageHash: 'h1',
            sourceKind: 'local',
            enabled: true,
            distributable: true,
            archived: false,
            isSnapshot: false,
            updatedAt: '2026-12-16T05:00:00.000Z'
          }
        ]
      },
      {
        assetKey: 'skill:snap-skill',
        skillSlug: 'snap-skill',
        name: 'snap-skill',
        description: '仅快照技能',
        installedCount: 1,
        applicableCount: 6,
        unknownMachineIds: ['mch_5'],
        hasVariantDiff: true,
        instances: [
          {
            machineId: 'mch_0',
            resourceId: 'res_snap_m0',
            name: 'snap-skill',
            skillSlug: 'snap-skill',
            packageHash: 'h_snap',
            sourceKind: 'local',
            enabled: true,
            distributable: true,
            archived: false,
            isSnapshot: false,
            updatedAt: '2026-12-16T05:00:00.000Z'
          }
        ]
      }
    ];
    return makePanorama(machines, { roleAssets, skillAssets });
  }

  it('H2-ASSET-01: /roles logical asset shelf uses one row per asset + 64px K/D badges, AssetInstanceBar dirty guard and create_only/overwrite_confirmed distribution receipts', async () => {
    const panorama = makeAssetPanorama();
    const openSpy = vi.fn();
    const distributeSpy = vi.fn(async (input: any) => ({
      sourceFingerprint: 'fp_ego_a',
      results: input.toMachineIds.map((id: string) =>
        id === 'mch_3'
          ? {
              machineId: id,
              status: 'updated',
              targetObjectId: 'role_ego_m3',
              warnings: ['已补齐缺失绑定技能 1 项']
            }
          : { machineId: id, status: 'installed', targetObjectId: 'role_new' }
      )
    }));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('auth-status')) return jsonResponse({ ok: true, data: { models: [] } });
        return jsonResponse({ ok: true, data: [] });
      })
    );

    function RolesHarness() {
      const fed = useMockFederation(panorama, {
        activeScopeMachineId: 'mch_0',
        onOpenScopedTarget: openSpy,
        onNavigate: vi.fn(),
        onDistribute: distributeSpy
      });
      const appValue = makeBaseApp(fed, {
        section: 'roles',
        key: 'role_ego',
        roles: [
          {
            roleId: 'role_ego',
            name: 'ego-browser',
            description: '浏览器自动化',
            instructions: '测试指令',
            runtimeConfigId: 'rc1',
            revision: 1,
            archived: false,
            runnable: true,
            model: { providerId: 'p', modelId: 'm1' },
            resources: []
          },
          {
            roleId: 'role_solo',
            name: 'solo-role',
            description: '单机角色',
            instructions: 'x',
            runtimeConfigId: 'rc1',
            revision: 1,
            archived: false,
            resources: []
          }
        ],
        res: [],
        configs: [{ runtimeConfigId: 'rc1', runtimeId: 'rt1', model: { providerId: 'p', modelId: 'm1' } }],
        rt: [
          {
            runtimeId: 'rt1',
            kind: 'codex',
            brand: { name: 'Codex' },
            capabilities: { permissionModes: { constraints: {} } }
          }
        ],
        prefs: {},
        keys: [],
        apps: [],
        seed: {},
        pulse: 0,
        visit: {},
        refresh: vi.fn(async () => undefined),
        fresh: vi.fn(),
        pop: vi.fn(),
        close: vi.fn(),
        command: vi.fn()
      });
      return (
        <ctx.Provider value={appValue}>
          <Studio />
        </ctx.Provider>
      );
    }

    render(<RolesHarness />);
    await flushMicrotasks();

    const rows = [...container.querySelectorAll('.shelfList .fedAssetRow')];
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.querySelector('.fedAssetBadge')?.textContent)).toEqual([
      '3/6 !',
      '单机',
      '2台 ?'
    ]);
    for (const row of rows) {
      expect(row.querySelector('.fedAssetSlot')).not.toBeNull();
    }
    expect(container.querySelector('.shelfList .fedMachineGroup')).toBeNull();
    expect(container.querySelector('.shelfList .fedAssetRow .branchGroup')).toBeNull();
    expect(container.querySelector('.fedRangeBar .fedRangeQuick')?.textContent).toBe('多机共有');

    // Right detail top bar: current instance dropdown + installed ratio + distribute button.
    const bar = container.querySelector('.fedAssetInstanceBar')!;
    expect(bar).not.toBeNull();
    expect(bar.querySelector('.fedAssetInstanceBtn')?.textContent).toContain('设计工位');
    expect(bar.textContent).toContain('已装');
    expect(bar.textContent).toContain('3/6');
    expect(bar.querySelector('.fedAssetDistributeBtn')?.textContent).toContain('分发');

    // Unsaved draft protection before switching instance machine.
    const nameInput = container.querySelector('input[placeholder="智能体名称"]') as HTMLInputElement;
    expect(nameInput).not.toBeNull();
    setInputValue(nameInput, 'ego-browser 未保存修改');
    await flushMicrotasks();
    click(container.querySelector('.fedAssetInstanceBtn'));
    const options = [...document.querySelectorAll('.fedMachinePopup .fedInstanceOption')] as HTMLButtonElement[];
    expect(options.length).toBe(3);
    const targetOption = options.find((b) => b.textContent?.includes('构建节点 07')) as HTMLButtonElement;
    click(targetOption);
    const prompt = container.querySelector('.fedInstanceDirtyPrompt');
    expect(prompt).not.toBeNull();
    expect(prompt?.textContent).toContain('未保存修改');
    expect(openSpy).not.toHaveBeenCalled();
    click([...prompt!.querySelectorAll('button')].find((b) => b.textContent?.includes('取消')));
    expect(container.querySelector('.fedInstanceDirtyPrompt')).toBeNull();
    expect(openSpy).not.toHaveBeenCalled();

    click(container.querySelector('.fedAssetInstanceBtn'));
    const optionsAgain = [...document.querySelectorAll('.fedMachinePopup .fedInstanceOption')] as HTMLButtonElement[];
    click(optionsAgain.find((b) => b.textContent?.includes('构建节点 07')));
    const promptAgain = container.querySelector('.fedInstanceDirtyPrompt')!;
    click(
      [...promptAgain.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('放弃修改并切换')
      )
    );
    expect(openSpy).toHaveBeenCalledWith('mch_1', 'roles/role_ego_m1', undefined);

    // Distribution popover: sections, select all missing, create_only, then explicit overwrite_confirmed.
    click(container.querySelector('.fedAssetDistributeBtn'));
    await flushMicrotasks();
    const pop = document.querySelector('.fedDistPop') as HTMLElement;
    expect(pop).not.toBeNull();
    expect(pop.textContent).toContain('在线未装 (1)');
    expect(pop.textContent).toContain('内容有差异 (1)');
    expect(pop.textContent).toContain('已一致 (1)');
    expect(pop.textContent).toContain('离线或不可写 (2)');
    expect(pop.textContent).toContain('设计工位');

    const selectAllMissing = [...pop.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('选择全部在线未装 (1)')
    ) as HTMLButtonElement;
    expect(selectAllMissing).not.toBeNull();
    // Default mode is create_only: missing target only.
    const diffCheckboxBefore = pop.querySelector(
      '.fedDistTargetRow[data-machine-id="mch_3"] input[type="checkbox"]'
    ) as HTMLInputElement;
    expect(diffCheckboxBefore.checked).toBe(false);
    click(selectAllMissing);
    expect(pop.textContent).toContain('仅补缺失（不覆盖）');
    click(
      [...pop.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('分发给已选 (1) 台')
      ) as HTMLButtonElement
    );
    await flushMicrotasks();
    expect(distributeSpy).toHaveBeenCalledTimes(1);
    // The current instance was explicitly switched to mch_1 above, so it is the distribution source.
    expect(distributeSpy.mock.calls[0][0]).toEqual({
      fromMachineId: 'mch_1',
      toMachineIds: ['mch_4'],
      kind: 'role',
      sourceId: 'role_ego_m1',
      expectedFingerprint: 'fp_ego_a',
      mode: 'create_only',
      includeBoundSkills: true
    });
    expect(pop.querySelector('.fedDistReceipts')?.textContent).toContain('已安装');

    // Select differing target and explicitly confirm overwrite -> overwrite_confirmed.
    const diffRow = pop.querySelector('.fedDistTargetRow[data-machine-id="mch_3"]') as HTMLElement;
    const diffCheckbox = diffRow.querySelector('input[type="checkbox"]') as HTMLInputElement;
    click(diffCheckbox);
    const overwriteCheckbox = [...diffRow.querySelectorAll('input[type="checkbox"]')][1] as HTMLInputElement;
    expect(overwriteCheckbox).not.toBeUndefined();
    expect(pop.textContent).toContain('仅补缺失（不覆盖）');
    click(overwriteCheckbox);
    expect(pop.textContent).toContain('确认覆盖差异');
    click(
      [...pop.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('分发给已选 (2) 台')
      ) as HTMLButtonElement
    );
    await flushMicrotasks();
    expect(distributeSpy).toHaveBeenCalledTimes(2);
    expect(distributeSpy.mock.calls[1][0].mode).toBe('overwrite_confirmed');
    expect(distributeSpy.mock.calls[1][0].toMachineIds).toEqual(['mch_3', 'mch_4']);
    expect(pop.querySelector('.fedDistReceipts')?.textContent).toContain('已更新');
    expect(pop.querySelector('.fedDistReceipts')?.textContent).toContain('已补齐缺失绑定技能 1 项');
  });

  it('H2-ASSET-02: /skills logical shelf renders K/D, K/D ! and unknown badges without machine subtrees', async () => {
    const panorama = makeAssetPanorama();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/package')) {
          return jsonResponse({
            ok: true,
            data: { files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# tdd' }] }
          });
        }
        return jsonResponse({ ok: true, data: [] });
      })
    );
    function SkillsHarness() {
      const fed = useMockFederation(panorama, {
        activeScopeMachineId: 'mch_0',
        onOpenScopedTarget: vi.fn(),
        onDistribute: vi.fn(async () => ({ sourceFingerprint: 'hash_tdd', results: [] }))
      });
      const appValue = makeBaseApp(fed, {
        section: 'skills',
        key: 'res_tdd_m0',
        roles: [],
        res: [
          {
            resourceId: 'res_tdd_m0',
            kind: 'skill',
            name: 'tdd',
            description: '测试驱动',
            revision: 1,
            archived: false,
            configuration: { slug: 'tdd', sources: ['local'] },
            package: { sha256: 'hash_tdd', files: [{ path: 'SKILL.md' }], totalBytes: 16 },
            ownership: { kind: 'shared' },
            updatedAt: '2026-12-16T05:00:00.000Z'
          }
        ],
        configs: [],
        rt: [],
        prefs: {},
        keys: [],
        apps: [],
        seed: {},
        pulse: 0,
        visit: {},
        refresh: vi.fn(async () => undefined),
        fresh: vi.fn(),
        pop: vi.fn(),
        close: vi.fn(),
        command: vi.fn()
      });
      return (
        <ctx.Provider value={appValue}>
          <Studio />
        </ctx.Provider>
      );
    }
    render(<SkillsHarness />);
    await flushMicrotasks();
    const rows = [...container.querySelectorAll('.shelfList .fedAssetRow')];
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.querySelector('.fedAssetBadge')?.textContent)).toEqual([
      '2/6',
      '3/6 !',
      '1台 !'
    ]);
    expect(container.querySelector('.shelfList .fedMachineGroup')).toBeNull();
    expect(container.querySelector('.fedRangeBar .fedRangeQuick')?.textContent).toBe('多机共有');
    expect(container.querySelector('.fedAssetInstanceBar .fedAssetInstanceBtn')?.textContent).toContain('设计工位');
    expect(container.querySelector('.fedAssetInstanceBar')?.textContent).toContain('已装');

    click(container.querySelector('.fedAssetInstanceBar .fedAssetDistributeBtn'));
    await flushMicrotasks();
    const skillPop = document.querySelector('.fedDistPop') as HTMLElement;
    expect(skillPop).not.toBeNull();
    expect(skillPop.textContent).toContain('分发 技能');
    expect(skillPop.textContent).toContain('tdd');
    expect(skillPop.textContent).toContain('设计工位');
    click([...skillPop.querySelectorAll('button')].find((b) => b.textContent?.includes('关闭')));
    expect(document.querySelector('.fedDistPop')).toBeNull();
  });

  it('H2-ASSET-03: MachineFederationModal inline display name/alias editing persists to local browser fallback with explicit label', async () => {
    const status = makeSampleStatus();
    const panorama = makePanorama(
      status.machines.map((m) =>
        makePanoramaMachine(m.machineId, {
          label: m.label,
          hostname: m.hostname,
          alias: null,
          isSelf: m.isSelf,
          online: m.online,
          snapshotUpdatedAt: m.snapshotUpdatedAt ?? null,
          reachability: m.isSelf ? 'local' : m.online ? 'online' : 'offline_snapshot'
        })
      )
    );
    const updateSpy = vi.fn(async () => ({ persisted: 'local_browser' as const }));
    function ModalHarness() {
      const fed = useMockFederation(panorama, {
        activeScopeMachineId: 'mch_vps',
        onUpdateMachineDisplay: updateSpy,
        status
      });
      const appValue = makeBaseApp(fed, {
        section: 'chats',
        mobile: false,
        refresh: vi.fn(),
        close: vi.fn(),
        pop: vi.fn()
      });
      return (
        <ctx.Provider value={appValue}>
          <MachineFederationModal initialTab={0} />
        </ctx.Provider>
      );
    }
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ok: true, data: {} })));
    render(<ModalHarness />);
    await flushMicrotasks();
    const macRow = [...document.querySelectorAll('.fedMachineRow')].find((el) =>
      el.textContent?.includes('MacBook Air')
    ) as HTMLElement;
    expect(macRow).not.toBeNull();
    const editBtn = [...macRow.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('编辑名称')
    ) as HTMLButtonElement;
    click(editBtn);
    const labelInput = macRow.querySelector('input') as HTMLInputElement;
    const aliasInput = macRow.querySelectorAll('input')[1] as HTMLInputElement;
    setInputValue(labelInput, '移动办公本');
    setInputValue(aliasInput, '办公');
    const saveBtn = [...macRow.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('保存显示名称')
    ) as HTMLButtonElement;
    click(saveBtn);
    await flushMicrotasks();
    expect(updateSpy).toHaveBeenCalledWith('mch_mac', { label: '移动办公本', alias: '办公' });
    expect(macRow.textContent).toContain('仅当前浏览器');
  });

  it('H2-SYS-01: /runtimes and /connections use searchable vertical machine lists with filters and single-machine detail', async () => {
    const panorama = makeAssetPanorama();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('usage?')) {
          return jsonResponse({
            ok: true,
            data: {
              totals: {
                sessions: 0,
                requests: 0,
                succeeded: 0,
                failed: 0,
                totalTokens: 0,
                inputTokens: 0,
                outputTokens: 0,
                cacheReadTokens: 0,
                cacheHitRate: null,
                costUsd: 0,
                cacheSavingsUsd: 0,
                unpricedRequests: 0
              },
              availableProviders: [],
              byModel: [],
              byProvider: [],
              byRuntimeKind: [],
              byRole: [],
              series: []
            }
          });
        }
        return jsonResponse({ ok: true, data: { items: [], jobs: [] } });
      })
    );
    vi.stubGlobal('EventSource', class extends EventTarget { close() {} });
    const selectSpy = vi.fn();
    const mobSpy = vi.fn();

    function RuntimeHarness({ mobile = false }: { mobile?: boolean }) {
      const fed = useMockFederation(panorama, {
        activeScopeMachineId: 'mch_0',
        onSelectMachine: selectSpy
      });
      const appValue = makeBaseApp(fed, {
        section: 'runtimes',
        key: 'runtimes',
        mobile,
        mob: mobSpy,
        rt: [
          {
            runtimeId: 'rt_a',
            kind: 'codex',
            brand: { name: 'Codex', icons: {} },
            version: '1.0.0',
            executablePath: '/bin/codex',
            capabilities: { permissionModes: { constraints: {} } }
          }
        ],
        roles: [],
        configs: [],
        rtPrefs: {},
        prefs: {},
        dark: false,
        keys: [],
        res: [],
        apps: [],
        seed: {},
        pulse: 0,
        visit: {},
        go: vi.fn(),
        pop: vi.fn(),
        refresh: vi.fn(async () => undefined),
        fresh: vi.fn(),
        close: vi.fn(),
        command: vi.fn()
      });
      return (
        <ctx.Provider value={appValue}>
          <Runtime />
        </ctx.Provider>
      );
    }

    render(<RuntimeHarness />);
    await flushMicrotasks();
    expect(container.querySelector('.fedSysMachinePanel')).not.toBeNull();
    expect(container.querySelectorAll('.fedSysMachineRow')).toHaveLength(6);
    expect(container.querySelector('.fedSysMachinePanel')?.textContent).toContain('异常 1 台 · 可更新 1 台');
    const rowsText = [...container.querySelectorAll('.fedSysMachineRow')].map((r) => r.textContent || '');
    expect(rowsText[0]).toContain('更新 2');
    expect(rowsText[1]).toContain('异常 1');
    expect(rowsText[2]).toContain('快照');

    const searchInput = container.querySelector('.fedSysSearch input') as HTMLInputElement;
    setInputValue(searchInput, '归档');
    await flushMicrotasks();
    expect(container.querySelectorAll('.fedSysMachineRow')).toHaveLength(1);
    expect(container.querySelector('.fedSysMachineRow')?.textContent).toContain('归档主机');
    setInputValue(searchInput, '');
    await flushMicrotasks();
    expect(container.querySelectorAll('.fedSysMachineRow')).toHaveLength(6);

    const filterBtn = (text: string) =>
      [...container.querySelectorAll('.fedSysFilterBtn')].find((b) =>
        b.textContent?.includes(text)
      ) as HTMLButtonElement;
    click(filterBtn('仅异常'));
    expect(container.querySelectorAll('.fedSysMachineRow')).toHaveLength(1);
    expect(container.querySelector('.fedSysMachineRow')?.textContent).toContain('构建节点 07');
    click(filterBtn('仅异常'));
    click(filterBtn('可更新'));
    expect(container.querySelectorAll('.fedSysMachineRow')).toHaveLength(1);
    expect(container.querySelector('.fedSysMachineRow')?.textContent).toContain('设计工位');
    click(filterBtn('可更新'));

    click(container.querySelector('.fedSysMachineRow[data-machine-id="mch_1"]'));
    await flushMicrotasks();
    expect(selectSpy).toHaveBeenCalledWith('mch_1');
    expect(container.querySelector('.fedSystemsDetailHead')?.textContent).toContain('构建节点 07');
    expect(container.querySelector('.runtimeTitle')?.textContent).toContain('构建节点 07');
    expect(container.querySelector('.fedRuntimeBrandRow')?.textContent).toContain('Codex');

    click(container.querySelector('.fedSysMachineRow[data-machine-id="mch_0"]'));
    await flushMicrotasks();
    expect(selectSpy).toHaveBeenLastCalledWith(null);

    // Mobile back button reopens the machine list drawer.
    render(<RuntimeHarness key="runtime-mobile" mobile />);
    await flushMicrotasks();
    const backBtn = container.querySelector('.fedMobileBackBtn') as HTMLButtonElement;
    expect(backBtn).not.toBeNull();
    expect(backBtn.textContent).toContain('返回机器列表');
    click(backBtn);
    expect(mobSpy).toHaveBeenCalledWith(true);

    // /connections vertical machine selector + single-machine connection detail.
    function ConnectionsHarness() {
      const fed = useMockFederation(panorama, {
        activeScopeMachineId: 'mch_0',
        onSelectMachine: selectSpy
      });
      const appValue = makeBaseApp(fed, {
        section: 'connections',
        key: 'connections',
        mobile: false,
        mob: vi.fn(),
        keys: [],
        mem: [],
        res: [
          {
            resourceId: 'mcp_1',
            kind: 'mcp',
            name: 'github',
            description: '代码托管',
            revision: 1,
            archived: false,
            package: { transport: 'stdio' }
          }
        ],
        roles: [],
        configs: [],
        rt: [],
        prefs: {},
        dark: false,
        apps: [],
        seed: {},
        pulse: 0,
        visit: {},
        go: vi.fn(),
        pop: vi.fn(),
        refresh: vi.fn(async () => undefined),
        fresh: vi.fn(),
        close: vi.fn(),
        command: vi.fn()
      });
      return (
        <ctx.Provider value={appValue}>
          <Connections />
        </ctx.Provider>
      );
    }
    render(<ConnectionsHarness />);
    await flushMicrotasks();
    expect(container.querySelector('.fedSysMachinePanel')).not.toBeNull();
    expect(container.querySelectorAll('.fedSysMachineRow')).toHaveLength(6);
    expect(container.querySelector('.fedSystemsDetailHead')?.textContent).toContain('设计工位');
    expect(container.querySelector('.fedConnCompactTypes')).not.toBeNull();
    click(container.querySelector('.fedSysMachineRow[data-machine-id="mch_1"]'));
    await flushMicrotasks();
    expect(selectSpy).toHaveBeenLastCalledWith('mch_1');
    expect(container.querySelector('.fedSystemsDetailHead')?.textContent).toContain('构建节点 07');
    click(
      [...container.querySelectorAll('.fedSysFilterBtn')].find((b) => b.textContent?.includes('仅异常'))
    );
    expect(container.querySelectorAll('.fedSysMachineRow')).toHaveLength(1);
    expect(container.querySelector('.fedSysMachineRow')?.textContent).toContain('构建节点 07');
  });

  it('H2-PAN-404: GET /api/federation/panorama 404 silently degrades to status+db fallback with zero console.error/Toast and no repeat probing', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const status = makeSampleStatus();
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/federation/status') return jsonResponse({ ok: true, data: status });
      if (url === '/api/federation/panorama') return jsonResponse({ error: 'not_found' }, 404);
      return jsonResponse({ ok: true, data: [] });
    });
    vi.stubGlobal('fetch', fetchMock);

    let latestFed!: FederationController;
    function FallbackHarness() {
      const fed = useFederation({
        authenticated: true,
        pop: vi.fn(),
        fallbackDb: {
          chats: [
            {
              chatId: 'chat_local',
              title: '本机对话',
              directory: '/srv/sidera',
              status: 'active',
              updatedAt: '2026-12-16T05:00:00.000Z'
            }
          ],
          roles: [
            {
              roleId: 'role_local',
              name: '本地架构师',
              description: 'desc',
              archived: false,
              revision: 1,
              runtimeConfigId: 'rc_local'
            }
          ],
          res: [
            {
              resourceId: 'res_local',
              kind: 'skill',
              name: 'local-skill',
              description: 'skill',
              archived: false,
              revision: 1,
              configuration: { slug: 'local-skill' }
            }
          ],
          rt: [],
          configs: [],
          keys: [],
          mem: [],
          summaries: []
        }
      });
      latestFed = fed;
      const appValue = makeBaseApp(fed, {
        section: 'chats',
        roles: [],
        res: [],
        configs: [],
        rt: [],
        seed: {},
        pulse: 0,
        refresh: vi.fn(),
        fresh: vi.fn(),
        pop: vi.fn(),
        close: vi.fn(),
        go: vi.fn()
      });
      return (
        <ctx.Provider value={appValue}>
          <span data-testid="pano-source">{fed.panoramaSource}</span>
          <MachineRangeFilter section="chats" />
          {fed.panorama?.roleAssets[0] && (
            <AssetDistributionBadge asset={fed.panorama.roleAssets[0]} kind="role" />
          )}
        </ctx.Provider>
      );
    }

    render(<FallbackHarness />);
    await flushMicrotasks();
    await flushMicrotasks();

    expect(latestFed.supported).toBe(true);
    expect(latestFed.panoramaSource).toBe('fallback');
    expect(latestFed.panoramaSupported).toBe(false);
    expect(latestFed.panorama?.isFederated).toBe(true);
    expect(latestFed.panorama?.machines).toHaveLength(3);
    expect(latestFed.panorama?.roleAssets[0]?.name).toBe('本地架构师');
    expect(latestFed.panorama?.roleAssets[0]?.unknownMachineIds).toHaveLength(2);
    expect(latestFed.panorama?.skillAssets[0]?.name).toBe('local-skill');
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
    expect(container.querySelector('[data-testid="pano-source"]')?.textContent).toBe('fallback');
    expect(container.querySelector('.fedRangeTrigger')?.textContent).toContain('机器: 全部 (3)');
    expect(container.querySelector('.fedAssetBadge')?.textContent).toBe('1台 ?');
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/federation/panorama')).toHaveLength(1);
  });

  it('H2-STATIC: new PanoramaWidgets and CSS respect zero native select / window dialogs / transition-all / external assets', () => {
    const widgets = readFileSync(join(FED_ROOT, 'PanoramaWidgets.tsx'), 'utf8');
    const css = readFileSync(join(FED_ROOT, 'federation.css'), 'utf8');
    const sources = [widgets];
    for (const content of sources) {
      expect(content).not.toMatch(/<select[\s>]/i);
      expect(content).not.toMatch(/(?<![.\w$])(?:window\.|globalThis\.|self\.)?(?:confirm|alert|prompt)\s*\(/);
      expect(content).not.toMatch(/transition\s*:\s*all\b/i);
      expect(content).not.toMatch(/\/Users\/aitejiu/i);
      expect(content).not.toMatch(/<(?:script|img)\b[^>]*src\s*=\s*["']https?:\/\//i);
    }
    expect(css).not.toMatch(/https?:\/\//);
    expect(css).toMatch(/\.fedRangeBar\s*\{/);
    expect(css).toMatch(/max-width:\s*820px/);
  });
});
