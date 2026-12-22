// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, type AtRule, type Declaration, type Rule } from 'postcss';
import { act, useRef, useState, type ReactNode } from 'react';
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
  ProjectNav: ({ path }: { path?: string }) => (
    <button type="button" className="projectNav" title={path}>
      任务空间
    </button>
  ),
  TaskSpace: () => null
}));

vi.mock('../panels/task-space/Sharing', () => ({
  ShareTrigger: () => null,
  ShareCard: () => null,
  openShare: vi.fn()
}));

import { Chat } from '../panels/chats/Chat';
import { ContextHost } from '../shared/ContextMenu';
import {
  ConfirmHost,
  api,
  apiUrl,
  ctx,
  runtimeEvents,
  setActiveMachineScope
} from '../shared/core';
import { Shelf, Switcher } from '../shell/Navigation';
import {
  useFederation,
  type FederationController,
  type FederationStatus
} from '../shared/federation-context';
import {
  MachineFederationModal,
  MachineRailButton,
  OfflineSnapshotBanner
} from '../panels/federation/MachineModal';
import {
  computeMachineDisplayMap,
  buildSyntheticAssetForLocalItem,
  MachineRangeFilter,
  MachineChatGroups,
  TargetMachinePicker,
  AssetDistributionBadge,
  AssetInstanceBar,
  AssetDistributePopover,
  SystemsMachineList
} from '../shared/panorama-widgets';
import { App } from '../main';
import type {
  FederationPanorama,
  PanoramaMachine,
  PanoramaRoleAsset,
  PanoramaSkillAsset
} from '../shared/federation-context';
import { Studio } from '../shell/StudioRouter';
import { Runtime } from '../panels/runtimes/RuntimesPanel';
import { Connections } from '../panels/connections/ConnectionsPanel';
import { useUpdates } from '../panels/runtimes/Updates';
import { Composer } from '../panels/chats/Composer';

const UI_ROOT = join(import.meta.dirname, '..', '..');
const FED_ROOT = join(UI_ROOT, 'src', 'panels', 'federation');
const SHARED_ROOT = join(UI_ROOT, 'src', 'shared');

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
    resetMachineDisplayName: vi.fn(async () => undefined),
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
    displayMap: opts.displayMap ?? displayMap,
    localDisplayPrefs: opts.localDisplayPrefs ?? {},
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
    clearMachineDisplayPref: opts.onClearMachineDisplayPref ?? vi.fn(async () => undefined),
    resetMachineDisplayName: opts.onResetMachineDisplayName ?? vi.fn(async () => undefined)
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
      'src/shared/federation-context.tsx',
      'src/panels/federation/MachineModal.tsx',
      'src/panels/federation/federation.css',
      'src/shared/core.tsx',
      'src/main.tsx',
      'src/shell/Navigation.tsx',
      'src/panels/chats/Chat.tsx',
      'src/panels/chats/Composer.tsx',
      'src/panels/chats/Drawer.tsx',
      'src/panels/chats/workspace-terminal/Surface.tsx'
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
          'src/panels/chats/Chat.tsx',
          'src/panels/chats/Composer.tsx',
          'src/panels/chats/Drawer.tsx',
          'src/panels/chats/workspace-terminal/Surface.tsx'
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

    const source = readFileSync(join(SHARED_ROOT, 'panorama-widgets.tsx'), 'utf8');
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

    // Expand project machine, click 任务空间 nav row and project + (inherits machine).
    click(container.querySelector('.fedMachineGroup[data-machine-id="mch_2"] .fedMachineGroupHead'));
    const m2 = container.querySelector('.fedMachineGroup[data-machine-id="mch_2"]') as HTMLElement;
    const spaceBtn = m2.querySelector('.fedProjectNav') as HTMLButtonElement;
    expect(spaceBtn).not.toBeNull();
    expect(spaceBtn.textContent).toContain('任务空间');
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

  it('H2-CHAT-01b: project headers fold independently, 任务空间 nav sits in .fedProjectBody below the row, summaries/fallback badges, localStorage fold, no 4-chat truncation and archived filtering', async () => {
    const mkChat = (chatId: string, title: string, directory: string, extra: Record<string, any> = {}) => ({
      chatId,
      title,
      roleId: null,
      directory,
      topic: null,
      subtopic: null,
      branch: null,
      repoRoot: directory,
      isWorktree: false,
      pinnedAt: null,
      status: extra.status ?? 'active',
      runState: null,
      isRunning: false,
      needsAttention: false,
      updatedAt: extra.updatedAt ?? '2026-12-16T05:00:00.000Z'
    });
    const machines = [
      makePanoramaMachine('mch_0', {
        label: '本机',
        isSelf: true,
        online: true,
        reachability: 'local',
        projects: [
          { projectKey: '/srv/alpha', directory: '/srv/alpha', displayName: 'alpha', activeDemandCount: 1, needsMeCount: 2, updatedAt: null },
          { projectKey: '/srv/beta', directory: '/srv/beta', displayName: 'beta', activeDemandCount: 4, needsMeCount: 1, updatedAt: null }
        ],
        chats: [
          mkChat('a1', 'A 一', '/srv/alpha'),
          mkChat('a2', 'A 二', '/srv/alpha'),
          mkChat('a_arch', 'A 归档', '/srv/alpha', { status: 'archived' }),
          mkChat('b1', 'B 一', '/srv/beta'),
          mkChat('b2', 'B 二', '/srv/beta'),
          mkChat('b3', 'B 三', '/srv/beta')
        ]
      }),
      makePanoramaMachine('mch_1', {
        label: '远端',
        online: true,
        projects: [
          { projectKey: '/srv/gamma', directory: '/srv/gamma', displayName: 'gamma', activeDemandCount: 3, needsMeCount: 1, updatedAt: null }
        ],
        chats: [mkChat('g1', 'G 一', '/srv/gamma')]
      })
    ];
    const panorama = makePanorama(machines);
    const openSpy = vi.fn();
    const mobSpy = vi.fn();

    function ProjectHarness({ pano, archived = false }: { pano: FederationPanorama; archived?: boolean }) {
      const fed = useMockFederation(pano, {
        activeScopeMachineId: 'mch_0',
        onOpenScopedTarget: openSpy,
        onNavigate: vi.fn()
      });
      const appValue = makeBaseApp(fed, {
        section: 'chats',
        mobile: false,
        project: '/srv/alpha',
        summaries: [
          { projectKey: '/srv/alpha', needsMe: 7, inProgress: 2, total: 9 },
          { projectKey: '/srv/gamma', needsMe: 99, inProgress: 88, total: 77 }
        ],
        chats: [],
        roles: [],
        res: [],
        configs: [],
        rt: [],
        seed: {},
        work: {},
        unread: [],
        pulse: 0,
        refresh: vi.fn(),
        fresh: vi.fn(),
        pop: vi.fn(),
        close: vi.fn(),
        go: vi.fn(),
        mob: mobSpy
      });
      return (
        <ctx.Provider value={appValue}>
          <MachineChatGroups archived={archived} />
        </ctx.Provider>
      );
    }

    localStorage.clear();
    render(<ProjectHarness pano={panorama} />);
    await flushMicrotasks();

    const group0 = container.querySelector('.fedMachineGroup[data-machine-id="mch_0"]') as HTMLElement;
    expect(group0).not.toBeNull();
    const projectEls = [...group0.querySelectorAll('.fedMachineProject')] as HTMLElement[];
    expect(projectEls).toHaveLength(2);
    const alphaRow = projectEls[0]!.querySelector('.fedMachineProjectRow') as HTMLElement;
    const betaRow = projectEls[1]!.querySelector('.fedMachineProjectRow') as HTMLElement;

    // Project title row: fold toggle + add button only, no inline 需求空间/任务空间 text button.
    expect([...alphaRow.querySelectorAll('button')].map((b) => b.className)).toEqual([
      'fedProjectNameBtn grow',
      'fedProjectAddBtn'
    ]);
    expect(alphaRow.textContent).not.toContain('需求空间');
    expect(alphaRow.textContent).not.toContain('任务空间');
    expect(alphaRow.querySelector('.fedProjectCount')?.textContent).toBe('2');
    expect(alphaRow.querySelector('.fedProjectNeed')).toBeNull();
    const alphaNameBtn = () => projectEls[0]!.querySelector('.fedProjectNameBtn') as HTMLButtonElement;
    expect(alphaNameBtn().getAttribute('aria-expanded')).toBe('true');
    expect(alphaNameBtn().querySelector('svg')).not.toBeNull();
    expect(alphaNameBtn().textContent).toContain('alpha');

    // Independent full-width 任务空间 row below the title row (sibling body, not child of row).
    const alphaBody = projectEls[0]!.querySelector('.fedProjectBody') as HTMLElement;
    expect(alphaBody).not.toBeNull();
    expect(alphaBody.contains(alphaRow)).toBe(false);
    const alphaNav = alphaBody.querySelector(':scope > .projectNav.fedProjectNav') as HTMLButtonElement;
    expect(alphaNav).not.toBeNull();
    expect(alphaRow.contains(alphaNav)).toBe(false);
    expect(Boolean(alphaRow.compareDocumentPosition(alphaNav) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(alphaNav.getAttribute('aria-pressed')).toBe('true');
    expect(alphaNav.getAttribute('aria-label')).toBe('打开 alpha 任务空间');
    expect(alphaNav.textContent).toContain('任务空间');
    expect(alphaNav.querySelector('small.attn')?.textContent).toBe('7 待处理');
    expect(alphaNav.querySelector('small[title="推进中"]')?.textContent).toContain('2');
    expect(alphaNav.querySelector('small[title="总任务"]')?.textContent).toBe('9');
    click(alphaNav);
    expect(openSpy).toHaveBeenLastCalledWith('mch_0', 'chats', { projectKey: '/srv/alpha' });
    expect(mobSpy).toHaveBeenCalledWith(false);

    // Non-summary project falls back to PanoramaProject counts (no inProgress).
    const betaNav = betaRow.parentElement!.querySelector('.fedProjectNav') as HTMLButtonElement;
    expect(betaNav.getAttribute('aria-pressed')).toBe('false');
    expect(betaNav.querySelector('small.attn')?.textContent).toBe('1 待处理');
    expect(betaNav.querySelector('small[title="推进中"]')).toBeNull();
    expect(betaNav.querySelector('small[title="总任务"]')?.textContent).toBe('4');

    // Non-active machine never consumes app.summaries; falls back to project counts.
    const group1 = container.querySelector('.fedMachineGroup[data-machine-id="mch_1"]') as HTMLElement;
    if (!group1.classList.contains('expanded')) click(group1.querySelector('.fedMachineGroupHead'));
    const gammaNav = group1.querySelector('.fedProjectNav') as HTMLButtonElement;
    expect(gammaNav.getAttribute('aria-pressed')).toBe('false');
    expect(gammaNav.querySelector('small.attn')?.textContent).toBe('1 待处理');
    expect(gammaNav.querySelector('small[title="推进中"]')).toBeNull();
    expect(gammaNav.querySelector('small[title="总任务"]')?.textContent).toBe('3');

    // No previewLimit=4 truncation: all 5 active chats across alpha(2)+beta(3) render, with no expand-all/hint UI.
    expect(group0.querySelectorAll('.fedMachineChatRow')).toHaveLength(5);
    expect(group0.querySelector('.fedExpandMachineAll')).toBeNull();
    expect(group0.querySelector('.fedGroupCountHint')).toBeNull();

    // Fold alpha: body hidden, !2 need badge surfaces, state persists; beta chats remain fully visible.
    click(alphaNameBtn());
    expect(alphaNameBtn().getAttribute('aria-expanded')).toBe('false');
    expect(projectEls[0]!.querySelector('.fedProjectBody')).toBeNull();
    expect(projectEls[0]!.querySelector('.fedProjectNeed')?.textContent).toBe('!2');
    expect(JSON.parse(localStorage.getItem('astra:fed-folded-projects:mch_0') || '{}')).toMatchObject({
      'mch_0:/srv/alpha': true
    });
    expect(group0.querySelector('.fedExpandMachineAll')).toBeNull();
    expect(group0.querySelectorAll('.fedMachineChatRow')).toHaveLength(3);
    expect(group0.querySelector('.fedGroupCountHint')).toBeNull();

    // Unfold restores body and all 5 rows; storage clears the folded flag.
    click(alphaNameBtn());
    expect(alphaNameBtn().getAttribute('aria-expanded')).toBe('true');
    expect(projectEls[0]!.querySelector('.fedProjectBody')).not.toBeNull();
    expect(projectEls[0]!.querySelector('.fedProjectNeed')).toBeNull();
    expect(JSON.parse(localStorage.getItem('astra:fed-folded-projects:mch_0') || '{}')['mch_0:/srv/alpha']).toBeUndefined();
    expect(group0.querySelectorAll('.fedMachineChatRow')).toHaveLength(5);
    expect(group0.querySelector('.fedExpandMachineAll')).toBeNull();

    // Archived view drops empty project shells, hides add buttons and the 任务空间 nav.
    render(<ProjectHarness pano={panorama} archived />);
    await flushMicrotasks();
    const archivedGroup0 = container.querySelector('.fedMachineGroup[data-machine-id="mch_0"]') as HTMLElement;
    const archivedProjects = [...archivedGroup0.querySelectorAll('.fedMachineProject')] as HTMLElement[];
    expect(archivedProjects).toHaveLength(1);
    expect(archivedProjects[0]!.textContent).toContain('alpha');
    expect(archivedGroup0.querySelector('.fedProjectAddBtn')).toBeNull();
    expect(archivedGroup0.querySelector('.fedProjectNav')).toBeNull();
    expect(archivedProjects[0]!.querySelector('.fedMachineChatRow')?.textContent).toContain('A 归档');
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
    const openScopedSpy = vi.fn();
    function NewChatHarness() {
      const fed = useMockFederation(panorama, {
        activeScopeMachineId: 'mch_0',
        onSelectMachine: selectSpy,
        onOpenScopedTarget: openScopedSpy,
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
    expect(openScopedSpy).toHaveBeenCalledWith('mch_1', 'chats/new', { seed: { machineId: 'mch_1' } });
    expect(refreshSpy).not.toHaveBeenCalled();
    expect(sessionStorage.getItem('draftnew')).toBe('这是一段需要保留的纯文本草稿');
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe(
      '这是一段需要保留的纯文本草稿'
    );
    expect(container.querySelector('.fedTargetPickerBtn')?.textContent).toContain('在 研发工作站');
    expect(container.textContent).toContain('选择工作目录');
  });

  it('J1b-B: non-active machine renders full three-level project/branch tree without 4-chat truncation, persists sub-group fold and carries tag on branch add', async () => {
    const mk = (
      chatId: string,
      title: string,
      branch: string,
      subtopic: string | null,
      isWorktree: boolean,
      updatedAt: string
    ) => ({
      chatId,
      title,
      roleId: null,
      directory: '/srv/remote',
      topic: '远端主话题',
      subtopic,
      branch,
      repoRoot: '/srv/remote',
      isWorktree,
      pinnedAt: null,
      status: 'active',
      runState: null,
      isRunning: false,
      needsAttention: false,
      updatedAt
    });
    const panorama = makePanorama([
      makePanoramaMachine('mch_0', { label: '本机', isSelf: true, online: true, reachability: 'local' }),
      makePanoramaMachine('mch_1', {
        label: '远端',
        online: true,
        projects: [
          {
            projectKey: '/srv/remote',
            directory: '/srv/remote',
            displayName: 'remote-proj',
            activeDemandCount: 3,
            needsMeCount: 0,
            updatedAt: null
          }
        ],
        chats: [
          mk('rm_m1', 'Main 1', 'main', null, false, '2026-12-16T05:59:00.000Z'),
          mk('rm_m2', 'Main 2', 'main', null, false, '2026-12-16T05:58:00.000Z'),
          mk('rm_m3', 'Main 3', 'main', null, false, '2026-12-16T05:57:00.000Z'),
          mk('rm_r1', 'Remote 1', 'feat/remote-branch', '远端子话题', true, '2026-12-16T05:56:00.000Z'),
          mk('rm_r2', 'Remote 2', 'feat/remote-branch', '远端子话题', true, '2026-12-16T05:55:00.000Z'),
          mk('rm_r3', 'Remote 3', 'feat/remote-branch', '远端子话题', true, '2026-12-16T05:54:00.000Z')
        ]
      })
    ]);
    const openSpy = vi.fn();
    function RemoteHarness() {
      const fed = useMockFederation(panorama, {
        activeScopeMachineId: 'mch_0',
        onOpenScopedTarget: openSpy,
        onNavigate: vi.fn()
      });
      const appValue = makeBaseApp(fed, {
        section: 'chats',
        mobile: false,
        chats: [],
        roles: [],
        res: [],
        configs: [],
        rt: [],
        seed: {},
        work: {},
        unread: [],
        pulse: 0,
        refresh: vi.fn(),
        fresh: vi.fn(),
        pop: vi.fn(),
        close: vi.fn(),
        go: vi.fn()
      });
      return (
        <ctx.Provider value={appValue}>
          <MachineChatGroups />
        </ctx.Provider>
      );
    }

    localStorage.clear();
    render(<RemoteHarness />);
    await flushMicrotasks();
    let group1 = container.querySelector('.fedMachineGroup[data-machine-id="mch_1"]') as HTMLElement;
    expect(group1).not.toBeNull();
    if (!group1.classList.contains('expanded')) click(group1.querySelector('.fedMachineGroupHead'));
    group1 = container.querySelector('.fedMachineGroup[data-machine-id="mch_1"]') as HTMLElement;
    expect(group1.classList.contains('expanded')).toBe(true);

    // Project -> ProjectNav -> branch groups (main first, Worktree subtopic with branch code).
    const project = group1.querySelector('.fedMachineProject') as HTMLElement;
    expect(project).not.toBeNull();
    expect(project.querySelector('.projectNav.fedProjectNav')).not.toBeNull();
    expect(project.querySelector('.fedProjectNameBtn')?.getAttribute('aria-expanded')).toBe('true');
    const subGroups = [...project.querySelectorAll<HTMLElement>('.branchGroup.sub.fedSubGroup')];
    expect(subGroups).toHaveLength(2);
    expect(subGroups[0]!.querySelector('.branchLabel > span.cut')?.textContent).toBe('main');
    expect(subGroups[0]!.querySelector('svg.lucide-git-branch')).not.toBeNull();
    expect(subGroups[0]!.querySelector('svg.lucide-waypoints')).toBeNull();
    expect(subGroups[1]!.querySelector('.branchLabel > span.cut')?.textContent).toBe('远端子话题');
    expect(subGroups[1]!.querySelector('.branchLabel code.actual')?.textContent).toBe('feat/remote-branch');
    expect(subGroups[1]!.querySelector('svg.lucide-waypoints')).not.toBeNull();
    expect(subGroups[1]!.querySelector('svg.lucide-git-branch')).toBeNull();

    // All 6 rows render (3 + 3), no 展开此机全部 truncation / hint.
    expect(subGroups[0]!.querySelectorAll('.fedMachineChatRow')).toHaveLength(3);
    expect(subGroups[1]!.querySelectorAll('.fedMachineChatRow')).toHaveLength(3);
    expect(group1.querySelectorAll('.fedMachineChatRow')).toHaveLength(6);
    expect(group1.querySelector('.fedExpandMachineAll')).toBeNull();
    expect(group1.querySelector('.fedGroupCountHint')).toBeNull();
    expect(group1.textContent).not.toContain('展开此机全部');

    // Chat row remains one full-width button with trailing relative time.
    const firstRow = subGroups[0]!.querySelector('.fedMachineChatRow') as HTMLElement;
    const rowButtons = [...firstRow.querySelectorAll('button')];
    expect(rowButtons).toHaveLength(1);
    expect(rowButtons[0]!.classList.contains('fedChatRowButton')).toBe(true);
    expect(rowButtons[0]!.querySelector('.fedChatTime')?.textContent).toBeTruthy();

    // Second-level branch folds independently and persists in astra:fed-folded-subgroups:<selfId>.
    const subFoldBtn = () => subGroups[1]!.querySelector('.fedSubGroupBtn') as HTMLButtonElement;
    expect(subFoldBtn().getAttribute('aria-expanded')).toBe('true');
    click(subFoldBtn());
    expect(subFoldBtn().getAttribute('aria-expanded')).toBe('false');
    expect(subGroups[1]!.querySelector('.fedSubChats')).toBeNull();
    expect(JSON.parse(localStorage.getItem('astra:fed-folded-subgroups:mch_0') || '{}')).toMatchObject({
      'mch_1:/srv/remote:feat/remote-branch:远端子话题': true
    });
    // Main branch group stays expanded independently.
    expect(subGroups[0]!.querySelectorAll('.fedSubChats .fedMachineChatRow')).toHaveLength(3);
    click(subFoldBtn());
    expect(subFoldBtn().getAttribute('aria-expanded')).toBe('true');
    expect(subGroups[1]!.querySelectorAll('.fedSubChats .fedMachineChatRow')).toHaveLength(3);
    expect(JSON.parse(localStorage.getItem('astra:fed-folded-subgroups:mch_0') || '{}')['mch_1:/srv/remote:feat/remote-branch:远端子话题']).toBeUndefined();

    // Branch-level + carries seed.machineId, directory and tag { main, sub, branch }.
    const branchAdd = subGroups[1]!.querySelector('.fedProjectAddBtn') as HTMLButtonElement;
    expect(branchAdd.getAttribute('aria-label')).toBe('在 远端子话题 新建对话');
    click(branchAdd);
    expect(openSpy).toHaveBeenLastCalledWith('mch_1', 'chats/new', {
      seed: {
        machineId: 'mch_1',
        directory: '/srv/remote',
        tag: { main: '远端主话题', sub: '远端子话题', branch: 'feat/remote-branch' }
      }
    });
  });

  it('J1b-A: real <App /> active online machine reuses full original workspace tree (Group main -> ProjectNav -> Group sub GitBranch/Waypoints -> ChatRow todo/RowMenu + ReviewCollapse)', async () => {
    const prevMatchMedia = window.matchMedia;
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
    Element.prototype.scrollIntoView = vi.fn();
    class MockEventSource extends EventTarget {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSED = 2;
      readonly url: string;
      readyState = 1;
      onopen: ((ev: Event) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      constructor(url: string) {
        super();
        this.url = url;
      }
      close() {
        this.readyState = 2;
      }
    }
    vi.stubGlobal('EventSource', MockEventSource);
    const baseStatus = makeSampleStatus();
    const selfStatus = {
      ...baseStatus.self,
      machineId: 'mch_0',
      label: '杭州 VPS',
      hostname: 'hz-vps-01',
      isSelf: true,
      online: true,
      hasSnapshot: false,
      endpoints: []
    };
    const remoteStatus = {
      ...baseStatus.machines[1]!,
      machineId: 'mch_1',
      label: '研发工作站',
      hostname: 'research-01.local',
      platform: 'darwin',
      isSelf: false,
      online: true,
      hasSnapshot: false,
      snapshotUpdatedAt: null,
      endpoints: []
    };
    const fedStatus: FederationStatus = { ...baseStatus, self: selfStatus, machines: [selfStatus, remoteStatus] };
    const panorama = makePanorama(
      [
        makePanoramaMachine('mch_0', {
          label: '杭州 VPS',
          hostname: 'hz-vps-01',
          isSelf: true,
          online: true,
          reachability: 'local',
          projects: [
            {
              projectKey: '/srv/proj',
              directory: '/srv/proj',
              displayName: 'SIDERA',
              activeDemandCount: 1,
              needsMeCount: 1,
              updatedAt: null
            }
          ]
        }),
        makePanoramaMachine('mch_1', { label: '研发工作站', hostname: 'research-01.local', online: true })
      ],
      { isFederated: true }
    );
    const now = '2026-12-16T06:00:00.000Z';
    const chats = [
      {
        chatId: 'chat_main_todo',
        title: '主分支待办对话',
        roleId: 'role_dev',
        directory: '/srv/proj',
        topic: 'SIDERA 项目',
        subtopic: null,
        status: 'active',
        revision: 1,
        updatedAt: now,
        todoSummary: {
          completed: 2,
          total: 5,
          items: [
            { content: '步骤一', status: 'completed' },
            { content: '步骤二', status: 'pending' }
          ]
        }
      },
      {
        chatId: 'chat_rev_1',
        title: '审查完成 1',
        roleId: 'role_plan',
        directory: '/srv/proj',
        topic: 'SIDERA 项目',
        subtopic: null,
        status: 'active',
        revision: 1,
        updatedAt: '2026-12-16T05:50:00.000Z'
      },
      {
        chatId: 'chat_rev_2',
        title: '审查完成 2',
        roleId: 'role_plan',
        directory: '/srv/proj',
        topic: 'SIDERA 项目',
        subtopic: null,
        status: 'active',
        revision: 1,
        updatedAt: '2026-12-16T05:40:00.000Z'
      },
      {
        chatId: 'chat_worktree',
        title: 'Worktree 对话',
        roleId: 'role_dev',
        directory: '/srv/proj-wt',
        topic: 'SIDERA 项目',
        subtopic: 'Worktree 子话题',
        status: 'active',
        revision: 1,
        updatedAt: '2026-12-16T05:30:00.000Z'
      }
    ];
    const roles = [
      {
        roleId: 'role_dev',
        name: '全栈开发',
        description: '',
        instructions: '',
        runtimeConfigId: 'rc1',
        revision: 1,
        archived: false,
        permissionMode: 'full-access',
        runnable: true,
        resources: []
      },
      {
        roleId: 'role_plan',
        name: '代码审查',
        description: '',
        instructions: '',
        runtimeConfigId: 'rc1',
        revision: 1,
        archived: false,
        permissionMode: 'plan',
        runnable: true,
        resources: []
      }
    ];
    const gitFor = (chatId: string) =>
      chatId === 'chat_worktree'
        ? { branch: 'feat/worktree-x', repoRoot: '/srv/proj', isWorktree: true }
        : { branch: 'main', repoRoot: '/srv/proj', isWorktree: false };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const parsed = new URL(url, 'http://localhost');
        const path = parsed.pathname.replace(/^\/api/, '') || '/';
        const method = init?.method ?? 'GET';
        if (parsed.pathname === '/api/remote/status') {
          return jsonResponse({
            ok: true,
            data: {
              authenticated: true,
              authMode: 'local_loopback',
              remoteEnabled: false,
              machineId: 'mch_0',
              machineLabel: '杭州 VPS'
            }
          });
        }
        if (parsed.pathname === '/api/federation/status') return jsonResponse({ ok: true, data: fedStatus });
        if (parsed.pathname === '/api/federation/panorama') return jsonResponse({ ok: true, data: panorama });
        if (path === '/chats' && method === 'GET') return jsonResponse({ ok: true, data: chats });
        const workspaceMatch = /^\/chats\/([^/]+)\/workspace$/.exec(path);
        if (workspaceMatch) {
          return jsonResponse({ ok: true, data: { git: gitFor(decodeURIComponent(workspaceMatch[1]!)) } });
        }
        if (/^\/chats\/[^/]+\/records$/.test(path)) {
          return jsonResponse({ ok: true, data: { records: [], nextSequence: null, hasMore: false } });
        }
        if (/^\/chats\/[^/]+\/inputs$/.test(path)) {
          return jsonResponse({ ok: true, data: { records: [], inputs: [], hasMore: false } });
        }
        if (path.startsWith('/roles')) return jsonResponse({ ok: true, data: roles });
        if (path.startsWith('/runtime-configs')) {
          return jsonResponse({
            ok: true,
            data: [{ runtimeConfigId: 'rc1', runtimeId: 'rt1', model: { providerId: 'p', modelId: 'm1' } }]
          });
        }
        if (path === '/runtimes') return jsonResponse({ ok: true, data: [], preferences: {} });
        if (path === '/local-apps') return jsonResponse({ ok: true, data: { apps: [] } });
        if (path === '/task-space/summaries') {
          return jsonResponse({ ok: true, data: [{ projectKey: '/srv/proj', needsMe: 1, inProgress: 2, total: 3 }] });
        }
        if (path.endsWith('/peer-bindings')) return jsonResponse({ ok: true, data: { bindings: {} } });
        return jsonResponse({ ok: true, data: [] });
      })
    );
    localStorage.clear();
    sessionStorage.clear();
    sessionStorage.setItem(
      'astra:dir-git:/srv/proj',
      JSON.stringify({ branch: 'main', repoRoot: '/srv/proj', isWorktree: false })
    );
    sessionStorage.setItem(
      'astra:dir-git:/srv/proj-wt',
      JSON.stringify({ branch: 'feat/worktree-x', repoRoot: '/srv/proj', isWorktree: true })
    );
    history.replaceState({}, '', '/chats');
    render(<App />);
    await flushMicrotasks(120);

    expect(container.querySelector('.fedChatTree')).not.toBeNull();
    let group0 = container.querySelector('.fedMachineGroup[data-machine-id="mch_0"]') as HTMLElement;
    expect(group0).not.toBeNull();
    if (!group0.classList.contains('expanded')) click(group0.querySelector('.fedMachineGroupHead'));
    group0 = container.querySelector('.fedMachineGroup[data-machine-id="mch_0"]') as HTMLElement;
    const body0 = group0.querySelector('.fedMachineGroupBody') as HTMLElement;
    expect(body0).not.toBeNull();

    // Original three-level workspace tree is reused via thin seam; no flat fedProjectNav fallback.
    expect(body0.querySelector('.fedProjectNav')).toBeNull();
    const mainGroup = body0.querySelector('.branchGroup.main') as HTMLElement;
    expect(mainGroup).not.toBeNull();
    expect(mainGroup.querySelector('.groupHead')?.textContent).toContain('SIDERA 项目');
    const projectNav = mainGroup.querySelector(':scope > .projectNav') as HTMLElement;
    expect(projectNav).not.toBeNull();
    expect(projectNav.textContent).toContain('任务空间');
    const subGroups = [...mainGroup.querySelectorAll<HTMLElement>(':scope > .branchGroup.sub')];
    expect(subGroups).toHaveLength(2);
    const mainSub = subGroups[0]!;
    const wtSub = subGroups[1]!;
    expect(mainSub.querySelector('.branchLabel > span.cut')?.textContent).toBe('main');
    expect(mainSub.querySelector('svg.lucide-git-branch')).not.toBeNull();
    expect(wtSub.querySelector('.branchLabel > span.cut')?.textContent).toBe('Worktree 子话题');
    expect(wtSub.querySelector('.branchLabel code.actual')?.textContent).toBe('feat/worktree-x');
    expect(wtSub.querySelector('svg.lucide-waypoints')).not.toBeNull();

    // ChatRow: todoSummary ListChecks progress + RowMenu + relative time.
    const todoRow = [...body0.querySelectorAll<HTMLElement>('.thread')].find((row) =>
      row.textContent?.includes('主分支待办对话')
    )!;
    expect(todoRow).not.toBeUndefined();
    expect(todoRow.querySelector('.progress')?.textContent).toContain('2/5');
    expect(todoRow.querySelector('.progress svg')).not.toBeNull();
    expect(todoRow.querySelector('button[aria-label="更多对话操作：主分支待办对话"]')).not.toBeNull();

    // ReviewCollapse: 2 settled plan reviews are collapsed under one toggle.
    expect(mainSub.querySelector('.reviewToggle')?.textContent).toContain('已归档/已完成审查记录 (2)');
    expect(mainSub.textContent).not.toContain('审查完成 1');
    expect(mainSub.textContent).not.toContain('审查完成 2');
    click(mainSub.querySelector('.reviewToggle'));
    expect(mainSub.textContent).toContain('审查完成 1');
    expect(mainSub.textContent).toContain('审查完成 2');

    // Worktree row rendered under feat/worktree-x sub group.
    expect(wtSub.querySelectorAll('.thread').length).toBe(1);
    expect(wtSub.textContent).toContain('Worktree 对话');
    if (prevMatchMedia) {
      Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: prevMatchMedia });
    }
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

    // Clear the simulated dirty form (real remount would reset it) before distributing.
    setInputValue(nameInput, 'ego-browser');
    await flushMicrotasks();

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
    // R2: split batches strictly by mode — missing stays create_only, only confirmed diff uses overwrite_confirmed.
    expect(distributeSpy).toHaveBeenCalledTimes(3);
    expect(distributeSpy.mock.calls[1][0].mode).toBe('create_only');
    expect(distributeSpy.mock.calls[1][0].toMachineIds).toEqual(['mch_4']);
    expect(distributeSpy.mock.calls[2][0].mode).toBe('overwrite_confirmed');
    expect(distributeSpy.mock.calls[2][0].toMachineIds).toEqual(['mch_3']);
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
    const widgets = readFileSync(join(SHARED_ROOT, 'panorama-widgets.tsx'), 'utf8');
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
    expect(css).toMatch(/max-width:\s*800px/);
    expect(css).toMatch(/@container\s*\(max-width:\s*600px\)/);
  });
});

describe('H2 R2 REGRESSION — review blockers & UX closures', () => {
  it('R2-CR-02: online remote assets projected with isSnapshot:true stay editable (not read-only); offline snapshots remain read-only', async () => {
    const machines = [
      makePanoramaMachine('mch_0', { label: '本机节点', isSelf: true, online: true, reachability: 'local' }),
      makePanoramaMachine('mch_1', { label: '在线远端', online: true, reachability: 'online' }),
      makePanoramaMachine('mch_2', {
        label: '归档远端',
        online: false,
        reachability: 'offline_snapshot',
        snapshotUpdatedAt: '2026-12-16T04:30:00.000Z'
      })
    ];
    const asset: PanoramaRoleAsset = {
      assetKey: 'role:online-test',
      name: 'online-test',
      description: '',
      avatar: null,
      ephemeral: false,
      installedCount: 3,
      applicableCount: 3,
      unknownMachineIds: [],
      hasVariantDiff: false,
      activeSessionCount: 0,
      instances: [
        {
          machineId: 'mch_0',
          roleId: 'role_a',
          name: 'online-test',
          definitionFingerprint: 'fp_a',
          runtimeLabel: null,
          missingSkillCount: 0,
          activeSessionCount: 0,
          archived: false,
          isSnapshot: false,
          updatedAt: '2026-12-16T05:00:00.000Z'
        },
        {
          machineId: 'mch_1',
          roleId: 'role_b',
          name: 'online-test',
          definitionFingerprint: 'fp_a',
          runtimeLabel: null,
          missingSkillCount: 0,
          activeSessionCount: 0,
          archived: false,
          // H1 hub projects all remote instances with isSnapshot:true even when the machine is online.
          isSnapshot: true,
          updatedAt: '2026-12-16T05:00:00.000Z'
        },
        {
          machineId: 'mch_2',
          roleId: 'role_c',
          name: 'online-test',
          definitionFingerprint: 'fp_a',
          runtimeLabel: null,
          missingSkillCount: 0,
          activeSessionCount: 0,
          archived: false,
          isSnapshot: true,
          updatedAt: '2026-12-16T05:00:00.000Z'
        }
      ]
    };
    const panorama = makePanorama(machines, { roleAssets: [asset] });
    const openSpy = vi.fn();
    function Harness() {
      const fed = useMockFederation(panorama, {
        activeScopeMachineId: 'mch_1',
        onOpenScopedTarget: openSpy,
        activeMachine: machines[1],
        isRemoteMachine: true
      });
      const appValue = makeBaseApp(fed, {
        section: 'roles',
        key: 'role_b',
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
          <AssetInstanceBar kind="role" asset={asset} currentObjectId="role_b" dirty={false} />
        </ctx.Provider>
      );
    }
    render(<Harness />);
    await flushMicrotasks();
    const bar = container.querySelector('.fedAssetInstanceBar')!;
    expect(bar).not.toBeNull();
    expect(bar.textContent).not.toContain('只读');
    expect(bar.querySelector('.fedInstanceDot.ok')).not.toBeNull();
    click(bar.querySelector('.fedAssetInstanceBtn'));
    const options = [...document.querySelectorAll('.fedMachinePopup .fedInstanceOption')] as HTMLButtonElement[];
    expect(options).toHaveLength(3);
    const onlineRemote = options.find((b) => b.textContent?.includes('在线远端'))!;
    expect(onlineRemote.textContent).not.toContain('只读');
    const offlineRemote = options.find((b) => b.textContent?.includes('归档远端'))!;
    expect(offlineRemote.textContent).toContain('只读快照');
    expect(offlineRemote.textContent).toContain('只读');
    click(offlineRemote);
    expect(openSpy).toHaveBeenCalledWith('mch_2', 'roles/role_c', undefined);
  });

  it('R2-CR-03: panorama 5xx keeps last server panorama and retries; PATCH/distribute business 404s are not misclassified', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const status = makeSampleStatus();
    const pano = makePanorama(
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
    let panoramaCalls = 0;
    let panoramaFail = true;
    let patchMode: 'machine_not_found' | 'legacy' = 'machine_not_found';
    const patchBodies: any[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (url === '/api/federation/status') return jsonResponse({ ok: true, data: status });
      if (url === '/api/federation/panorama') {
        panoramaCalls += 1;
        if (panoramaFail) return jsonResponse({ error: 'temporarily_unavailable' }, 503);
        return jsonResponse({ ok: true, data: pano });
      }
      if (url.startsWith('/api/federation/machines/') && method === 'PATCH') {
        const body = JSON.parse(String(init?.body || '{}'));
        patchBodies.push({ url, body });
        if (patchMode === 'machine_not_found') {
          return jsonResponse({ error: 'machine_not_found', message: '机器不存在' }, 404);
        }
        return jsonResponse({ error: 'not_found' }, 404);
      }
      if (url === '/api/federation/catalog/distribute' && method === 'POST') {
        return jsonResponse({ error: 'asset_not_found', message: '资产不存在' }, 404);
      }
      return jsonResponse({ ok: true, data: {} });
    });
    vi.stubGlobal('fetch', fetchMock);
    let latestFed!: FederationController;
    function Harness() {
      const fed = useFederation({ authenticated: true, pop: vi.fn() });
      latestFed = fed;
      return null;
    }
    render(<Harness />);
    await flushMicrotasks();

    // Initial 5xx must NOT permanently degrade to fallback.
    expect(latestFed.supported).toBe(true);
    expect(latestFed.panoramaSupported).toBe(true);
    expect(latestFed.panoramaSource).toBe('loading');
    expect(panoramaCalls).toBe(1);

    panoramaFail = false;
    await act(async () => {
      await latestFed.reloadPanorama();
    });
    await flushMicrotasks();
    expect(latestFed.panoramaSource).toBe('server');
    expect(latestFed.panorama?.machines).toHaveLength(3);

    // Later 5xx keeps the previous successful panorama.
    panoramaFail = true;
    await act(async () => {
      const result = await latestFed.reloadPanorama();
      expect(result).toBeNull();
    });
    await flushMicrotasks();
    expect(latestFed.panoramaSource).toBe('server');
    expect(latestFed.panorama?.machines).toHaveLength(3);
    expect(latestFed.isFederated).toBe(true);

    // PATCH machine_not_found surfaces real error instead of fake local-browser success.
    let patchErr: any;
    await act(async () => {
      try {
        await latestFed.updateMachineDisplay('mch_ghost', { label: '幽灵机' });
      } catch (e) {
        patchErr = e;
      }
    });
    expect(patchErr?.code).toBe('machine_not_found');
    expect(latestFed.localDisplayPrefs).toEqual({});
    expect(notices).not.toContainEqual(expect.stringContaining('仅当前浏览器生效'));

    // Legacy backend route 404 still falls back to local browser prefs.
    patchMode = 'legacy';
    let legacyResult: any;
    await act(async () => {
      legacyResult = await latestFed.updateMachineDisplay('mch_mac', { label: '本地改名', alias: '本地' });
    });
    expect(legacyResult).toEqual({ persisted: 'local_browser' });
    expect(latestFed.localDisplayPrefs.mch_mac).toEqual({ label: '本地改名', alias: '本地' });
    expect(patchBodies.length).toBe(2);

    // distribute business 404 must remain asset_not_found (not distribute_not_supported).
    let distErr: any;
    await act(async () => {
      try {
        await latestFed.distributeCatalog({
          fromMachineId: 'mch_vps',
          toMachineIds: ['mch_mac'],
          kind: 'role',
          sourceId: 'role_missing',
          mode: 'create_only'
        });
      } catch (e) {
        distErr = e;
      }
    });
    expect(distErr?.code).toBe('asset_not_found');
    expect(distErr?.code).not.toBe('distribute_not_supported');
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it('R2-CR-04: SkillDetail loading/failure is never dirty; ephemeral toggle before first fetch persists across instance switch and ignores stale scope', async () => {
    const machines = [
      makePanoramaMachine('mch_0', { label: '工位甲', isSelf: true, online: true, reachability: 'local' }),
      makePanoramaMachine('mch_1', { label: '工位乙', online: true })
    ];
    const skillAsset: PanoramaSkillAsset = {
      assetKey: 'skill:tdd',
      skillSlug: 'tdd',
      name: 'tdd',
      description: '测试驱动',
      installedCount: 2,
      applicableCount: 2,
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
          enabled: true,
          distributable: true,
          archived: false,
          isSnapshot: true,
          updatedAt: '2026-12-16T05:00:00.000Z'
        }
      ]
    };
    const panorama = makePanorama(machines, { skillAssets: [skillAsset] });
    const openSpy = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/package')) {
          return jsonResponse({ error: 'machine_offline_readonly', message: '离线无法读取包' }, 503);
        }
        return jsonResponse({ ok: true, data: [] });
      })
    );
    function SkillHarness() {
      const fed = useMockFederation(panorama, {
        activeScopeMachineId: 'mch_0',
        onOpenScopedTarget: openSpy,
        onNavigate: vi.fn()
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
            package: { format: 'sidera-skill-v1', packageHash: 'hash_tdd', files: [{ path: 'SKILL.md' }] },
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
    render(<SkillHarness />);
    await flushMicrotasks();
    expect(container.textContent).toContain('离线无法读取包');
    click(container.querySelector('.fedAssetInstanceBtn'));
    const options = [...document.querySelectorAll('.fedMachinePopup .fedInstanceOption')] as HTMLButtonElement[];
    click(options.find((b) => b.textContent?.includes('工位乙')));
    expect(container.querySelector('.fedInstanceDirtyPrompt')).toBeNull();
    expect(openSpy).toHaveBeenCalledWith('mch_1', 'skills/res_tdd_m1', undefined);

    // Ephemeral toggle before first fetch resolves, then remount on same scope keeps it on.
    let resolveEphemeral!: (r: Response) => void;
    const ephemeralPromise = new Promise<Response>((resolve) => {
      resolveEphemeral = resolve;
    });
    const ephAsset = {
      assetKey: 'role:ephemeral-role',
      name: '临时补位角色',
      description: '',
      avatar: null,
      ephemeral: true,
      installedCount: 1,
      applicableCount: 2,
      unknownMachineIds: [],
      hasVariantDiff: false,
      activeSessionCount: 0,
      instances: [
        {
          machineId: 'mch_0',
          roleId: 'role_eph',
          name: '临时补位角色',
          definitionFingerprint: '',
          runtimeLabel: null,
          missingSkillCount: 0,
          activeSessionCount: 0,
          archived: false,
          isSnapshot: false,
          updatedAt: '2026-12-16T05:00:00.000Z'
        }
      ]
    };
    const regularAsset = {
      assetKey: 'role:regular-role',
      name: '常驻角色',
      description: '',
      avatar: null,
      ephemeral: false,
      installedCount: 1,
      applicableCount: 2,
      unknownMachineIds: [],
      hasVariantDiff: false,
      activeSessionCount: 0,
      instances: [
        {
          machineId: 'mch_0',
          roleId: 'role_regular',
          name: '常驻角色',
          definitionFingerprint: '',
          runtimeLabel: null,
          missingSkillCount: 0,
          activeSessionCount: 0,
          archived: false,
          isSnapshot: false,
          updatedAt: '2026-12-16T05:00:00.000Z'
        }
      ]
    };
    const rolePanorama = makePanorama(machines, { roleAssets: [regularAsset, ephAsset] });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('task-space/ephemeral-roles')) return ephemeralPromise;
        return jsonResponse({ ok: true, data: [] });
      })
    );
    function RoleHarness({ routeKey = 'role_regular' }: { routeKey?: string }) {
      const fed = useMockFederation(rolePanorama, {
        activeScopeMachineId: 'mch_0',
        onOpenScopedTarget: vi.fn(),
        onNavigate: vi.fn()
      });
      const appValue = makeBaseApp(fed, {
        section: 'roles',
        key: routeKey,
        roles: [
          {
            roleId: 'role_regular',
            name: '常驻角色',
            description: '',
            instructions: 'x',
            runtimeConfigId: 'rc1',
            revision: 1,
            archived: false,
            runnable: true,
            resources: []
          }
        ],
        res: [],
        configs: [{ runtimeConfigId: 'rc1', runtimeId: 'rt1', model: { providerId: 'p', modelId: 'm1' } }],
        rt: [{ runtimeId: 'rt1', kind: 'codex', brand: { name: 'Codex' }, capabilities: { permissionModes: { constraints: {} } } }],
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
    render(<RoleHarness />);
    await flushMicrotasks();
    expect(container.textContent).toContain('使用中 1');
    const toggle = container.querySelector('.ephemeralToggleBtn') as HTMLButtonElement;
    expect(toggle).not.toBeNull();
    click(toggle);
    expect(container.querySelector('.ephemeralToggleBtn')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.textContent).toContain('使用中 2');
    await act(async () => {
      resolveEphemeral(jsonResponse({ ok: true, data: { items: [{ roleId: 'role_eph', name: '临时补位角色', demandId: 'd1' }] } }));
    });
    await flushMicrotasks();
    render(<RoleHarness key="remounted-after-fetch" routeKey="role_regular" />);
    await flushMicrotasks();
    expect(container.querySelector('.ephemeralToggleBtn')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.textContent).toContain('使用中 2');
  });

  it('R2-CR-05: machines present only in latest serverPanorama are selectable and never kicked back as removed', async () => {
    const status = makeSampleStatus();
    // Lagging status registry only has self; panorama already knows a newly joined machine.
    const laggingStatus: FederationStatus = { ...status, machines: [status.self] };
    const panorama = makePanorama([
      makePanoramaMachine('mch_vps', { label: '杭州 VPS', isSelf: true, online: true, reachability: 'local' }),
      makePanoramaMachine('mch_mac', { label: 'MacBook Air', online: true }),
      makePanoramaMachine('mch_new', { label: '新接入节点', hostname: 'new-node.local', online: true })
    ]);
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/federation/status') return jsonResponse({ ok: true, data: laggingStatus });
      if (url === '/api/federation/panorama') return jsonResponse({ ok: true, data: panorama });
      return jsonResponse({ ok: true, data: [] });
    });
    vi.stubGlobal('fetch', fetchMock);
    let latestFed!: FederationController;
    function Harness() {
      const fed = useFederation({ authenticated: true, pop: vi.fn() });
      latestFed = fed;
      return null;
    }
    render(<Harness />);
    await flushMicrotasks();
    await flushMicrotasks();

    expect(latestFed.machines.map((m) => m.machineId)).toEqual(expect.arrayContaining(['mch_new']));
    act(() => {
      latestFed.selectMachine('mch_new');
    });
    await flushMicrotasks();
    expect(latestFed.activeMachineId).toBe('mch_new');
    expect(latestFed.activeMachine?.label).toBe('新接入节点');
    expect(notices).not.toContain('所选机器已移除，已切回本机');
    expect(fetchMock.mock.calls.filter(([u]) => u === '/api/federation/status').length).toBeGreaterThanOrEqual(2);
  });
});

describe('H2 R2 REGRESSION — distribution, asset consistency & display reset', () => {
  function roleInstance(machineId: string, roleId: string, fp: string, extra: Record<string, any> = {}) {
    return {
      machineId,
      roleId,
      name: 'ego-browser',
      definitionFingerprint: fp,
      runtimeLabel: 'Codex',
      missingSkillCount: 0,
      activeSessionCount: 0,
      archived: false,
      isSnapshot: false,
      updatedAt: '2026-12-16T05:00:00.000Z',
      ...extra
    };
  }

  it('R2-CR-06 / QA S2d-03: stale selected targets auto-clear after category refresh; archived ignored; offline/dirty/non-distributable/unknown gate all actions', async () => {
    const machines = [
      makePanoramaMachine('mch_0', { label: '源机器', isSelf: true, online: true, reachability: 'local' }),
      makePanoramaMachine('mch_1', { label: '目标一', online: true }),
      makePanoramaMachine('mch_2', { label: '目标二', online: true }),
      makePanoramaMachine('mch_3', {
        label: '离线快照机',
        online: false,
        reachability: 'offline_snapshot',
        snapshotUpdatedAt: '2026-12-16T04:30:00.000Z'
      })
    ];
    const panorama = makePanorama(machines);
    const assetA: PanoramaRoleAsset = {
      assetKey: 'role:ego-browser',
      name: 'ego-browser',
      description: '',
      avatar: null,
      ephemeral: false,
      installedCount: 2,
      applicableCount: 4,
      unknownMachineIds: [],
      hasVariantDiff: true,
      activeSessionCount: 0,
      instances: [
        roleInstance('mch_0', 'role_src', 'fp1'),
        roleInstance('mch_1', 'role_archived', 'fp1', { archived: true }),
        roleInstance('mch_2', 'role_diff', 'fp2')
      ]
    };
    const distributeSpy = vi.fn(async (input: any) => ({
      sourceFingerprint: 'fp1',
      results: input.toMachineIds.map((id: string) => ({
        machineId: id,
        status: 'installed',
        targetObjectId: 'new_' + id
      }))
    }));
    const baseApp = (overrides: Record<string, any>) => makeBaseApp(overrides.fed, {
      section: 'roles',
      key: 'role_src',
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
    const renderPopover = (asset: any, options: Record<string, any> = {}) => {
      const fed = makeMockFederation(options.panorama ?? panorama, {
        activeScopeMachineId: 'mch_0',
        distributeCatalog: distributeSpy,
        ...options.fedOverrides
      });
      const sourceInstance = options.sourceInstance ?? asset.instances[0];
      render(
        <ctx.Provider value={baseApp({ fed })}>
          <AssetDistributePopover
            kind={options.kind ?? 'role'}
            asset={asset}
            sourceInstance={sourceInstance}
            sourceMachineId={options.sourceMachineId ?? sourceInstance.machineId}
            dirty={Boolean(options.dirty)}
          />
        </ctx.Provider>
      );
    };

    renderPopover(assetA);
    await flushMicrotasks();
    let pop = document.querySelector('.fedDistPop') as HTMLElement;
    expect(pop).not.toBeNull();
    // Archived instance on mch_1 must be ignored, so mch_1 is still 在线未装.
    expect(pop.textContent).toContain('在线未装 (1)');
    expect(pop.textContent).toContain('内容有差异 (1)');
    const selectAllMissing = [...pop.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('选择全部在线未装 (1)')
    ) as HTMLButtonElement;
    click(selectAllMissing);
    expect(pop.textContent).toContain('已选 1 台');
    click(
      [...pop.querySelectorAll('button')].find((b) => b.textContent?.includes('分发给已选 (1) 台')) as HTMLButtonElement
    );
    await flushMicrotasks();
    expect(distributeSpy).toHaveBeenCalledTimes(1);
    expect(distributeSpy.mock.calls[0][0]).toMatchObject({
      fromMachineId: 'mch_0',
      toMachineIds: ['mch_1'],
      mode: 'create_only'
    });

    // Panorama refresh: mch_1 now has an identical active instance -> stale selection must clear.
    const assetB: PanoramaRoleAsset = {
      ...assetA,
      instances: [...assetA.instances, roleInstance('mch_1', 'role_m1', 'fp1')]
    };
    renderPopover(assetB);
    await flushMicrotasks();
    pop = document.querySelector('.fedDistPop') as HTMLElement;
    expect(pop.textContent).toContain('已选 0 台');
    const m1Row = pop.querySelector('.fedDistTargetRow[data-machine-id="mch_1"]') as HTMLElement;
    expect(m1Row.querySelector('input[type="checkbox"]')).toHaveProperty('checked', false);
    expect(m1Row.querySelector('input[type="checkbox"]')).toHaveProperty('disabled', true);
    const submitAfterRefresh = [...pop.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('分发给已选')
    ) as HTMLButtonElement;
    expect(submitAfterRefresh.disabled).toBe(true);

    // Dirty form gates select-all, checkboxes and submit.
    renderPopover(assetA, { dirty: true });
    await flushMicrotasks();
    pop = document.querySelector('.fedDistPop') as HTMLElement;
    expect(pop.textContent).toContain('当前表单有未保存修改');
    expect(([...pop.querySelectorAll('button')].find((b) => b.textContent?.includes('选择全部在线未装')) as HTMLButtonElement).disabled).toBe(true);
    expect((pop.querySelector('.fedDistTargetRow[data-machine-id="mch_1"] input[type="checkbox"]') as HTMLInputElement).disabled).toBe(true);
    expect(([...pop.querySelectorAll('button')].find((b) => b.textContent?.includes('分发给已选')) as HTMLButtonElement).disabled).toBe(true);

    // Offline snapshot source gates everything and explains why.
    const offlineAsset: PanoramaRoleAsset = {
      ...assetA,
      instances: [roleInstance('mch_3', 'role_off', 'fp1', { isSnapshot: true })]
    };
    renderPopover(offlineAsset, { sourceMachineId: 'mch_3' });
    await flushMicrotasks();
    pop = document.querySelector('.fedDistPop') as HTMLElement;
    expect(pop.textContent).toContain('来源机器当前离线快照（只读）');
    expect(([...pop.querySelectorAll('button')].find((b) => b.textContent?.includes('选择全部在线未装')) as HTMLButtonElement).disabled).toBe(true);
    expect((pop.querySelector('.fedDistTargetRow[data-machine-id="mch_1"] input[type="checkbox"]') as HTMLInputElement).disabled).toBe(true);
    expect(([...pop.querySelectorAll('button')].find((b) => b.textContent?.includes('分发给已选')) as HTMLButtonElement).disabled).toBe(true);

    // Non-distributable skill source gates everything too.
    const skillAsset: PanoramaSkillAsset = {
      assetKey: 'skill:host-only',
      skillSlug: 'host-only',
      name: 'host-only',
      description: '',
      installedCount: 1,
      applicableCount: 4,
      unknownMachineIds: [],
      hasVariantDiff: false,
      instances: [
        {
          machineId: 'mch_0',
          resourceId: 'res_host',
          name: 'host-only',
          skillSlug: 'host-only',
          packageHash: null,
          sourceKind: 'host_directory',
          enabled: true,
          distributable: false,
          archived: false,
          isSnapshot: false,
          updatedAt: '2026-12-16T05:00:00.000Z'
        }
      ]
    };
    renderPopover(skillAsset, { kind: 'skill' });
    await flushMicrotasks();
    pop = document.querySelector('.fedDistPop') as HTMLElement;
    expect(pop.textContent).toContain('不可分发实例');
    expect(([...pop.querySelectorAll('button')].find((b) => b.textContent?.includes('选择全部在线未装')) as HTMLButtonElement).disabled).toBe(true);
    expect((pop.querySelector('.fedDistTargetRow[data-machine-id="mch_1"] input[type="checkbox"]') as HTMLInputElement).disabled).toBe(true);
    expect(([...pop.querySelectorAll('button')].find((b) => b.textContent?.includes('分发给已选')) as HTMLButtonElement).disabled).toBe(true);

    // unknownMachineIds machines are unavailable and not selectable.
    const unknownAsset: PanoramaRoleAsset = { ...assetA, unknownMachineIds: ['mch_2'] };
    renderPopover(unknownAsset);
    await flushMicrotasks();
    pop = document.querySelector('.fedDistPop') as HTMLElement;
    expect(pop.textContent).toContain('实例未同步（未知）');
    expect((pop.querySelector('.fedDistTargetRow[data-machine-id="mch_2"] input[type="checkbox"]') as HTMLInputElement).disabled).toBe(true);
  });

  it('R2-CR-08/09/12: synthetic assets use real packageHash / no fake role fingerprint; shelf tabs & missing instance are consistent; same-machine duplicate instances reachable; local clear vs server reset split', async () => {
    const machines = [
      makePanoramaMachine('mch_0', { label: '工位甲', isSelf: true, online: true, reachability: 'local' }),
      makePanoramaMachine('mch_1', { label: '工位乙', online: true })
    ];
    const panorama = makePanorama(machines);
    const fed = makeMockFederation(panorama, { activeScopeMachineId: 'mch_0' });
    const roleAsset = buildSyntheticAssetForLocalItem(fed, 'role', 'mch_0', {
      roleId: 'role_local',
      name: '本地新角色',
      revision: 7,
      archived: false
    }) as PanoramaRoleAsset;
    expect(roleAsset.instances[0].definitionFingerprint).toBe('');
    expect(roleAsset.unknownMachineIds).toEqual([]);
    const skillAsset = buildSyntheticAssetForLocalItem(fed, 'skill', 'mch_0', {
      resourceId: 'res_local',
      name: 'local-skill',
      configuration: { slug: 'local-skill', sources: ['local'] },
      package: { format: 'sidera-skill-v1', packageHash: 'real_pkg_hash' },
      ownership: { kind: 'shared' },
      archived: false
    }) as PanoramaSkillAsset;
    expect(skillAsset.instances[0].packageHash).toBe('real_pkg_hash');
    const fakeSkillAsset = buildSyntheticAssetForLocalItem(fed, 'skill', 'mch_0', {
      resourceId: 'res_fake',
      name: 'fake-skill',
      package: { format: 'other', sha256: 'not-real' },
      archived: false
    }) as PanoramaSkillAsset;
    expect(fakeSkillAsset.instances[0].packageHash).toBeNull();

    // Synthetic role distribution must omit expectedFingerprint entirely.
    const distributeSpy = vi.fn(async (_input: any) => ({ sourceFingerprint: '', results: [{ machineId: 'mch_1', status: 'installed', targetObjectId: 'new' }] }));
    const appForSynthetic = makeBaseApp(
      makeMockFederation(panorama, { activeScopeMachineId: 'mch_0', distributeCatalog: distributeSpy }),
      { section: 'roles', key: 'role_local', roles: [], res: [], configs: [], rt: [], seed: {}, pulse: 0, refresh: vi.fn(), fresh: vi.fn(), pop: vi.fn(), close: vi.fn(), go: vi.fn() }
    );
    render(
      <ctx.Provider value={appForSynthetic}>
        <AssetDistributePopover kind="role" asset={roleAsset} sourceInstance={roleAsset.instances[0]} sourceMachineId="mch_0" />
      </ctx.Provider>
    );
    await flushMicrotasks();
    click([...document.querySelectorAll('.fedDistPop button')].find((b) => b.textContent?.includes('选择全部在线未装 (1)')));
    click([...document.querySelectorAll('.fedDistPop button')].find((b) => b.textContent?.includes('分发给已选 (1) 台')));
    await flushMicrotasks();
    expect(distributeSpy).toHaveBeenCalledTimes(1);
    expect('expectedFingerprint' in distributeSpy.mock.calls[0][0]).toBe(false);

    // Tab counts match filtered shelf (hidden ephemeral excluded) and missing key shows explicit message.
    const roleAssets: PanoramaRoleAsset[] = [
      {
        assetKey: 'role:regular',
        name: '常驻角色',
        description: '',
        avatar: null,
        ephemeral: false,
        installedCount: 1,
        applicableCount: 2,
        unknownMachineIds: [],
        hasVariantDiff: false,
        activeSessionCount: 0,
        instances: [roleInstance('mch_0', 'role_regular', 'fp')]
      },
      {
        assetKey: 'role:ephemeral',
        name: '临时角色',
        description: '',
        avatar: null,
        ephemeral: true,
        installedCount: 1,
        applicableCount: 2,
        unknownMachineIds: [],
        hasVariantDiff: false,
        activeSessionCount: 0,
        instances: [roleInstance('mch_0', 'role_eph2', 'fp', { archived: false })]
      },
      {
        assetKey: 'role:archived-only',
        name: '归档角色',
        description: '',
        avatar: null,
        ephemeral: false,
        installedCount: 0,
        applicableCount: 2,
        unknownMachineIds: [],
        hasVariantDiff: false,
        activeSessionCount: 0,
        instances: [roleInstance('mch_0', 'role_archived', 'fp', { archived: true })]
      }
    ];
    const uiPanorama = makePanorama(machines, { roleAssets });
    const roleBaseApp = (fedObj: FederationController, keyPath: string) =>
      makeBaseApp(fedObj, {
        section: 'roles',
        key: keyPath,
        roles: [
          {
            roleId: 'role_regular',
            name: '常驻角色',
            description: '',
            instructions: 'x',
            runtimeConfigId: 'rc1',
            revision: 1,
            archived: false,
            runnable: true,
            resources: []
          }
        ],
        res: [],
        configs: [{ runtimeConfigId: 'rc1', runtimeId: 'rt1', model: { providerId: 'p', modelId: 'm1' } }],
        rt: [{ runtimeId: 'rt1', kind: 'codex', brand: { name: 'Codex' }, capabilities: { permissionModes: { constraints: {} } } }],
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
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ok: true, data: [] })));
    function RoleTabsHarness() {
      const fedObj = useMockFederation(uiPanorama, { activeScopeMachineId: 'mch_0' });
      return (
        <ctx.Provider value={roleBaseApp(fedObj, 'role_regular')}>
          <Studio />
        </ctx.Provider>
      );
    }
    render(<RoleTabsHarness />);
    await flushMicrotasks();
    expect(container.textContent).toContain('使用中 1');
    expect(container.textContent).toContain('已归档 1');
    click(container.querySelector('.ephemeralToggleBtn'));
    expect(container.textContent).toContain('使用中 2');

    // Missing key on current machine shows explicit unavailable message (no mismatched fallback editor).
    function MissingKeyHarness() {
      const fedObj = useMockFederation(uiPanorama, { activeScopeMachineId: 'mch_0' });
      return (
        <ctx.Provider value={roleBaseApp(fedObj, 'role_missing_on_this_machine')}>
          <Studio />
        </ctx.Provider>
      );
    }
    render(<MissingKeyHarness />);
    await flushMicrotasks();
    expect(container.textContent).toContain('该机器暂无此实例');
    expect(container.querySelector('.fedAssetInstanceBar')).toBeNull();

    // Same-machine duplicate same-name instances stay reachable in the instance dropdown.
    const duplicateAsset: PanoramaRoleAsset = {
      assetKey: 'role:dup',
      name: 'dup-role',
      description: '',
      avatar: null,
      ephemeral: false,
      installedCount: 3,
      applicableCount: 3,
      unknownMachineIds: [],
      hasVariantDiff: false,
      activeSessionCount: 0,
      instances: [
        roleInstance('mch_0', 'role_dup_a', 'fp'),
        roleInstance('mch_0', 'role_dup_b', 'fp'),
        roleInstance('mch_1', 'role_dup_c', 'fp')
      ]
    };
    const dupOpenSpy = vi.fn();
    function DupHarness() {
      const fedObj = useMockFederation(makePanorama(machines, { roleAssets: [duplicateAsset] }), {
        activeScopeMachineId: 'mch_0',
        onOpenScopedTarget: dupOpenSpy,
        onNavigate: vi.fn()
      });
      return (
        <ctx.Provider
          value={makeBaseApp(fedObj, {
            section: 'roles',
            key: 'role_dup_a',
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
          })}
        >
          <AssetInstanceBar kind="role" asset={duplicateAsset} currentObjectId="role_dup_a" />
        </ctx.Provider>
      );
    }
    render(<DupHarness />);
    await flushMicrotasks();
    click(container.querySelector('.fedAssetInstanceBtn'));
    const dupOptions = [...document.querySelectorAll('.fedMachinePopup .fedInstanceOption')] as HTMLButtonElement[];
    expect(dupOptions).toHaveLength(3);
    expect(dupOptions[0].textContent).toContain('实例 role_dup_a');
    expect(dupOptions[1].textContent).toContain('实例 role_dup_b');
    click(dupOptions[1]);
    expect(dupOpenSpy).toHaveBeenCalledWith('mch_0', 'roles/role_dup_b', undefined);
  });

  it('R2-CR-12: MachineModal distinguishes clearing local browser override from resetting server default name', async () => {
    const status = makeSampleStatus();
    const basePanel = makePanorama(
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
    const localPrefs = { mch_mac: { label: '本地覆盖名', alias: '本地' } };
    const displayMap = computeMachineDisplayMap(
      basePanel.machines.map((m) => ({ machineId: m.machineId, label: m.label, alias: m.alias, hostname: m.hostname })),
      localPrefs
    );
    const clearSpy = vi.fn(async () => undefined);
    const resetSpy = vi.fn(async () => undefined);
    function ModalHarness() {
      const fed = useMockFederation(basePanel, {
        activeScopeMachineId: 'mch_vps',
        status,
        displayMap,
        localDisplayPrefs: localPrefs,
        onClearMachineDisplayPref: clearSpy,
        onResetMachineDisplayName: resetSpy
      });
      return (
        <ctx.Provider value={makeBaseApp(fed, { section: 'chats', mobile: false, refresh: vi.fn(), close: vi.fn(), pop: vi.fn() })}>
          <MachineFederationModal initialTab={0} />
        </ctx.Provider>
      );
    }
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ok: true, data: {} })));
    render(<ModalHarness />);
    await flushMicrotasks();
    const macRow = [...document.querySelectorAll('.fedMachineRow')].find((el) =>
      el.textContent?.includes('本地覆盖名')
    ) as HTMLElement;
    expect(macRow).not.toBeNull();
    click([...macRow.querySelectorAll('button')].find((b) => b.textContent?.includes('编辑名称')));
    const clearBtn = [...macRow.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('清除本地覆盖')
    ) as HTMLButtonElement;
    const resetBtn = [...macRow.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('恢复默认名称')
    ) as HTMLButtonElement;
    expect(clearBtn).not.toBeNull();
    expect(resetBtn).not.toBeNull();
    click(clearBtn);
    await flushMicrotasks();
    expect(clearSpy).toHaveBeenCalledWith('mch_mac');
    expect(resetSpy).not.toHaveBeenCalled();

    const csuRow = [...document.querySelectorAll('.fedMachineRow')].find((el) =>
      el.textContent?.includes('CSU')
    ) as HTMLElement;
    click([...csuRow.querySelectorAll('button')].find((b) => b.textContent?.includes('编辑名称')));
    const csuReset = [...csuRow.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('恢复默认名称')
    ) as HTMLButtonElement;
    expect(csuReset).not.toBeNull();
    click(csuReset);
    await flushMicrotasks();
    expect(resetSpy).toHaveBeenCalledWith('mch_csu');
  });
});

describe('H2 R2 REGRESSION — connections, chat grid, updates scope & UX static closures', () => {
  it('R2-CR-10 / UX-P2-01: /connections hides runtime update filter/badges; unreachable_unknown and credential visibility text are distinct', async () => {
    const machines = [
      makePanoramaMachine('mch_0', {
        label: '主工作台',
        isSelf: true,
        online: true,
        reachability: 'local',
        connectionsSummary: { mcpCount: 2, mcpIssueCount: 0, credentialCount: 2, memoryCount: 1, hasFullVisibility: true }
      }),
      makePanoramaMachine('mch_1', {
        label: '未知旧节点',
        online: false,
        reachability: 'unreachable_unknown',
        counts: { runtimeUpdateCount: 4, connectionIssueCount: null } as any,
        connectionsSummary: { mcpCount: 0, mcpIssueCount: 0, credentialCount: null, memoryCount: null, hasFullVisibility: false }
      })
    ];
    const panorama = makePanorama(machines);
    const selectSpy = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ok: true, data: [] })));
    function Harness() {
      const fed = useMockFederation(panorama, { activeScopeMachineId: 'mch_0', onSelectMachine: selectSpy });
      return (
        <ctx.Provider
          value={makeBaseApp(fed, {
            section: 'connections',
            key: 'connections',
            mobile: false,
            mob: vi.fn(),
            keys: [],
            mem: [],
            res: [],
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
          })}
        >
          <Connections />
        </ctx.Provider>
      );
    }
    render(<Harness />);
    await flushMicrotasks();
    const filterTexts = [...container.querySelectorAll('.fedSysFilterBtn')].map((b) => b.textContent || '');
    expect(filterTexts.join(' ')).not.toContain('可更新');
    const panelText = container.querySelector('.fedSysMachinePanel')?.textContent || '';
    expect(panelText).not.toContain('可更新');
    expect(panelText).not.toContain('更新 4');
    expect(panelText).toContain('异常 0 台');

    const unknownRow = container.querySelector('.fedSysMachineRow[data-machine-id="mch_1"]') as HTMLElement;
    expect(unknownRow.textContent).toContain('未知（未同步）');
    click(unknownRow);
    await flushMicrotasks();
    expect(selectSpy).toHaveBeenCalledWith('mch_1');
    const head = container.querySelector('.fedSystemsDetailHead')?.textContent || '';
    expect(head).toContain('未知（未同步）');
    expect(head).toContain('凭据 未知');
  });

  it('R2-CR-10: Fed chat view never leaks value 2 into app view; non-machine view honors 待处理 quick filter and out-of-range exclusion', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('task-space/summaries')) return jsonResponse({ ok: true, data: [] });
        if (url.includes('peer-bindings')) return jsonResponse({ ok: true, data: { bindings: {} } });
        return jsonResponse({ ok: true, data: [] });
      })
    );
    const panorama = makePanorama([
      makePanoramaMachine('mch_0', { label: '本机节点', isSelf: true, online: true, reachability: 'local' }),
      makePanoramaMachine('mch_1', { label: '远端节点', online: true })
    ]);
    const setViewSpy = vi.fn();
    const chats = [
      { chatId: 'chat_normal', title: '普通对话', directory: '/srv/a', status: 'active', updatedAt: '2026-12-16T05:00:00.000Z', needsAttention: false },
      { chatId: 'chat_need', title: '待处理对话', directory: '/srv/a', status: 'active', updatedAt: '2026-12-16T05:01:00.000Z', needsAttention: true }
    ];
    function Harness() {
      const fed = useMockFederation(panorama, { activeScopeMachineId: 'mch_0', onSelectMachine: vi.fn(), onOpenScopedTarget: vi.fn() });
      return (
        <ctx.Provider
          value={makeBaseApp(fed, {
            section: 'chats',
            sidebar: true,
            mobile: false,
            chats,
            current: undefined,
            roles: [],
            res: [],
            configs: [],
            rt: [],
            seed: {},
            visit: {},
            setView: setViewSpy,
            view: 0,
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
          })}
        >
          <Chat />
        </ctx.Provider>
      );
    }
    render(<Harness />);
    await flushMicrotasks();
    expect(container.querySelector('.fedChatTree')).not.toBeNull();
    // Clicking the already-selected 按机器 option must never write 2 into single-machine app view.
    click(container.querySelector('.side header .mode'));
    click([...document.querySelectorAll('.viewMenu button')].find((b) => b.textContent?.includes('按机器')));
    await flushMicrotasks();
    expect(setViewSpy).not.toHaveBeenCalledWith(2);
    // Switch to workspace view and use quick 待处理 filter.
    click(container.querySelector('.side header .mode'));
    click([...document.querySelectorAll('.viewMenu button')].find((b) => b.textContent?.includes('按工作区')));
    await flushMicrotasks();
    expect(setViewSpy).toHaveBeenCalledWith(0);
    expect(container.querySelector('.fedChatTree')).toBeNull();
    expect(container.textContent).toContain('普通对话');
    expect(container.textContent).toContain('待处理对话');
    click(container.querySelector('.fedRangeQuick'));
    await flushMicrotasks();
    expect(container.textContent).not.toContain('普通对话');
    expect(container.textContent).toContain('待处理对话');

    // Selecting only the other machine marks current active machine out-of-range and hides its local chats.
    click(container.querySelector('.fedRangeTrigger'));
    click(document.querySelector('.fedRangeAllBtn'));
    click(document.querySelector('.fedRangeOptionRow[data-machine-id="mch_1"] .fedRangeOption'));
    click([...document.querySelectorAll('.fedRangePop button')].find((b) => b.textContent?.includes('应用')));
    await flushMicrotasks();
    expect(container.querySelector('.fedOutOfRange')?.textContent).toContain('当前实例不在筛选内');
    expect(container.textContent).not.toContain('待处理对话');
  });

  it('R2-CR-11 / QA S2c-02 / UX-H2-P1-04/05: heartbeat freezes group order; offline rows have no pulse, adds disabled; collision codes are separate split spans', async () => {
    const machines = [
      makePanoramaMachine('mch_0', { label: '同名节点', hostname: 'same-a.local', isSelf: true, online: true, reachability: 'local' }),
      makePanoramaMachine('mch_1', {
        label: '同名节点',
        hostname: 'same-b.local',
        online: true,
        // force mch_1 visible via needs? keep none; pin chat
        chats: [
          {
            chatId: 'chat_pin',
            title: '跨机置顶',
            roleId: null,
            directory: null,
            topic: null,
            subtopic: null,
            branch: null,
            repoRoot: null,
            isWorktree: false,
            pinnedAt: '2026-12-16T05:00:00.000Z',
            status: 'active',
            runState: null,
            isRunning: false,
            needsAttention: false,
            updatedAt: '2026-12-16T05:00:00.000Z'
          }
        ]
      }),
      makePanoramaMachine('mch_2', {
        label: '离线快照机',
        hostname: 'offline.local',
        online: false,
        reachability: 'offline_snapshot',
        snapshotUpdatedAt: '2026-12-16T04:30:00.000Z',
        projects: [
          {
            projectKey: '/srv/off',
            directory: '/srv/off',
            displayName: '离线项目',
            activeDemandCount: 0,
            needsMeCount: 0,
            updatedAt: null
          }
        ],
        chats: [
          {
            chatId: 'chat_off_running',
            title: '离线快照旧运行',
            roleId: null,
            directory: '/srv/off',
            topic: null,
            subtopic: null,
            branch: null,
            repoRoot: '/srv/off',
            isWorktree: false,
            pinnedAt: null,
            status: 'active',
            runState: 'running',
            isRunning: true,
            needsAttention: true,
            updatedAt: '2026-12-16T04:00:00.000Z'
          }
        ]
      }),
      makePanoramaMachine('mch_3', { label: '普通节点甲', hostname: 'plain-a.local', online: true }),
      makePanoramaMachine('mch_4', { label: '普通节点乙', hostname: 'plain-b.local', online: true })
    ];
    const openSpy = vi.fn();
    function TreeHarness({ pano }: { pano: FederationPanorama }) {
      const fed = useMockFederation(pano, {
        activeScopeMachineId: 'mch_0',
        onOpenScopedTarget: openSpy,
        onNavigate: vi.fn()
      });
      return (
        <ctx.Provider
          value={makeBaseApp(fed, {
            section: 'chats',
            mobile: false,
            current: undefined,
            chats: [],
            roles: [],
            res: [],
            configs: [],
            rt: [],
            seed: {},
            work: {},
            unread: [],
            pulse: 0,
            refresh: vi.fn(),
            fresh: vi.fn(),
            pop: vi.fn(),
            close: vi.fn(),
            go: vi.fn()
          })}
        >
          <MachineChatGroups />
        </ctx.Provider>
      );
    }
    const panorama = makePanorama(machines);
    localStorage.clear();
    render(<TreeHarness pano={panorama} />);
    await flushMicrotasks();
    const groupOrder = () =>
      [...container.querySelectorAll('.fedMachineGroup')].map((g) => g.getAttribute('data-machine-id'));
    const before = groupOrder();
    expect(before).toEqual(['mch_0', 'mch_1', 'mch_3', 'mch_4', 'mch_2']);
    expect(container.querySelectorAll('.fedMachineGroup .fedCollisionCode').length).toBeGreaterThanOrEqual(2);
    const pinnedBadge = container.querySelector('.fedPinnedRow .fedMachineShortBadge') as HTMLElement;
    expect(pinnedBadge).not.toBeNull();
    expect(pinnedBadge.querySelector('.fedShortCode')?.textContent).toMatch(/^#[0-9a-f]{2,}$/);
    expect(container.querySelector('.fedPinnedRow')?.classList.contains('line')).toBe(true);

    // Heartbeat: mch_3 suddenly needs attention; computed priority would move it earlier, frozen order must not jump.
    const heartbeat = makePanorama(
      machines.map((m) =>
        m.machineId === 'mch_3'
          ? { ...m, counts: { ...m.counts, needsMeCount: 5 } }
          : m
      )
    );
    render(<TreeHarness pano={heartbeat} />);
    await flushMicrotasks();
    expect(groupOrder()).toEqual(before);

    // Offline group: expand, no live pulse, needs dot visible, both add buttons disabled.
    click(container.querySelector('.fedMachineGroup[data-machine-id="mch_2"] .fedMachineGroupHead'));
    const offlineGroup = container.querySelector('.fedMachineGroup[data-machine-id="mch_2"]') as HTMLElement;
    expect(offlineGroup.querySelector('.fedMachineChatRow')?.classList.contains('line')).toBe(true);
    expect(offlineGroup.querySelector('.fedMachineChatRow .pulse')).toBeNull();
    expect(offlineGroup.querySelector('.fedMachineChatRow .fedNeedDot')).not.toBeNull();
    expect((offlineGroup.querySelector('.fedMachineAddBtn') as HTMLButtonElement).disabled).toBe(true);
    expect((offlineGroup.querySelector('.fedProjectAddBtn') as HTMLButtonElement).disabled).toBe(true);
    expect(offlineGroup.textContent).toContain('上次待处理');
  });

  it('R2-CR-11 / UX-H2-P1-05: MachineRangeFilter renders separate non-shrinking collision codes and hostname second line', async () => {
    const machines = [
      makePanoramaMachine('mch_0', { label: '同名节点', hostname: 'same-a.local', isSelf: true, online: true, reachability: 'local' }),
      makePanoramaMachine('mch_1', { label: '同名节点', hostname: 'same-b.local', online: true })
    ];
    const panorama = makePanorama(machines);
    function Harness() {
      const fed = useMockFederation(panorama, { activeScopeMachineId: 'mch_0' });
      return (
        <ctx.Provider value={makeBaseApp(fed, { section: 'chats', mobile: false, seed: {}, pulse: 0, refresh: vi.fn(), fresh: vi.fn(), pop: vi.fn(), close: vi.fn(), go: vi.fn() })}>
          <MachineRangeFilter section="chats" />
        </ctx.Provider>
      );
    }
    render(<Harness />);
    await flushMicrotasks();
    click(container.querySelector('.fedRangeTrigger'));
    const rows = [...document.querySelectorAll('.fedRangeOptionRow')];
    expect(rows).toHaveLength(2);
    const codes = rows.map((r) => r.querySelector('.fedCollisionCode')?.textContent || '');
    expect(codes[0]).toMatch(/^#[0-9a-f]{2,}$/);
    expect(codes[1]).toMatch(/^#[0-9a-f]{2,}$/);
    expect(codes[0]).not.toBe(codes[1]);
    expect(rows[0].textContent).toContain('same-a.local');
    expect(rows[1].textContent).toContain('same-b.local');
  });

  it('R2 Updates: offline snapshot suppresses /ui-events SSE and update writes; scope switch resets singleton items/jobs and resubscribes', async () => {
    const createdEventSources: string[] = [];
    class CountingEventSource extends EventTarget {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSED = 2;
      readonly url: string;
      readyState = 1;
      constructor(url: string) {
        super();
        this.url = url;
        createdEventSources.push(url);
      }
      close() {
        this.readyState = 2;
      }
    }
    vi.stubGlobal('EventSource', CountingEventSource);
    const panorama = makePanorama([
      makePanoramaMachine('mch_0', { label: '在线机', isSelf: true, online: true, reachability: 'local' }),
      makePanoramaMachine('mch_1', {
        label: '离线机',
        online: false,
        reachability: 'offline_snapshot',
        snapshotUpdatedAt: '2026-12-16T04:30:00.000Z'
      })
    ]);
    const fetchCalls: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      fetchCalls.push(url);
      if (String(url).includes('/runtimes/updates')) {
        return jsonResponse({
          ok: true,
          data: {
            items: {},
            jobs: [
              {
                jobId: 'jobA',
                runtimeId: 'rt_a',
                kind: 'codex',
                status: 'failed',
                previousVersion: '1.0.0',
                migratedRuntimeConfigIds: [],
                queuedAt: '2026-12-16T00:00:00.000Z',
                strategyLabel: 'npm',
                displayCommand: 'npm i -g codex',
                errorMessage: '旧机失败'
              }
            ]
          }
        });
      }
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
    });
    vi.stubGlobal('fetch', fetchMock);
    const rt = [
      {
        runtimeId: 'rt_a',
        kind: 'codex',
        brand: { name: 'Codex', icons: {} },
        version: '1.0.0',
        executablePath: '/bin/codex',
        capabilities: { permissionModes: { constraints: {} } }
      }
    ];
    const makeRuntimeApp = (scopeKey: string, machineId: string, offline: boolean) => {
      const activeMachine = panorama.machines.find((m) => m.machineId === machineId) || panorama.machines[0];
      const fed = makeMockFederation(panorama, {
        activeScopeMachineId: machineId,
        activeScopeKey: scopeKey,
        activeMachineId: machineId === 'mch_0' ? null : machineId,
        activeMachine,
        isRemoteMachine: machineId !== 'mch_0',
        isOfflineSnapshot: offline
      });
      return makeBaseApp(fed, {
        section: 'runtimes',
        key: 'runtimes',
        mobile: false,
        mob: vi.fn(),
        rt,
        roles: [],
        configs: [],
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
    };
    function UpdatesHarness({ appValue }: { appValue: any }) {
      return (
        <ctx.Provider value={appValue}>
          <Runtime />
        </ctx.Provider>
      );
    }
    // 1) Offline snapshot: no /ui-events SSE, no updates fetch, write controls disabled.
    act(() => setActiveMachineScope('mch_1', undefined, true));
    render(<UpdatesHarness appValue={makeRuntimeApp('mch_off', 'mch_1', true)} />);
    await flushMicrotasks();
    expect(createdEventSources).toEqual([]);
    expect(fetchCalls.some((u) => u.includes('ui-events'))).toBe(false);
    expect(fetchCalls.some((u) => u.includes('runtimes/updates'))).toBe(false);
    const checkBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('离线快照只读')
    ) as HTMLButtonElement;
    expect(checkBtn).not.toBeUndefined();
    expect(checkBtn.disabled).toBe(true);

    // 2) Online scope A loads a failed job; switching to scope B resets singleton items/jobs immediately.
    let resolveScopeB!: (r: Response) => void;
    const scopeBPromise = new Promise<Response>((resolve) => {
      resolveScopeB = resolve;
    });
    let updatesCalls = 0;
    fetchMock.mockImplementation(async (url: string) => {
      fetchCalls.push(url);
      if (String(url).includes('/runtimes/updates')) {
        updatesCalls += 1;
        if (updatesCalls === 1) return jsonResponse({
          ok: true,
          data: {
            items: {},
            jobs: [
              {
                jobId: 'jobA',
                runtimeId: 'rt_a',
                kind: 'codex',
                status: 'failed',
                previousVersion: '1.0.0',
                migratedRuntimeConfigIds: [],
                queuedAt: '2026-12-16T00:00:00.000Z',
                strategyLabel: 'npm',
                displayCommand: 'npm i -g codex',
                errorMessage: '旧机失败'
              }
            ]
          }
        });
        return scopeBPromise;
      }
      if (String(url).includes('usage?')) {
        return jsonResponse({
          ok: true,
          data: {
            totals: { sessions: 0, requests: 0, succeeded: 0, failed: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheHitRate: null, costUsd: 0, cacheSavingsUsd: 0, unpricedRequests: 0 },
            availableProviders: [], byModel: [], byProvider: [], byRuntimeKind: [], byRole: [], series: []
          }
        });
      }
      return jsonResponse({ ok: true, data: { items: [], jobs: [] } });
    });
    act(() => setActiveMachineScope(null, undefined, false));
    createdEventSources.length = 0;
    render(<UpdatesHarness appValue={makeRuntimeApp('scopeA', 'mch_0', false)} />);
    await flushMicrotasks();
    expect(container.textContent).toContain('旧机失败');
    expect(createdEventSources.some((u) => u === '/api/ui-events')).toBe(true);

    act(() => setActiveMachineScope('mch_1', undefined, false));
    render(<UpdatesHarness appValue={makeRuntimeApp('scopeB', 'mch_1', false)} />);
    await flushMicrotasks();
    expect(container.textContent).not.toContain('旧机失败');
    expect(updatesCalls).toBeGreaterThanOrEqual(2);
    expect(createdEventSources.some((u) => u === '/api/m/mch_1/ui-events')).toBe(true);
    await act(async () => {
      resolveScopeB(jsonResponse({ ok: true, data: { items: {}, jobs: [] } }));
    });
    await flushMicrotasks();
    expect(container.textContent).not.toContain('旧机失败');
  });

  it('R2-UX static: 800px breakpoint, hamb safe gutter, touch sizes, focus offsets, reduced motion and split short code rules exist', () => {
    const css = readFileSync(join(FED_ROOT, 'federation.css'), 'utf8');
    expect(css).not.toMatch(/max-width:\s*820px/);
    expect(css).toMatch(/\.fedStage:not\(:has\(\.fedOfflineBanner\)\)[\s\S]*margin-left:\s*32px/);
    expect(css).toMatch(/\.fedRangePopFixedFoot\s*>\s*button\.border[\s\S]*min-height:\s*44px/);
    expect(css).toMatch(/\.fedDistHead\s+\.icon\s*\{[\s\S]*?min-height:\s*40px/);
    expect(css).toMatch(/\.fedDistSelectAllMissing\s*\{[\s\S]*?min-height:\s*40px/);
    expect(css).toMatch(/\.fedDistTargetLabel\s*\{[\s\S]*?min-height:\s*42px/);
    expect(css).toMatch(/\.fedDistOverwrite\s*\{[\s\S]*?min-height:\s*40px/);
    expect(css).toMatch(/\.fedConnCompactTypes button\s*\{[\s\S]*?min-height:\s*40px/);
    expect(css).toMatch(/\.fedDisplayEditBox input\s*\{[\s\S]*?min-height:\s*40px/);
    expect(css).toMatch(/outline-offset:\s*-2px/);
    expect(css).toMatch(/outline-offset:\s*-1px/);
    expect(css).toMatch(/\.fedShortCode\s*\{[\s\S]*?flex:\s*none/);
    expect(css).toMatch(/\.fedRangeQuick\s*\{[\s\S]*?justify-content:\s*center/);
    expect(css).toMatch(/@container\s*\(max-width:\s*600px\)/);
    expect(css).toMatch(/\.fedMachineRow\.editing\s+\.fedMachineMain\s*\{[\s\S]*?flex:\s*1 1 100%/);
    const lastMedia = css.lastIndexOf('@media (prefers-reduced-motion: reduce)');
    expect(lastMedia).toBeGreaterThan(0);
    const rmBlock = css.slice(lastMedia);
    for (const sel of ['.fedRangeTrigger', '.fedRangeQuick', '.fedMachineGroupHead', '.fedAssetInstanceBtn', '.fedRuntimeBrandRow']) {
      expect(rmBlock).toContain(sel);
    }
    expect(css.trim().endsWith('}')).toBe(true);
  });
});

describe('H2 R2 REGRESSION — real <App /> TargetMachinePicker remount end-to-end', () => {
  async function settle(rounds = 60) {
    for (let i = 0; i < rounds; i++) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  }

  it('R2-CR-01 / QA S2c-06 B & C: switching target after project + or single-machine filter stays on target, clears old seed dir/role and keeps draft', async () => {
    const prevMatchMedia = window.matchMedia;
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
    Element.prototype.scrollIntoView = vi.fn();
    class MockEventSource extends EventTarget {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSED = 2;
      readonly url: string;
      readyState = 1;
      onopen: ((ev: Event) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      constructor(url: string) {
        super();
        this.url = url;
      }
      close() {
        this.readyState = 2;
      }
    }
    vi.stubGlobal('EventSource', MockEventSource);
    const baseStatus = makeSampleStatus();
    const selfMachine = {
      ...baseStatus.self,
      machineId: 'mch_0',
      label: '研发主工作站',
      hostname: 'main-ws.local',
      platform: 'linux',
      isSelf: true,
      online: true
    };
    const fedMachine07 = {
      ...baseStatus.machines[1],
      machineId: 'mch_1',
      label: 'gpu-node-07.internal',
      hostname: 'gpu-node-07.internal',
      platform: 'linux',
      isSelf: false,
      online: true,
      hasSnapshot: true,
      snapshotUpdatedAt: null
    };
    const fedMachine08 = {
      ...baseStatus.machines[1],
      machineId: 'mch_2',
      label: 'gpu-node-08.internal',
      hostname: 'gpu-node-08.internal',
      platform: 'linux',
      isSelf: false,
      online: true,
      hasSnapshot: true,
      snapshotUpdatedAt: null
    };
    const fedStatus: FederationStatus = {
      ...baseStatus,
      self: selfMachine,
      machines: [selfMachine, fedMachine07, fedMachine08]
    };
    const panorama = makePanorama(
      [
        makePanoramaMachine('mch_0', {
          label: '研发主工作站',
          hostname: 'main-ws.local',
          isSelf: true,
          online: true,
          reachability: 'local',
          projects: [
            {
              projectKey: '/srv/home',
              directory: '/srv/home',
              displayName: '主工作站项目',
              activeDemandCount: 0,
              needsMeCount: 0,
              updatedAt: null
            }
          ]
        }),
        makePanoramaMachine('mch_1', {
          label: 'gpu-node-07.internal',
          hostname: 'gpu-node-07.internal',
          online: true,
          projects: [
            {
              projectKey: '/srv/gpu07/train',
              directory: '/srv/gpu07/train',
              displayName: 'gpu-train',
              activeDemandCount: 0,
              needsMeCount: 0,
              updatedAt: null
            }
          ],
          chats: [
            {
              chatId: 'chat_gpu07',
              title: 'GPU 07 待处理对话',
              roleId: 'role_gpu07',
              directory: '/srv/gpu07/train',
              topic: null,
              subtopic: null,
              branch: null,
              repoRoot: '/srv/gpu07/train',
              isWorktree: false,
              pinnedAt: null,
              status: 'active',
              runState: null,
              isRunning: false,
              needsAttention: true,
              updatedAt: '2026-12-16T05:00:00.000Z'
            }
          ]
        }),
        makePanoramaMachine('mch_2', {
          label: 'gpu-node-08.internal',
          hostname: 'gpu-node-08.internal',
          online: true
        })
      ],
      { isFederated: true }
    );
    const rolesByMachine: Record<string, any[]> = {
      mch_0: [{ roleId: 'role_home', name: 'home-agent', description: '', instructions: 'x', runtimeConfigId: 'rc1', revision: 1, archived: false, runnable: true, resources: [] }],
      mch_1: [{ roleId: 'role_gpu07', name: 'beta-99', description: '', instructions: 'x', runtimeConfigId: 'rc1', revision: 1, archived: false, runnable: true, resources: [] }],
      mch_2: [{ roleId: 'role_gpu08', name: 'gamma-08', description: '', instructions: 'x', runtimeConfigId: 'rc1', revision: 1, archived: false, runnable: true, resources: [] }]
    };
    const scopeOf = (url: string): string => {
      const m = /^\/api\/m\/([^/]+)\//.exec(url);
      return m ? decodeURIComponent(m[1]) : 'mch_0';
    };
    const pathOf = (url: string): string => {
      const m = /^\/api\/m\/[^/]+(\/.*)$/.exec(url);
      return m ? m[1] : url.replace(/^\/api/, '');
    };
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const path = pathOf(url);
      const scope = scopeOf(url);
      calls.push(`${method} ${url}`);
      if (url === '/api/remote/status') {
        return jsonResponse({
          ok: true,
          data: {
            authenticated: true,
            authMode: 'local_loopback',
            remoteEnabled: false,
            machineId: 'mch_0',
            machineLabel: '研发主工作站'
          }
        });
      }
      if (url === '/api/federation/status') return jsonResponse({ ok: true, data: fedStatus });
      if (url === '/api/federation/panorama') return jsonResponse({ ok: true, data: panorama });
      if (path.startsWith('/roles')) return jsonResponse({ ok: true, data: rolesByMachine[scope] ?? [] });
      if (path.startsWith('/runtime-configs')) {
        return jsonResponse({
          ok: true,
          data: [{ runtimeConfigId: 'rc1', runtimeId: 'rt1', model: { providerId: 'p', modelId: 'm1' } }]
        });
      }
      if (path === '/runtimes') {
        return jsonResponse({
          ok: true,
          data: [
            {
              runtimeId: 'rt1',
              kind: 'codex',
              brand: { name: 'Codex', icons: {} },
              version: '1.0.0',
              executablePath: '/bin/codex',
              capabilities: { permissionModes: { constraints: {} } }
            }
          ],
          preferences: {}
        });
      }
      if (path === '/local-apps') return jsonResponse({ ok: true, data: { apps: [] } });
      if (path.startsWith('/chats') && method === 'POST') {
        return jsonResponse({ ok: true, data: { chatId: 'chat_created', revision: 1 } }, 201);
      }
      if (path.startsWith('/chats')) return jsonResponse({ ok: true, data: [] });
      if (path.startsWith('/task-space/summaries')) return jsonResponse({ ok: true, data: [] });
      if (path.startsWith('/cli/worktrees/peer-bindings')) return jsonResponse({ ok: true, data: { bindings: {} } });
      if (path.includes('auth-status')) return jsonResponse({ ok: true, data: { models: [] } });
      return jsonResponse({ ok: true, data: [] });
    });
    vi.stubGlobal('fetch', fetchMock);
    history.replaceState({}, '', '/chats');
    sessionStorage.clear();
    localStorage.clear();
    render(<App />);
    await settle();
    expect(document.body.textContent).not.toContain('正在连接本地工作台');
    expect(container.querySelector('.fedChatTree')).not.toBeNull();

    // Scenario B: enter via gpu-train project + (seed.machineId=mch_1 + seed.directory=/srv/gpu07/train).
    const projectAddBtn = [
      ...container.querySelectorAll<HTMLButtonElement>('button')
    ].find((b) => b.getAttribute('aria-label') === '在 gpu-train 新建对话') as HTMLButtonElement;
    expect(projectAddBtn).not.toBeUndefined();
    click(projectAddBtn);
    await settle();
    expect(location.pathname).toBe('/chats/new');
    let pickerBtn = container.querySelector('.fedTargetPickerBtn') as HTMLButtonElement;
    expect(pickerBtn).not.toBeNull();
    expect(pickerBtn.textContent).toContain('在 gpu-node-07.internal');
    expect(container.querySelector('.roleName')?.textContent).toContain('beta-99');
    expect(container.textContent).toContain('train');
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    setInputValue(textarea, 'beta-99 草稿保留');
    await settle();
    expect(sessionStorage.getItem('draftnew')).toBe('beta-99 草稿保留');

    click(pickerBtn);
    const optionsB = [...document.querySelectorAll('.fedTargetPop .fedTargetOption')] as HTMLButtonElement[];
    const option08 = optionsB.find((b) => b.textContent?.includes('gpu-node-08.internal')) as HTMLButtonElement;
    expect(option08).not.toBeUndefined();
    click(option08);
    await settle();
    expect(location.pathname).toBe('/chats/new');
    pickerBtn = container.querySelector('.fedTargetPickerBtn') as HTMLButtonElement;
    expect(pickerBtn.textContent).toContain('在 gpu-node-08.internal');
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('beta-99 草稿保留');
    expect(sessionStorage.getItem('draftnew')).toBe('beta-99 草稿保留');
    expect(container.querySelector('.roleName')?.textContent).toContain('gamma-08');
    expect(container.querySelector('.welcome')?.textContent).toContain('选择工作目录');
    expect(container.querySelector('.welcome')?.textContent).not.toContain('train');
    expect(calls.some((c) => c.startsWith('GET /api/m/mch_2/roles'))).toBe(true);

    // Scenario C: single-machine range filter -> global + -> switch target to gpu07, filter preserved, no bounce.
    render(null);
    await settle(10);
    calls.length = 0;
    history.replaceState({}, '', '/chats');
    sessionStorage.clear();
    localStorage.clear();
    render(<App />);
    await settle();
    // Select only mch_0 in range filter.
    click(container.querySelector('.fedRangeTrigger'));
    click(document.querySelector('.fedRangeAllBtn'));
    click(document.querySelector('.fedRangeOptionRow[data-machine-id="mch_0"] .fedRangeOption'));
    click([...document.querySelectorAll('.fedRangePop button')].find((b) => b.textContent?.includes('应用')));
    await settle();
    const triggerAfterFilter = container.querySelector('.fedRangeTrigger')?.textContent || '';
    expect(triggerAfterFilter).not.toContain('全部 (3)');
    const globalNewBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.getAttribute('aria-label') === '新建对话'
    ) as HTMLButtonElement;
    expect(globalNewBtn).not.toBeUndefined();
    click(globalNewBtn);
    await settle();
    expect(location.pathname).toBe('/chats/new');
    pickerBtn = container.querySelector('.fedTargetPickerBtn') as HTMLButtonElement;
    expect(pickerBtn.textContent).toContain('在 研发主工作站');
    const textareaC = container.querySelector('textarea') as HTMLTextAreaElement;
    setInputValue(textareaC, '本地草稿保留');
    await settle();
    click(pickerBtn);
    const optionsC = [...document.querySelectorAll('.fedTargetPop .fedTargetOption')] as HTMLButtonElement[];
    const option07 = optionsC.find((b) => b.textContent?.includes('gpu-node-07.internal')) as HTMLButtonElement;
    expect(option07).not.toBeUndefined();
    click(option07);
    await settle();
    expect(location.pathname).toBe('/chats/new');
    pickerBtn = container.querySelector('.fedTargetPickerBtn') as HTMLButtonElement;
    expect(pickerBtn.textContent).toContain('在 gpu-node-07.internal');
    expect(pickerBtn.textContent).not.toContain('研发主工作站');
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('本地草稿保留');
    // Range filter state persists independently from the active editing scope.
    const triggerAfterSwitch = container.querySelector('.fedRangeTrigger')?.textContent || '';
    expect(triggerAfterSwitch).not.toContain('全部 (3)');
    expect(triggerAfterSwitch).toBe(triggerAfterFilter);
    expect(container.querySelector('.roleName')?.textContent).toContain('beta-99');
    expect(calls.some((c) => c.startsWith('GET /api/m/mch_1/roles'))).toBe(true);
    if (prevMatchMedia) {
      Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: prevMatchMedia });
    }
  });
});

describe('H2 R3 REGRESSION — updates submit scope, partial distribution receipts & full-row chat buttons', () => {
  const usageEmpty = {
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
  };

  it('R3-CR-01: delayed batch POST from scope A silently discards resolved/rejected results after switching to offline machine B', async () => {
    const createdEventSources: string[] = [];
    class CountingEventSource extends EventTarget {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSED = 2;
      readonly url: string;
      readyState = 1;
      constructor(url: string) {
        super();
        this.url = url;
        createdEventSources.push(url);
      }
      close() {
        this.readyState = 2;
      }
    }
    vi.stubGlobal('EventSource', CountingEventSource);
    const panorama = makePanorama([
      makePanoramaMachine('mch_0', { label: '在线机 A', isSelf: true, online: true, reachability: 'local' }),
      makePanoramaMachine('mch_1', {
        label: '离线机 B',
        online: false,
        reachability: 'offline_snapshot',
        snapshotUpdatedAt: '2026-12-16T04:30:00.000Z'
      })
    ]);
    const updateItem = {
      status: 'update_available',
      updateAvailable: true,
      canOneClickUpdate: true,
      latestVersion: '2.0.0',
      installedVersion: '1.0.0'
    };
    const pendingPosts: Array<{ resolve: (r: Response) => void; reject: (e: any) => void; body: any }> = [];
    const calls: string[] = [];
    let serverJobs: any[] = [];
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url}`);
      if (url.includes('/runtimes/updates') && method === 'GET') {
        return Promise.resolve(jsonResponse({ ok: true, data: { items: { rt_a: updateItem }, jobs: serverJobs } }));
      }
      if (url.includes('/runtimes/updates/batch') && method === 'POST') {
        return new Promise<Response>((resolve, reject) => {
          pendingPosts.push({
            resolve,
            reject,
            body: JSON.parse(String(init?.body || '{}'))
          });
        });
      }
      if (url.includes('usage?')) return Promise.resolve(jsonResponse({ ok: true, data: usageEmpty }));
      return Promise.resolve(jsonResponse({ ok: true, data: { items: [], jobs: [] } }));
    });
    vi.stubGlobal('fetch', fetchMock);
    const rt = [
      {
        runtimeId: 'rt_a',
        kind: 'codex',
        brand: { name: 'Codex', icons: {} },
        version: '1.0.0',
        executablePath: '/bin/codex',
        capabilities: { permissionModes: { constraints: {} } }
      }
    ];
    const makeApp = (scopeKey: string, machineId: string, offline: boolean) => {
      const activeMachine = panorama.machines.find((m) => m.machineId === machineId) || panorama.machines[0];
      const fed = makeMockFederation(panorama, {
        activeScopeMachineId: machineId,
        activeScopeKey: scopeKey,
        activeMachineId: machineId === 'mch_0' ? null : machineId,
        activeMachine,
        isRemoteMachine: machineId !== 'mch_0',
        isOfflineSnapshot: offline
      });
      return makeBaseApp(fed, {
        section: 'runtimes',
        key: 'runtimes',
        mobile: false,
        mob: vi.fn(),
        rt,
        roles: [],
        configs: [],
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
    };
    function Harness({ appValue }: { appValue: any }) {
      return (
        <ctx.Provider value={appValue}>
          <Runtime />
          <ConfirmHost />
        </ctx.Provider>
      );
    }
    const findButton = (text: string) =>
      [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(text)) as HTMLButtonElement | undefined;
    const confirmBatch = async () => {
      click(findButton('全部更新 (1)'));
      await flushMicrotasks();
      const confirmBtn = [...document.querySelectorAll('.confirmBox button')].find((b) =>
        b.textContent?.includes('开始更新')
      ) as HTMLButtonElement;
      expect(confirmBtn).not.toBeUndefined();
      click(confirmBtn);
      await flushMicrotasks();
    };

    // 1) A delayed batch resolves after switching to offline B -> zero A jobs/errors/SSE.
    act(() => setActiveMachineScope(null, undefined, false));
    render(<Harness appValue={makeApp('r3-cr01-A-resolve', 'mch_0', false)} />);
    await flushMicrotasks();
    await confirmBatch();
    expect(pendingPosts).toHaveLength(1);
    expect(pendingPosts[0].body).toEqual({ runtimeIds: ['rt_a'] });

    act(() => setActiveMachineScope('mch_1', undefined, true));
    render(<Harness appValue={makeApp('r3-cr01-B-off-resolve', 'mch_1', true)} />);
    await flushMicrotasks();
    expect(container.querySelectorAll('.updateReceipt')).toHaveLength(0);
    const eventsBeforeResolve = createdEventSources.length;
    const callsBeforeResolve = calls.length;
    notices.length = 0;
    await act(async () => {
      pendingPosts[0].resolve(
        jsonResponse({
          ok: true,
          data: {
            jobs: [
              {
                jobId: 'jobOldA',
                runtimeId: 'rt_a',
                kind: 'codex',
                status: 'running',
                previousVersion: '1.0.0',
                migratedRuntimeConfigIds: [],
                queuedAt: '2026-12-16T00:00:00.000Z',
                strategyLabel: 'npm'
              }
            ]
          }
        })
      );
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(container.querySelectorAll('.updateReceipt')).toHaveLength(0);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(notices).toEqual([]);
    expect(createdEventSources.length).toBe(eventsBeforeResolve);
    expect(calls.slice(callsBeforeResolve).some((c) => c.includes('ui-events'))).toBe(false);
    expect(calls.slice(callsBeforeResolve).some((c) => c.includes('runtimes/updates'))).toBe(false);

    // 2) A delayed batch rejects after switching to offline B -> zero A error notice/alert.
    act(() => setActiveMachineScope(null, undefined, false));
    render(<Harness appValue={makeApp('r3-cr01-A-reject', 'mch_0', false)} />);
    await flushMicrotasks();
    await confirmBatch();
    expect(pendingPosts).toHaveLength(2);

    act(() => setActiveMachineScope('mch_1', undefined, true));
    render(<Harness appValue={makeApp('r3-cr01-B-off-reject', 'mch_1', true)} />);
    await flushMicrotasks();
    const eventsBeforeReject = createdEventSources.length;
    notices.length = 0;
    await act(async () => {
      pendingPosts[1].reject(Object.assign(new Error('A reject'), { status: 500 }));
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(notices).toEqual([]);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelectorAll('.updateReceipt')).toHaveLength(0);
    expect(createdEventSources.length).toBe(eventsBeforeReject);
    expect(serverJobs).toEqual([]);
  });

  it('R3-CR-01: old scope A POST finally does not clear same-runtimeId pending submitted by online scope B', async () => {
    class CountingEventSource extends EventTarget {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSED = 2;
      readonly url: string;
      readyState = 1;
      constructor(url: string) {
        super();
        this.url = url;
      }
      close() {
        this.readyState = 2;
      }
    }
    vi.stubGlobal('EventSource', CountingEventSource);
    const panorama = makePanorama([
      makePanoramaMachine('mch_0', { label: '在线机 A', isSelf: true, online: true, reachability: 'local' }),
      makePanoramaMachine('mch_1', { label: '在线机 B', online: true })
    ]);
    const updateItem = {
      status: 'update_available',
      updateAvailable: true,
      canOneClickUpdate: true,
      latestVersion: '2.0.0',
      installedVersion: '1.0.0'
    };
    const pendingPosts: Array<{ resolve: (r: Response) => void; reject: (e: any) => void; body: any }> = [];
    let serverJobs: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.includes('/runtimes/updates') && method === 'GET') {
          return Promise.resolve(jsonResponse({ ok: true, data: { items: { rt_a: updateItem }, jobs: serverJobs } }));
        }
        if (url.includes('/runtimes/updates/batch') && method === 'POST') {
          return new Promise<Response>((resolve, reject) => {
            pendingPosts.push({ resolve, reject, body: JSON.parse(String(init?.body || '{}')) });
          });
        }
        if (url.includes('usage?')) return Promise.resolve(jsonResponse({ ok: true, data: usageEmpty }));
        return Promise.resolve(jsonResponse({ ok: true, data: { items: [], jobs: [] } }));
      })
    );
    const rt = [
      {
        runtimeId: 'rt_a',
        kind: 'codex',
        brand: { name: 'Codex', icons: {} },
        version: '1.0.0',
        executablePath: '/bin/codex',
        capabilities: { permissionModes: { constraints: {} } }
      }
    ];
    const makeApp = (scopeKey: string, machineId: string) => {
      const activeMachine = panorama.machines.find((m) => m.machineId === machineId) || panorama.machines[0];
      const fed = makeMockFederation(panorama, {
        activeScopeMachineId: machineId,
        activeScopeKey: scopeKey,
        activeMachineId: machineId === 'mch_0' ? null : machineId,
        activeMachine,
        isRemoteMachine: machineId !== 'mch_0',
        isOfflineSnapshot: false
      });
      return makeBaseApp(fed, {
        section: 'runtimes',
        key: 'runtimes',
        mobile: false,
        mob: vi.fn(),
        rt,
        roles: [],
        configs: [],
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
    };
    function Harness({ appValue }: { appValue: any }) {
      return (
        <ctx.Provider value={appValue}>
          <Runtime />
          <ConfirmHost />
        </ctx.Provider>
      );
    }
    const findButton = (text: string) =>
      [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(text)) as HTMLButtonElement | undefined;
    const confirmBatch = async () => {
      click(findButton('全部更新 (1)'));
      await flushMicrotasks();
      const confirmBtn = [...document.querySelectorAll('.confirmBox button')].find((b) =>
        b.textContent?.includes('开始更新')
      ) as HTMLButtonElement;
      click(confirmBtn);
      await flushMicrotasks();
    };

    act(() => setActiveMachineScope(null, undefined, false));
    render(<Harness appValue={makeApp('r3-cr01b-A', 'mch_0')} />);
    await flushMicrotasks();
    await confirmBatch();
    expect(pendingPosts).toHaveLength(1);

    act(() => setActiveMachineScope('mch_1', undefined, false));
    render(<Harness appValue={makeApp('r3-cr01b-B', 'mch_1')} />);
    await flushMicrotasks();
    expect(findButton('全部更新 (1)')).not.toBeUndefined();
    await confirmBatch();
    expect(pendingPosts).toHaveLength(2);
    expect(pendingPosts[1].body).toEqual({ runtimeIds: ['rt_a'] });
    expect(findButton('全部更新 (0)')?.disabled).toBe(true);

    notices.length = 0;
    await act(async () => {
      pendingPosts[0].reject(Object.assign(new Error('old A failed'), { status: 500 }));
      await Promise.resolve();
    });
    await flushMicrotasks();
    // B's same-runtimeId pending must still be active (count remains 0), with no stale A error.
    expect(findButton('全部更新 (0)')?.disabled).toBe(true);
    expect(findButton('全部更新 (1)')).toBeUndefined();
    expect(notices).toEqual([]);
    expect(container.querySelector('[role="alert"]')).toBeNull();

    const jobB = {
      jobId: 'jobB',
      runtimeId: 'rt_a',
      kind: 'codex',
      status: 'running',
      previousVersion: '1.0.0',
      migratedRuntimeConfigIds: [],
      queuedAt: '2026-12-16T00:00:00.000Z',
      strategyLabel: 'npm'
    };
    serverJobs = [jobB];
    await act(async () => {
      pendingPosts[1].resolve(jsonResponse({ ok: true, data: { jobs: [jobB] } }));
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(container.querySelectorAll('.updateReceipt').length).toBeGreaterThanOrEqual(1);
    expect(container.querySelector('.updateQueue')?.textContent).toContain('正在更新');
  });

  it('R3-CR-02: multi-batch distribution failure keeps completed batch receipts, clears previous result, reports unsent targets and removes landed targets from selection', async () => {
    const machines = [
      makePanoramaMachine('mch_0', { label: '源机器', isSelf: true, online: true, reachability: 'local' }),
      makePanoramaMachine('mch_1', { label: '目标一', online: true }),
      makePanoramaMachine('mch_2', { label: '目标二', online: true })
    ];
    const panorama = makePanorama(machines);
    const inst = (machineId: string, roleId: string, fp: string) => ({
      machineId,
      roleId,
      name: 'ego-browser',
      definitionFingerprint: fp,
      runtimeLabel: 'Codex',
      missingSkillCount: 0,
      activeSessionCount: 0,
      archived: false,
      isSnapshot: false,
      updatedAt: '2026-12-16T05:00:00.000Z'
    });
    const asset: PanoramaRoleAsset = {
      assetKey: 'role:ego-browser',
      name: 'ego-browser',
      description: '',
      avatar: null,
      ephemeral: false,
      installedCount: 2,
      applicableCount: 3,
      unknownMachineIds: [],
      hasVariantDiff: true,
      activeSessionCount: 0,
      instances: [inst('mch_0', 'role_src', 'fp1'), inst('mch_2', 'role_diff', 'fp2')]
    };
    const calls: any[] = [];
    const distributeSpy = vi.fn(async (input: any) => {
      calls.push(input);
      if (calls.length === 1) {
        // First complete submission creates the pre-existing old result.
        return {
          sourceFingerprint: 'fp1',
          results: [{ machineId: 'mch_1', status: 'installed', targetObjectId: 'old_t', message: '旧批次回执' }]
        };
      }
      if (calls.length === 2) {
        // Second submission: first batch (create_only missing) succeeds.
        return {
          sourceFingerprint: 'fp1',
          results: [
            {
              machineId: 'mch_1',
              status: 'installed',
              targetObjectId: 'new_t1',
              message: '第一批成功回执',
              warnings: ['第一批绑定技能已补齐']
            }
          ]
        };
      }
      if (calls.length === 3) {
        // Second submission: second batch (overwrite_confirmed diff) fails.
        throw Object.assign(new Error('源指纹已变化，请刷新后重试'), {
          status: 409,
          code: 'source_fingerprint_changed'
        });
      }
      return {
        sourceFingerprint: 'fp1',
        results: [{ machineId: 'mch_2', status: 'updated', targetObjectId: 'retry_t2', message: '重试成功回执' }]
      };
    });
    const appValue = makeBaseApp(
      makeMockFederation(panorama, { activeScopeMachineId: 'mch_0', distributeCatalog: distributeSpy }),
      { section: 'roles', key: 'role_src', roles: [], res: [], configs: [], rt: [], seed: {}, pulse: 0, refresh: vi.fn(), fresh: vi.fn(), pop: vi.fn(), close: vi.fn(), go: vi.fn() }
    );
    render(
      <ctx.Provider value={appValue}>
        <AssetDistributePopover
          kind="role"
          asset={asset}
          sourceInstance={asset.instances[0]}
          sourceMachineId="mch_0"
        />
      </ctx.Provider>
    );
    await flushMicrotasks();
    let pop = document.querySelector('.fedDistPop') as HTMLElement;
    // First submission (missing mch_1 only) establishes old result.
    click([...pop.querySelectorAll('button')].find((b) => b.textContent?.includes('选择全部在线未装 (1)')) as HTMLButtonElement);
    click([...pop.querySelectorAll('button')].find((b) => b.textContent?.includes('分发给已选 (1) 台')) as HTMLButtonElement);
    await flushMicrotasks();
    expect(pop.querySelector('.fedDistReceipts')?.textContent).toContain('旧批次回执');

    // Second submission: select missing mch_1 (still checked) + confirmed diff mch_2.
    const m2Row = pop.querySelector('.fedDistTargetRow[data-machine-id="mch_2"]') as HTMLElement;
    const m2Checkbox = m2Row.querySelector('input[type="checkbox"]') as HTMLInputElement;
    click(m2Checkbox);
    const overwriteCheckbox = [...m2Row.querySelectorAll('input[type="checkbox"]')][1] as HTMLInputElement;
    click(overwriteCheckbox);
    const m1Checkbox = pop.querySelector('.fedDistTargetRow[data-machine-id="mch_1"] input[type="checkbox"]') as HTMLInputElement;
    expect(m1Checkbox.checked).toBe(true);
    expect(pop.textContent).toContain('分发给已选 (2) 台');
    click([...pop.querySelectorAll('button')].find((b) => b.textContent?.includes('分发给已选 (2) 台')) as HTMLButtonElement);
    await flushMicrotasks();
    expect(distributeSpy).toHaveBeenCalledTimes(3);
    pop = document.querySelector('.fedDistPop') as HTMLElement;

    // Old result cleared; first completed batch receipts retained; second batch error + unsent target clear.
    const receipts = pop.querySelector('.fedDistReceipts')?.textContent || '';
    expect(receipts).not.toContain('旧批次回执');
    expect(receipts).toContain('第一批成功回执');
    expect(receipts).toContain('第一批绑定技能已补齐');
    const alertText = pop.querySelector('[role="alert"]')?.textContent || '';
    expect(alertText).toContain('第 2/2 批失败');
    expect(alertText).toContain('源指纹已变化');
    expect(alertText).toContain('source_fingerprint_changed');
    expect(alertText).toContain('未完成目标');
    expect(alertText).toContain('mch_2');
    // Completed mch_1 removed from selection; remaining uncompleted mch_2 stays checked.
    const m1After = pop.querySelector('.fedDistTargetRow[data-machine-id="mch_1"] input[type="checkbox"]') as HTMLInputElement;
    expect(m1After.checked).toBe(false);
    const m2After = pop.querySelector('.fedDistTargetRow[data-machine-id="mch_2"] input[type="checkbox"]') as HTMLInputElement;
    expect(m2After.checked).toBe(true);
    expect(pop.textContent).toContain('分发给已选 (1) 台');

    // Retry only sends the remaining mch_2 overwrite batch; completed mch_1 is never re-submitted.
    click([...pop.querySelectorAll('button')].find((b) => b.textContent?.includes('分发给已选 (1) 台')) as HTMLButtonElement);
    await flushMicrotasks();
    expect(distributeSpy).toHaveBeenCalledTimes(4);
    expect(distributeSpy.mock.calls[3][0].toMachineIds).toEqual(['mch_2']);
    expect(distributeSpy.mock.calls[3][0].mode).toBe('overwrite_confirmed');
    expect(document.querySelector('.fedDistPop .fedDistReceipts')?.textContent).toContain('重试成功回执');
  });

  it('R3-UX-P1-04: chat rows and pinned rows use one full-size native button containing status dots, title and trailing badge', async () => {
    const mkChat = (chatId: string, title: string, extra: Record<string, any> = {}) => ({
      chatId,
      title,
      roleId: null,
      directory: null,
      topic: null,
      subtopic: null,
      branch: null,
      repoRoot: null,
      isWorktree: false,
      pinnedAt: null,
      status: 'active',
      runState: null,
      isRunning: false,
      needsAttention: false,
      updatedAt: '2026-12-16T05:00:00.000Z',
      ...extra
    });
    const panorama = makePanorama([
      makePanoramaMachine('mch_0', {
        label: '在线机',
        isSelf: true,
        online: true,
        reachability: 'local',
        chats: [mkChat('c_run', '运行中待处理对话', { isRunning: true, needsAttention: true })]
      }),
      makePanoramaMachine('mch_1', {
        label: '置顶机',
        online: true,
        chats: [mkChat('c_pin', '跨机置顶对话', { pinnedAt: '2026-12-16T05:00:00.000Z', isRunning: true, needsAttention: true })]
      })
    ]);
    const openSpy = vi.fn();
    function Harness() {
      const fed = useMockFederation(panorama, {
        activeScopeMachineId: 'mch_0',
        onOpenScopedTarget: openSpy,
        onNavigate: vi.fn()
      });
      return (
        <ctx.Provider
          value={makeBaseApp(fed, {
            section: 'chats',
            mobile: false,
            current: undefined,
            chats: [],
            roles: [],
            res: [],
            configs: [],
            rt: [],
            seed: {},
            work: {},
            unread: [],
            pulse: 0,
            refresh: vi.fn(),
            fresh: vi.fn(),
            pop: vi.fn(),
            close: vi.fn(),
            go: vi.fn()
          })}
        >
          <MachineChatGroups />
        </ctx.Provider>
      );
    }
    localStorage.clear();
    render(<Harness />);
    await flushMicrotasks();

    // Machine chat row: one native button wraps status dots + title; outer row has no extra controls.
    const chatRow = container.querySelector('.fedMachineChatRow') as HTMLElement;
    expect(chatRow).not.toBeNull();
    const chatButtons = [...chatRow.querySelectorAll('button')];
    expect(chatButtons).toHaveLength(1);
    expect(chatRow.children).toHaveLength(1);
    expect(chatRow.children[0]).toBe(chatButtons[0]);
    expect(chatButtons[0].classList.contains('fedChatRowButton')).toBe(true);
    const chatPulse = chatButtons[0].querySelector('.pulse');
    const chatNeed = chatButtons[0].querySelector('.fedNeedDot');
    expect(chatPulse).not.toBeNull();
    expect(chatNeed).not.toBeNull();
    expect(chatButtons[0].textContent).toContain('运行中待处理对话');
    click(chatPulse as Element);
    expect(openSpy).toHaveBeenLastCalledWith('mch_0', 'chats/c_run', undefined);
    click(chatNeed as Element);
    expect(openSpy).toHaveBeenLastCalledWith('mch_0', 'chats/c_run', undefined);
    click(chatButtons[0]);
    expect(openSpy).toHaveBeenLastCalledWith('mch_0', 'chats/c_run', undefined);

    // Pinned row: single button wraps status dots + title + trailing short badge.
    const pinnedRow = container.querySelector('.fedPinnedRow') as HTMLElement;
    expect(pinnedRow).not.toBeNull();
    const pinnedButtons = [...pinnedRow.querySelectorAll('button')];
    expect(pinnedButtons).toHaveLength(1);
    expect(pinnedRow.children).toHaveLength(1);
    expect(pinnedRow.children[0]).toBe(pinnedButtons[0]);
    expect(pinnedButtons[0].classList.contains('fedChatRowButton')).toBe(true);
    const badge = pinnedButtons[0].querySelector('.fedMachineShortBadge');
    expect(badge).not.toBeNull();
    expect(pinnedButtons[0].querySelector('.pulse')).not.toBeNull();
    expect(pinnedButtons[0].querySelector('.fedNeedDot')).not.toBeNull();
    expect(pinnedButtons[0].textContent).toContain('跨机置顶对话');
    click(badge as Element);
    expect(openSpy).toHaveBeenLastCalledWith('mch_1', 'chats/c_pin', undefined);

    // Static layout contract: outer rows have padding 0 and the sole button fills width/height.
    const css = readFileSync(join(FED_ROOT, 'federation.css'), 'utf8');
    expect(css).toMatch(/\.fedMachineChatRow\s*\{[^}]*padding:\s*0;/);
    expect(css).toMatch(/\.fedPinnedRow\s*\{[^}]*padding:\s*0;/);
    expect(css).toMatch(/\.fedChatRowButton\s*\{[^}]*width:\s*100%;[^}]*height:\s*100%;/);
    expect(css).not.toMatch(/\.fedMachineChatRow\s*>\s*button/);
    expect(css).not.toMatch(/\.fedPinnedRow\s*>\s*button/);
    expect(css).toMatch(/\.fedChatRowButton:focus-visible/);
  });
});

describe('J1 R2 REGRESSION — quick filter semantics, live active pins, zero-chat projects & CSS contrast', () => {
  const ACTIVE_RUN_STATES = ['preparing', 'running', 'accepted', 'dispatching', 'waiting', 'waiting_approval'];

  async function settle(rounds = 120) {
    for (let i = 0; i < rounds; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  }

  function setupRealAppGlobals() {
    const prevMatchMedia = window.matchMedia;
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
    Element.prototype.scrollIntoView = vi.fn();
    const eventSources: Array<EventTarget & { readonly url: string; readyState: number }> = [];
    class MockEventSource extends EventTarget {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSED = 2;
      readonly url: string;
      readyState = 1;
      onopen: ((ev: Event) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      constructor(url: string) {
        super();
        this.url = url;
        eventSources.push(this);
      }
      close() {
        this.readyState = 2;
      }
    }
    vi.stubGlobal('EventSource', MockEventSource);
    return { eventSources, prevMatchMedia };
  }

  function buildFedStatus(selfLabel = '杭州 VPS', selfHost = 'hz-vps-01') {
    const baseStatus = makeSampleStatus();
    const selfStatus = {
      ...baseStatus.self,
      machineId: 'mch_0',
      label: selfLabel,
      hostname: selfHost,
      isSelf: true,
      online: true,
      hasSnapshot: false,
      endpoints: []
    };
    const remoteStatus = {
      ...baseStatus.machines[1]!,
      machineId: 'mch_1',
      label: '研发工作站',
      hostname: 'research-01.local',
      platform: 'darwin',
      isSelf: false,
      online: true,
      hasSnapshot: false,
      snapshotUpdatedAt: null,
      endpoints: []
    };
    const fedStatus: FederationStatus = { ...baseStatus, self: selfStatus, machines: [selfStatus, remoteStatus] };
    return { fedStatus };
  }

  function installChatAppFetch(opts: {
    fedStatus: FederationStatus;
    panorama: FederationPanorama;
    getChats: () => any[];
    roles?: any[];
    extra?: (path: string, method: string, rawUrl: string) => Response | undefined;
  }) {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const rawUrl = String(input);
      const parsed = new URL(rawUrl, 'http://localhost');
      const path = parsed.pathname.replace(/^\/api/, '') || '/';
      const method = init?.method ?? 'GET';
      if (parsed.pathname === '/api/remote/status') {
        return jsonResponse({
          ok: true,
          data: {
            authenticated: true,
            authMode: 'local_loopback',
            remoteEnabled: false,
            machineId: 'mch_0',
            machineLabel: opts.fedStatus.self.label
          }
        });
      }
      if (parsed.pathname === '/api/federation/status') return jsonResponse({ ok: true, data: opts.fedStatus });
      if (parsed.pathname === '/api/federation/panorama') return jsonResponse({ ok: true, data: opts.panorama });
      const custom = opts.extra?.(path, method, rawUrl);
      if (custom) return custom;
      if (path === '/chats' && method === 'GET') return jsonResponse({ ok: true, data: opts.getChats() });
      if (/^\/chats\/[^/]+\/workspace$/.test(path)) return jsonResponse({ ok: true, data: { git: null } });
      if (/^\/chats\/[^/]+\/records$/.test(path)) {
        return jsonResponse({ ok: true, data: { records: [], nextSequence: null, hasMore: false } });
      }
      if (/^\/chats\/[^/]+\/inputs$/.test(path)) {
        return jsonResponse({ ok: true, data: { records: [], inputs: [], hasMore: false } });
      }
      if (path.startsWith('/roles')) {
        return jsonResponse({
          ok: true,
          data: opts.roles ?? [
            { roleId: 'role_dev', name: '全栈开发', archived: false, permissionMode: 'full-access', resources: [] }
          ]
        });
      }
      if (path.startsWith('/runtime-configs')) {
        return jsonResponse({
          ok: true,
          data: [{ runtimeConfigId: 'rc1', runtimeId: 'rt1', model: { providerId: 'p', modelId: 'm1' } }]
        });
      }
      if (path === '/runtimes') return jsonResponse({ ok: true, data: [], preferences: {} });
      if (path === '/local-apps') return jsonResponse({ ok: true, data: { apps: [] } });
      if (path === '/task-space/summaries') return jsonResponse({ ok: true, data: [] });
      if (path.endsWith('/peer-bindings')) return jsonResponse({ ok: true, data: { bindings: {} } });
      return jsonResponse({ ok: true, data: [] });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  function makeLiveChat(chatId: string, title: string, directory: string, extra: Record<string, any> = {}) {
    return {
      chatId,
      title,
      roleId: 'role_dev',
      directory,
      topic: 'SIDERA 项目',
      subtopic: null,
      status: 'active',
      revision: 1,
      updatedAt: '2026-12-16T06:00:00.000Z',
      ...extra
    };
  }

  it('J1-C1: real <App /> quick 待处理 filter keeps waiting/failed/queuePaused active chats (matching non-active panorama rendering after scope switch) and drops idle/archived', async () => {
    const { eventSources } = setupRealAppGlobals();
    const { fedStatus } = buildFedStatus();
    const makePanoramaChat = (
      chatId: string,
      title: string,
      needsAttention: boolean,
      status = 'active'
    ) => ({
      chatId,
      title,
      roleId: 'role_dev',
      directory: '/srv/proj',
      topic: 'SIDERA 项目',
      subtopic: null,
      branch: null,
      repoRoot: '/srv/proj',
      isWorktree: false,
      pinnedAt: null,
      status,
      runState: null,
      isRunning: false,
      needsAttention,
      updatedAt: '2026-12-16T06:00:00.000Z'
    });
    const panorama = makePanorama(
      [
        makePanoramaMachine('mch_0', {
          label: '杭州 VPS',
          hostname: 'hz-vps-01',
          isSelf: true,
          online: true,
          reachability: 'local',
          projects: [
            {
              projectKey: '/srv/proj',
              directory: '/srv/proj',
              displayName: 'SIDERA',
              activeDemandCount: 0,
              needsMeCount: 3,
              updatedAt: null
            }
          ],
          chats: [
            makePanoramaChat('chat_waiting', '等待处理对话', true),
            makePanoramaChat('chat_failed', '失败处理对话', true),
            makePanoramaChat('chat_paused', '暂停处理对话', true),
            makePanoramaChat('chat_idle', '普通空闲对话', false),
            makePanoramaChat('chat_arch', '归档处理对话', true, 'archived')
          ]
        }),
        makePanoramaMachine('mch_1', { label: '研发工作站', hostname: 'research-01.local', online: true })
      ],
      { isFederated: true }
    );
    const chats = [
      makeLiveChat('chat_waiting', '等待处理对话', '/srv/proj', {
        currentExecutionState: 'waiting',
        needsAttention: false,
        queuePaused: false
      }),
      makeLiveChat('chat_failed', '失败处理对话', '/srv/proj', {
        currentExecutionState: 'failed',
        needsAttention: false,
        queuePaused: false
      }),
      makeLiveChat('chat_paused', '暂停处理对话', '/srv/proj', { queuePaused: true }),
      makeLiveChat('chat_idle', '普通空闲对话', '/srv/proj', { currentExecutionState: 'idle' }),
      makeLiveChat('chat_arch', '归档处理对话', '/srv/proj', {
        status: 'archived',
        currentExecutionState: 'waiting'
      })
    ];
    installChatAppFetch({ fedStatus, panorama, getChats: () => chats });
    localStorage.clear();
    sessionStorage.clear();
    history.replaceState({}, '', '/chats');
    render(<App />);
    await settle();
    expect(container.querySelector('.fedChatTree')).not.toBeNull();

    // Turn on 仅看需处理 for active online machine mch_0.
    click(container.querySelector('.fedRangeQuick'));
    await settle();
    let group0 = container.querySelector('.fedMachineGroup[data-machine-id="mch_0"]') as HTMLElement;
    if (!group0.classList.contains('expanded')) click(group0.querySelector('.fedMachineGroupHead'));
    group0 = container.querySelector('.fedMachineGroup[data-machine-id="mch_0"]') as HTMLElement;
    const activeBodyText = group0.querySelector('.fedMachineGroupBody')?.textContent || '';
    expect(activeBodyText).toContain('等待处理对话');
    expect(activeBodyText).toContain('失败处理对话');
    expect(activeBodyText).toContain('暂停处理对话');
    expect(activeBodyText).not.toContain('普通空闲对话');
    expect(activeBodyText).not.toContain('归档处理对话');

    // Switch active scope to remote machine mch_1 via /chats/new TargetMachinePicker -> mch_0 is now non-active panorama tree.
    click(container.querySelector('.side .launch .icon'));
    await settle();
    expect(location.pathname).toBe('/chats/new');
    const picker = container.querySelector('.fedTargetPickerBtn') as HTMLButtonElement;
    expect(picker).not.toBeNull();
    click(picker);
    const remoteOption = [...document.querySelectorAll<HTMLButtonElement>('.fedTargetPop .fedTargetOption')].find((b) =>
      b.textContent?.includes('研发工作站')
    );
    expect(remoteOption).not.toBeUndefined();
    click(remoteOption);
    await settle();
    // Return to sidebar tree: ensure mch_0 remote group is rendered/expanded.
    let remoteGroup0 = container.querySelector('.fedMachineGroup[data-machine-id="mch_0"]') as HTMLElement;
    expect(remoteGroup0).not.toBeNull();
    if (!remoteGroup0.classList.contains('expanded')) click(remoteGroup0.querySelector('.fedMachineGroupHead'));
    remoteGroup0 = container.querySelector('.fedMachineGroup[data-machine-id="mch_0"]') as HTMLElement;
    const remoteText = remoteGroup0.querySelector('.fedMachineGroupBody')?.textContent || '';
    expect(remoteText).toContain('等待处理对话');
    expect(remoteText).toContain('失败处理对话');
    expect(remoteText).toContain('暂停处理对话');
    expect(remoteText).not.toContain('普通空闲对话');
    expect(remoteText).not.toContain('归档处理对话');
  });

  it('J1-C2: real <App /> active machine pinned/unpinned app.chats updates stay exactly one entry in pinned+tree while stale serverPanorama lags, and same chatId on another machine is unaffected', async () => {
    const { eventSources } = setupRealAppGlobals();
    const { fedStatus } = buildFedStatus();
    const PIN_TS = '2026-12-16T06:10:00.000Z';

    const makePanChat = (chatId: string, title: string, directory: string, pinnedAt: string | null) => ({
      chatId,
      title,
      roleId: 'role_dev',
      directory,
      topic: 'SIDERA 项目',
      subtopic: null,
      branch: null,
      repoRoot: directory,
      isWorktree: false,
      pinnedAt,
      status: 'active',
      runState: null,
      isRunning: false,
      needsAttention: false,
      updatedAt: '2026-12-16T06:00:00.000Z'
    });
    const buildPanorama = (m0PinnedAt: string | null) =>
      makePanorama(
        [
          makePanoramaMachine('mch_0', {
            label: '杭州 VPS',
            hostname: 'hz-vps-01',
            isSelf: true,
            online: true,
            reachability: 'local',
            projects: [
              {
                projectKey: '/srv/proj',
                directory: '/srv/proj',
                displayName: 'SIDERA',
                activeDemandCount: 0,
                needsMeCount: 0,
                updatedAt: null
              }
            ],
            chats: [makePanChat('chat_shared', '本机共享对话', '/srv/proj', m0PinnedAt)]
          }),
          makePanoramaMachine('mch_1', {
            label: '研发工作站',
            hostname: 'research-01.local',
            online: true,
            chats: [makePanChat('chat_shared', '异机共享对话', '/srv/remote', '2026-12-16T05:00:00.000Z')]
          })
        ],
        { isFederated: true }
      );

    const mount = async (panorama: FederationPanorama, initialChats: any[]) => {
      const chatsRef = { current: initialChats };
      installChatAppFetch({ fedStatus, panorama, getChats: () => chatsRef.current });
      localStorage.clear();
      sessionStorage.clear();
      history.replaceState({}, '', '/chats');
      render(<App />);
      await settle();
      let g0 = container.querySelector('.fedMachineGroup[data-machine-id="mch_0"]') as HTMLElement;
      expect(g0).not.toBeNull();
      if (!g0.classList.contains('expanded')) click(g0.querySelector('.fedMachineGroupHead'));
      return {
        chatsRef,
        getGroup0: () => container.querySelector('.fedMachineGroup[data-machine-id="mch_0"]') as HTMLElement
      };
    };
    const refreshChatsViaEvent = async () => {
      const es = [...eventSources].reverse().find((s) => s.url === '/api/ui-events' && s.readyState === 1);
      expect(es).not.toBeUndefined();
      await act(async () => {
        es!.dispatchEvent(new MessageEvent('chats.changed', { data: JSON.stringify({ type: 'chats.changed' }) }));
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 220));
      });
      await settle(30);
    };
    const entryCounts = (getGroup0: () => HTMLElement, text: string) => {
      const pinned = [...container.querySelectorAll('.fedPinnedRow')].filter((r) => r.textContent?.includes(text)).length;
      const tree = [...getGroup0().querySelectorAll('.thread')].filter((r) => r.textContent?.includes(text)).length;
      return { pinned, tree, total: pinned + tree };
    };

    // Direction 1: local app.chats pin (null -> non-null) while serverPanorama mch_0 still reports unpinned.
    const pinRun = await mount(buildPanorama(null), [
      makeLiveChat('chat_shared', '本机共享对话', '/srv/proj', { pinnedAt: null })
    ]);
    expect(entryCounts(pinRun.getGroup0, '本机共享对话')).toEqual({ pinned: 0, tree: 1, total: 1 });
    expect(container.querySelector('.fedPinnedBlock')?.textContent).toContain('异机共享对话');
    pinRun.chatsRef.current = [
      makeLiveChat('chat_shared', '本机共享对话', '/srv/proj', { pinnedAt: PIN_TS })
    ];
    await refreshChatsViaEvent();
    expect(entryCounts(pinRun.getGroup0, '本机共享对话')).toEqual({ pinned: 1, tree: 0, total: 1 });
    const pinnedBlockAfterPin = container.querySelector('.fedPinnedBlock')?.textContent || '';
    expect(pinnedBlockAfterPin).toContain('本机共享对话');
    expect(pinnedBlockAfterPin).toContain('异机共享对话');
    expect(
      [...container.querySelectorAll('.fedPinnedRow')].filter((r) => r.textContent?.includes('异机共享对话'))
    ).toHaveLength(1);

    render(null);
    await settle(10);

    // Direction 2: local app.chats unpin (non-null -> null) while stale serverPanorama still reports pinned.
    const unpinRun = await mount(buildPanorama(PIN_TS), [
      makeLiveChat('chat_shared', '本机共享对话', '/srv/proj', { pinnedAt: PIN_TS })
    ]);
    expect(entryCounts(unpinRun.getGroup0, '本机共享对话')).toEqual({ pinned: 1, tree: 0, total: 1 });
    expect(container.querySelector('.fedPinnedBlock')?.textContent).toContain('异机共享对话');
    unpinRun.chatsRef.current = [
      makeLiveChat('chat_shared', '本机共享对话', '/srv/proj', { pinnedAt: null })
    ];
    await refreshChatsViaEvent();
    expect(entryCounts(unpinRun.getGroup0, '本机共享对话')).toEqual({ pinned: 0, tree: 1, total: 1 });
    expect(container.querySelector('.fedPinnedBlock')?.textContent).not.toContain('本机共享对话');
    expect(container.querySelector('.fedPinnedBlock')?.textContent).toContain('异机共享对话');
    expect(
      [...container.querySelectorAll('.fedPinnedRow')].filter((r) => r.textContent?.includes('异机共享对话'))
    ).toHaveLength(1);
  });

  it('J1-C3 / J1-QA1: zero-chat projects hide placeholder count, omit rename menus, survive quick 待处理 filter without contradiction, and active empty states show honest copy', async () => {
    Element.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('task-space/summaries')) return jsonResponse({ ok: true, data: [] });
        if (String(url).includes('peer-bindings')) return jsonResponse({ ok: true, data: { bindings: {} } });
        return jsonResponse({ ok: true, data: [] });
      })
    );
    const mkProject = (projectKey: string, displayName: string) => ({
      projectKey,
      directory: projectKey,
      displayName,
      activeDemandCount: 0,
      needsMeCount: 1,
      updatedAt: null
    });
    const stalePanoramaChat = {
      chatId: 'stale_residual',
      title: '残留旧对话',
      roleId: 'role_dev',
      directory: '/srv/old',
      topic: '旧项目',
      subtopic: null,
      branch: null,
      repoRoot: '/srv/old',
      isWorktree: false,
      pinnedAt: null,
      status: 'active',
      runState: null,
      isRunning: false,
      needsAttention: true,
      updatedAt: '2026-12-16T05:00:00.000Z'
    };
    function Harness(opts: {
      quickActive?: boolean;
      projects0?: any[];
      projects1?: any[];
      chats0?: any[];
      chats1?: any[];
    }) {
      const fed = useMockFederation(
        makePanorama(
          [
            makePanoramaMachine('mch_0', {
              label: '本机节点',
              hostname: 'local.local',
              isSelf: true,
              online: true,
              reachability: 'local',
              projects: opts.projects0 ?? [],
              chats: opts.chats0 ?? []
            }),
            makePanoramaMachine('mch_1', {
              label: '远端节点',
              hostname: 'remote.local',
              online: true,
              projects: opts.projects1 ?? [],
              chats: opts.chats1 ?? []
            })
          ],
          { isFederated: true }
        ),
        {
          activeScopeMachineId: 'mch_0',
          rangeFilters: {
            chats: { selectedMachineIds: null, quickActive: Boolean(opts.quickActive) },
            roles: { selectedMachineIds: null, quickActive: false },
            skills: { selectedMachineIds: null, quickActive: false }
          },
          onSelectMachine: vi.fn(),
          onOpenScopedTarget: vi.fn()
        }
      );
      return (
        <ctx.Provider
          value={makeBaseApp(fed, {
            section: 'chats',
            sidebar: true,
            mobile: false,
            chats: [],
            current: undefined,
            roles: [],
            res: [],
            configs: [],
            rt: [],
            seed: {},
            visit: {},
            view: 0,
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
          })}
        >
          <Chat />
          <ContextHost />
        </ctx.Provider>
      );
    }
    const ensureGroup = (id: string) => {
      let group = container.querySelector(`.fedMachineGroup[data-machine-id="${id}"]`) as HTMLElement;
      expect(group).not.toBeNull();
      if (!group.classList.contains('expanded')) click(group.querySelector('.fedMachineGroupHead'));
      group = container.querySelector(`.fedMachineGroup[data-machine-id="${id}"]`) as HTMLElement;
      return group;
    };

    // Normal view: zero-chat projects render on active + remote machines without placeholder count "1" or rename/restore menu entries.
    localStorage.clear();
    render(
      <Harness
        key="zero-normal"
        projects0={[mkProject('/srv/empty', '待处理空项目')]}
        projects1={[mkProject('/srv/remote-empty', '远端正处理项目')]}
      />
    );
    await flushMicrotasks();
    const activeGroup = ensureGroup('mch_0');
    const activeMain = activeGroup.querySelector('.branchGroup.main') as HTMLElement;
    expect(activeMain).not.toBeNull();
    const activeHead = activeMain.querySelector('.groupHead') as HTMLElement;
    expect(activeHead.textContent).toContain('待处理空项目');
    expect(activeMain.querySelector('.groupHead button small')).toBeNull();
    expect(activeMain.querySelector('.projectNav')?.textContent).toContain('任务空间');
    const remoteGroup = ensureGroup('mch_1');
    const remoteProject = remoteGroup.querySelector('.fedMachineProject') as HTMLElement;
    expect(remoteProject).not.toBeNull();
    expect(remoteProject.querySelector('.fedProjectNameBtn')?.textContent).toContain('远端正处理项目');
    expect(remoteProject.querySelectorAll('.fedMachineProjectRow small')).toHaveLength(0);

    // Right-click active zero-chat project header: new/open space remain, rename/restore-default are absent.
    act(() => {
      activeHead.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    const activeMenu = document.body.querySelector('[role="menu"]') as HTMLElement;
    expect(activeMenu).not.toBeNull();
    expect(activeMenu.textContent).toContain('在此新建对话');
    expect(activeMenu.textContent).toContain('打开项目任务空间');
    expect(activeMenu.textContent).not.toContain('重命名主话题');
    expect(activeMenu.textContent).not.toContain('重命名子话题');
    expect(activeMenu.textContent).not.toContain('恢复默认名称');
    act(() => {
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
    // Right-click remote project title also exposes no rename/restore menu.
    act(() => {
      remoteProject
        .querySelector('.fedMachineProjectRow')!
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    expect(document.body.querySelector('[role="menu"]')).toBeNull();

    // Quick 待处理 filter keeps zero-chat needsMeCount>0 projects on both active and remote machines with no contradictory empty copy.
    localStorage.clear();
    render(
      <Harness
        key="zero-quick"
        quickActive
        projects0={[mkProject('/srv/empty', '待处理空项目')]}
        projects1={[mkProject('/srv/remote-empty', '远端正处理项目')]}
      />
    );
    await flushMicrotasks();
    const quickActiveGroup = ensureGroup('mch_0');
    const quickActiveMain = quickActiveGroup.querySelector('.branchGroup.main') as HTMLElement;
    expect(quickActiveMain).not.toBeNull();
    expect(quickActiveMain.textContent).toContain('待处理空项目');
    expect(quickActiveGroup.textContent).not.toContain('该机器当前没有待处理项');
    const quickRemoteGroup = ensureGroup('mch_1');
    expect(quickRemoteGroup.querySelector('.fedMachineProject')?.textContent).toContain('远端正处理项目');
    expect(quickRemoteGroup.textContent).not.toContain('该机器当前没有待处理项');

    // Active machine with no matching chats/projects still shows honest empty state even when stale panorama retains chats.
    localStorage.clear();
    render(<Harness key="active-empty-quick" quickActive chats0={[stalePanoramaChat]} />);
    await flushMicrotasks();
    const emptyActiveGroup = ensureGroup('mch_0');
    const emptyBody = emptyActiveGroup.querySelector('.fedMachineGroupBody') as HTMLElement;
    expect(emptyBody).not.toBeNull();
    expect(emptyBody.textContent).not.toContain('残留旧对话');
    expect(emptyBody.querySelector('.fedGroupEmpty')?.textContent).toBe('暂无对话');
    expect(emptyBody.textContent).toContain('该机器当前没有待处理项');

    localStorage.clear();
    render(<Harness key="active-empty-normal" chats0={[stalePanoramaChat]} />);
    await flushMicrotasks();
    const emptyActiveNormal = ensureGroup('mch_0');
    expect(emptyActiveNormal.querySelector('.fedGroupEmpty')?.textContent).toBe('暂无对话');
    expect(emptyActiveNormal.textContent).not.toContain('残留旧对话');
  });

  it('R2 CSS: .fedMachineChatRow small.fedChatTime uses higher-specificity muted ink with opacity 1', () => {
    const css = readFileSync(join(FED_ROOT, 'federation.css'), 'utf8');
    expect(css).toMatch(
      /\.fedMachineChatRow\s+small\.fedChatTime\s*\{[^}]*color:\s*var\(--fed-muted-ink\);[^}]*opacity:\s*1;/
    );
  });
});

describe('H2 RESIDUAL — real <App /> cross-page update POST scope isolation', () => {
  const usagePayload = {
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
  };
  const runtimeRow = {
    runtimeId: 'rt_a',
    kind: 'codex',
    brand: { name: 'Codex', icons: {} },
    version: '1.0.0',
    executablePath: '/bin/codex',
    capabilities: { permissionModes: { constraints: {} } }
  };
  const updateItem = (latestVersion: string) => ({
    status: 'update_available',
    updateAvailable: true,
    canOneClickUpdate: true,
    latestVersion,
    installedVersion: '1.0.0',
    strategyLabel: 'npm',
    checkedAt: '2026-12-16T06:00:00.000Z'
  });

  async function settle(rounds = 100) {
    for (let i = 0; i < rounds; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  }

  function setupRealAppGlobals() {
    const createdEventSources: string[] = [];
    const eventSources: Array<EventTarget & { readonly url: string; readyState: number }> = [];
    class MockEventSource extends EventTarget {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSED = 2;
      readonly url: string;
      readyState = 1;
      onopen: ((ev: Event) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      constructor(url: string) {
        super();
        this.url = url;
        createdEventSources.push(url);
        eventSources.push(this);
      }
      close() {
        this.readyState = 2;
      }
    }
    vi.stubGlobal('EventSource', MockEventSource);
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
    Element.prototype.scrollIntoView = vi.fn();
    return { createdEventSources, eventSources };
  }

  function buildFederationFixture() {
    const base = makeSampleStatus();
    const self = {
      ...base.self,
      machineId: 'mch_0',
      label: '主工作站 A',
      hostname: 'a.local',
      isSelf: true,
      online: true,
      hasSnapshot: false,
      endpoints: []
    };
    const offline = {
      ...base.machines[2]!,
      machineId: 'mch_off',
      label: '离线快照 B',
      hostname: 'b-off.local',
      platform: 'linux',
      isSelf: false,
      online: false,
      hasSnapshot: true,
      snapshotUpdatedAt: '2026-12-16T04:30:00.000Z',
      lastSeenAt: '2026-12-16T04:30:00.000Z',
      queuedOutboxCount: 0,
      endpoints: []
    };
    const online = {
      ...base.machines[1]!,
      machineId: 'mch_on',
      label: '在线机 B',
      hostname: 'b-on.local',
      platform: 'darwin',
      isSelf: false,
      online: true,
      hasSnapshot: false,
      snapshotUpdatedAt: null,
      lastSeenAt: '2026-12-16T06:00:00.000Z',
      queuedOutboxCount: 0,
      endpoints: []
    };
    const fedStatus: FederationStatus = { ...base, self, machines: [self, offline, online] };
    const panorama = makePanorama(
      [
        makePanoramaMachine('mch_0', {
          label: '主工作站 A',
          hostname: 'a.local',
          isSelf: true,
          online: true,
          reachability: 'local'
        }),
        makePanoramaMachine('mch_off', {
          label: '离线快照 B',
          hostname: 'b-off.local',
          online: false,
          reachability: 'offline_snapshot',
          snapshotUpdatedAt: '2026-12-16T04:30:00.000Z'
        }),
        makePanoramaMachine('mch_on', {
          label: '在线机 B',
          hostname: 'b-on.local',
          online: true
        })
      ],
      { isFederated: true }
    );
    return { fedStatus, panorama };
  }

  function installRealAppFetch(opts: {
    fedStatus: FederationStatus;
    panorama: FederationPanorama;
    updatesFor: (scope: string) => { items: Record<string, any>; jobs: any[] };
    interceptUpdatesGet?: (scope: string, rawUrl: string) => Promise<Response> | undefined;
  }) {
    const calls: string[] = [];
    const pendingPosts: Array<{
      resolve: (r: Response) => void;
      reject: (e: any) => void;
      body: any;
      url: string;
    }> = [];
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const rawUrl = String(input);
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${rawUrl}`);
      const parsedUrl = new URL(rawUrl, 'http://localhost');
      const scoped = /^\/api\/m\/([^/]+)(\/.*)?$/.exec(parsedUrl.pathname);
      const scope = scoped ? decodeURIComponent(scoped[1]!) : 'self';
      const path = scoped ? scoped[2] || '/' : parsedUrl.pathname.replace(/^\/api/, '') || '/';
      if (parsedUrl.pathname === '/api/remote/status') {
        return Promise.resolve(
          jsonResponse({
            ok: true,
            data: {
              authenticated: true,
              authMode: 'local_loopback',
              remoteEnabled: false,
              machineId: 'mch_0',
              machineLabel: '主工作站 A'
            }
          })
        );
      }
      if (parsedUrl.pathname === '/api/federation/status') {
        return Promise.resolve(jsonResponse({ ok: true, data: opts.fedStatus }));
      }
      if (parsedUrl.pathname === '/api/federation/panorama') {
        return Promise.resolve(jsonResponse({ ok: true, data: opts.panorama }));
      }
      if (path === '/runtimes/updates' && method === 'GET') {
        const intercepted = opts.interceptUpdatesGet?.(scope, rawUrl);
        if (intercepted) return intercepted;
        return Promise.resolve(jsonResponse({ ok: true, data: opts.updatesFor(scope) }));
      }
      if (path === '/runtimes/updates/batch' && method === 'POST') {
        return new Promise<Response>((resolve, reject) => {
          pendingPosts.push({
            resolve,
            reject,
            body: JSON.parse(String(init?.body || '{}')),
            url: rawUrl
          });
        });
      }
      if (path === '/runtimes/usage' && method === 'GET') {
        return Promise.resolve(jsonResponse({ ok: true, data: usagePayload }));
      }
      if (path === '/runtimes' && method === 'GET') {
        return Promise.resolve(
          jsonResponse({ ok: true, data: [runtimeRow], preferences: {} })
        );
      }
      if (path === '/local-apps' && method === 'GET') {
        return Promise.resolve(jsonResponse({ ok: true, data: { apps: [] } }));
      }
      return Promise.resolve(jsonResponse({ ok: true, data: [] }));
    });
    vi.stubGlobal('fetch', fetchMock);
    return { calls, pendingPosts, fetchMock };
  }

  async function startDelayedBatch(
    pendingPosts: Array<{ resolve: (r: Response) => void; reject: (e: any) => void; body: any; url: string }>,
    expectedCount = 1
  ) {
    const findButton = (text: string) =>
      [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(text)) as
        | HTMLButtonElement
        | undefined;
    const batchBtn = findButton('全部更新 (1)');
    expect(batchBtn).not.toBeUndefined();
    expect(batchBtn?.disabled).toBe(false);
    click(batchBtn);
    await settle(4);
    const confirmBtn = [...document.querySelectorAll('.confirmBox button')].find((b) =>
      b.textContent?.includes('开始更新')
    ) as HTMLButtonElement | undefined;
    expect(confirmBtn).not.toBeUndefined();
    click(confirmBtn);
    await settle(6);
    expect(pendingPosts).toHaveLength(expectedCount);
  }

  async function runCrossPageScenario(params: {
    targetMachineId: 'mch_off' | 'mch_on';
    offline: boolean;
    outcome: 'reject' | 'resolve';
  }) {
    const { targetMachineId, offline, outcome } = params;
    const { createdEventSources } = setupRealAppGlobals();
    const { fedStatus, panorama } = buildFederationFixture();
    const env = installRealAppFetch({
      fedStatus,
      panorama,
      updatesFor: (scope) => ({
        items: scope === 'mch_on' ? { rt_a: updateItem('3.0.0') } : scope === 'self' ? { rt_a: updateItem('2.0.0') } : {},
        jobs: []
      })
    });
    history.replaceState({}, '', '/runtimes');
    render(<App />);
    await settle();
    expect(location.pathname).toBe('/runtimes');
    expect([...container.querySelectorAll('button')].some((b) => b.textContent?.includes('全部更新 (1)'))).toBe(true);

    // 1) Start a delayed batch POST on machine A (/api/runtimes/updates/batch).
    await startDelayedBatch(env.pendingPosts);
    expect(env.pendingPosts[0]!.url).toBe('/api/runtimes/updates/batch');
    expect(env.pendingPosts[0]!.body).toEqual({ runtimeIds: ['rt_a'] });

    // 2) Navigate to /connections, unmounting <Runtime /> / useUpdates().
    const navConnections = container.querySelector('.switcher button[title="连接与凭据"]') as HTMLButtonElement;
    expect(navConnections).not.toBeNull();
    click(navConnections);
    await settle();
    expect(location.pathname).toBe('/connections');
    expect(container.querySelector('.runtimePage')).toBeNull();
    expect(container.querySelector('.updateReceipt')).toBeNull();

    // 3) On /connections switch to machine B (offline snapshot or online).
    const bRow = container.querySelector(
      `.fedSysMachineRow[data-machine-id="${targetMachineId}"]`
    ) as HTMLButtonElement;
    expect(bRow).not.toBeNull();
    click(bRow);
    await settle(120);
    expect(location.pathname).toBe('/connections');
    expect(
      container.querySelector(`.fedSysMachineRow[data-machine-id="${targetMachineId}"]`)?.getAttribute('aria-selected')
    ).toBe('true');
    // B's own page refresh loaded (sanity), but never the updates endpoint.
    expect(env.calls.some((c) => c === `GET /api/m/${targetMachineId}/runtimes`)).toBe(true);
    expect(env.calls.filter((c) => c.includes(`/api/m/${targetMachineId}/runtimes/updates`))).toEqual([]);
    if (offline) {
      // Offline snapshot B: shell and Updates must not open any SSE stream.
      expect(createdEventSources.filter((u) => u.includes(`/api/m/${targetMachineId}/`))).toEqual([]);
    } else {
      // Online B: exactly one shell SSE for B from App; no Updates/runtimeEvents stream while unmounted.
      expect(createdEventSources.filter((u) => u === `/api/m/${targetMachineId}/ui-events`)).toHaveLength(1);
    }

    const callsBeforeOutcome = env.calls.length;
    const sseBeforeOutcome = createdEventSources.length;
    notices.length = 0;
    // 4) Settle the delayed A POST while the user stays on /connections with B selected.
    await act(async () => {
      if (outcome === 'reject') {
        env.pendingPosts[0]!.reject(Object.assign(new Error('旧机 A 更新请求失败'), { status: 500 }));
      } else {
        env.pendingPosts[0]!.resolve(
          jsonResponse({
            ok: true,
            data: {
              jobs: [
                {
                  jobId: 'job_old_a',
                  runtimeId: 'rt_a',
                  kind: 'codex',
                  status: 'succeeded',
                  previousVersion: '1.0.0',
                  currentVersion: '2.0.0',
                  targetVersion: '2.0.0',
                  migratedRuntimeConfigIds: [],
                  queuedAt: '2026-12-16T00:00:00.000Z',
                  strategyLabel: 'npm'
                }
              ]
            }
          })
        );
      }
      await Promise.resolve();
    });
    await settle();

    // No stale A notice/toast/alert, no B updates GET/refetch, no new SSE.
    expect(notices).toEqual([]);
    expect(container.querySelector('.toast')?.textContent ?? '').not.toContain('更新未完成');
    expect(container.querySelector('.toast')?.textContent ?? '').not.toContain('已更新至');
    expect(env.calls.slice(callsBeforeOutcome).filter((c) => c.includes('runtimes/updates'))).toEqual([]);
    expect(env.calls.slice(callsBeforeOutcome).filter((c) => c.includes('ui-events'))).toEqual([]);
    expect(createdEventSources.length).toBe(sseBeforeOutcome);
    expect(container.querySelector('[role="alert"]')?.textContent ?? '').not.toContain('更新未完成');
    if (!offline) {
      expect(createdEventSources.filter((u) => u === `/api/m/${targetMachineId}/ui-events`)).toHaveLength(1);
    }

    // 5) Switch back to /runtimes and verify B shows no A jobs/errors/pending residues.
    const callsBeforeReenter = env.calls.length;
    const navRuntimes = container.querySelector('.switcher button[title="运行时"]') as HTMLButtonElement;
    expect(navRuntimes).not.toBeNull();
    click(navRuntimes);
    await settle(120);
    expect(location.pathname).toBe('/runtimes');
    const findButton = (text: string) =>
      [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(text)) as
        | HTMLButtonElement
        | undefined;
    expect(
      container.querySelector('.fedSysMachineRow[aria-selected="true"]')?.getAttribute('data-machine-id')
    ).toBe(targetMachineId);
    const bUpdatesCalls = env.calls
      .slice(callsBeforeReenter)
      .filter((c) => c.includes(`/api/m/${targetMachineId}/runtimes/updates`));
    if (offline) {
      expect(bUpdatesCalls).toEqual([]);
      expect(findButton('离线快照只读')?.disabled).toBe(true);
      expect(container.querySelector('.updateReceipt')).toBeNull();
    } else {
      expect(bUpdatesCalls).toHaveLength(1);
      expect(findButton('全部更新 (1)')?.disabled).toBe(false);
      expect(container.querySelector('.updateReceipt')).toBeNull();
    }
    const runtimeText = container.querySelector('.runtimePage')?.textContent || '';
    expect(runtimeText).not.toContain('更新未完成');
    expect(runtimeText).not.toContain('旧机 A 更新请求失败');
    expect(runtimeText).not.toContain('job_old_a');
    expect(container.querySelector('.runtimePage [role="alert"]')).toBeNull();
  }

  it('residual-CR-01 offline B + reject: stale A POST rejection after cross-page switch emits no A notice, B updates GET or SSE', async () => {
    await runCrossPageScenario({ targetMachineId: 'mch_off', offline: true, outcome: 'reject' });
  });

  it('residual-CR-01 offline B + resolve: stale A POST success after cross-page switch emits no A notice, B updates GET or SSE', async () => {
    await runCrossPageScenario({ targetMachineId: 'mch_off', offline: true, outcome: 'resolve' });
  });

  it('residual-CR-01 online B + reject: stale A POST rejection after cross-page switch emits no A notice, B updates GET or extra SSE', async () => {
    await runCrossPageScenario({ targetMachineId: 'mch_on', offline: false, outcome: 'reject' });
  });

  it('residual-CR-01 online B + resolve: stale A POST success after cross-page switch emits no A notice, B updates GET or extra SSE', async () => {
    await runCrossPageScenario({ targetMachineId: 'mch_on', offline: false, outcome: 'resolve' });
  });

  it('residual-CR-01 positive: same-machine /runtimes -> /connections -> /runtimes preserves real jobs/pending and refreshes without reset', async () => {
    const { createdEventSources } = setupRealAppGlobals();
    const { fedStatus, panorama } = buildFederationFixture();
    const oldJob = {
      jobId: 'job_old_fail',
      runtimeId: 'rt_a',
      kind: 'codex',
      status: 'failed',
      previousVersion: '1.0.0',
      migratedRuntimeConfigIds: [],
      queuedAt: '2026-12-16T00:00:00.000Z',
      strategyLabel: 'npm',
      displayCommand: 'npm i -g codex',
      errorMessage: '旧任务失败'
    };
    const newJob = {
      jobId: 'job_new_fail',
      runtimeId: 'rt_a',
      kind: 'codex',
      status: 'failed',
      previousVersion: '1.0.0',
      migratedRuntimeConfigIds: [],
      queuedAt: '2026-12-16T00:01:00.000Z',
      strategyLabel: 'npm',
      displayCommand: 'npm i -g codex',
      errorMessage: '新任务失败'
    };
    let currentJobs: any[] = [oldJob];
    let updatesGetCount = 0;
    const calls: string[] = [];
    const pendingPosts: Array<{
      resolve: (r: Response) => void;
      reject: (e: any) => void;
      body: any;
      url: string;
    }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const rawUrl = String(input);
        const method = init?.method ?? 'GET';
        calls.push(`${method} ${rawUrl}`);
        const parsedUrl = new URL(rawUrl, 'http://localhost');
        const scoped = /^\/api\/m\/([^/]+)(\/.*)?$/.exec(parsedUrl.pathname);
        const path = scoped ? scoped[2] || '/' : parsedUrl.pathname.replace(/^\/api/, '') || '/';
        if (parsedUrl.pathname === '/api/remote/status') {
          return Promise.resolve(
            jsonResponse({
              ok: true,
              data: {
                authenticated: true,
                authMode: 'local_loopback',
                remoteEnabled: false,
                machineId: 'mch_0',
                machineLabel: '主工作站 A'
              }
            })
          );
        }
        if (parsedUrl.pathname === '/api/federation/status') {
          return Promise.resolve(jsonResponse({ ok: true, data: fedStatus }));
        }
        if (parsedUrl.pathname === '/api/federation/panorama') {
          return Promise.resolve(jsonResponse({ ok: true, data: panorama }));
        }
        if (path === '/runtimes/updates' && method === 'GET') {
          updatesGetCount += 1;
          return Promise.resolve(
            jsonResponse({ ok: true, data: { items: { rt_a: updateItem('2.0.0') }, jobs: currentJobs } })
          );
        }
        if (path === '/runtimes/updates/batch' && method === 'POST') {
          return new Promise<Response>((resolve, reject) => {
            pendingPosts.push({
              resolve,
              reject,
              body: JSON.parse(String(init?.body || '{}')),
              url: rawUrl
            });
          });
        }
        if (path === '/runtimes/usage' && method === 'GET') {
          return Promise.resolve(jsonResponse({ ok: true, data: usagePayload }));
        }
        if (path === '/runtimes' && method === 'GET') {
          return Promise.resolve(jsonResponse({ ok: true, data: [runtimeRow], preferences: {} }));
        }
        if (path === '/local-apps' && method === 'GET') {
          return Promise.resolve(jsonResponse({ ok: true, data: { apps: [] } }));
        }
        return Promise.resolve(jsonResponse({ ok: true, data: [] }));
      })
    );

    history.replaceState({}, '', '/runtimes');
    render(<App />);
    await settle();
    expect(location.pathname).toBe('/runtimes');
    const findButton = (text: string) =>
      [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(text)) as
        | HTMLButtonElement
        | undefined;
    expect(updatesGetCount).toBe(1);
    expect(container.querySelector('.updateReceipt')?.textContent || '').toContain('旧任务失败');
    expect(findButton('全部更新 (1)')?.disabled).toBe(false);
    expect(createdEventSources.filter((u) => u === '/api/ui-events')).toHaveLength(2);

    // Start delayed batch -> pending rt_a in singleton state.
    await startDelayedBatch(pendingPosts);
    expect(findButton('全部更新 (0)')?.disabled).toBe(true);

    // Leave /runtimes for /connections without changing machine, then return.
    click(container.querySelector('.switcher button[title="连接与凭据"]') as HTMLButtonElement);
    await settle();
    expect(location.pathname).toBe('/connections');
    expect(container.querySelector('.runtimePage')).toBeNull();
    expect(updatesGetCount).toBe(1);

    click(container.querySelector('.switcher button[title="运行时"]') as HTMLButtonElement);
    await settle(120);
    expect(location.pathname).toBe('/runtimes');
    // Same-machine re-entry refreshes updates but preserves pending state (no reset / still busy).
    expect(updatesGetCount).toBe(2);
    expect(findButton('全部更新 (0)')?.disabled).toBe(true);
    expect(container.querySelector('.updateReceipt')?.textContent || '').toContain('旧任务失败');
    expect(createdEventSources.filter((u) => u === '/api/ui-events')).toHaveLength(2);

    // The original scope A POST still belongs to this same scope and is accepted.
    currentJobs = [newJob];
    await act(async () => {
      pendingPosts[0]!.resolve(jsonResponse({ ok: true, data: { jobs: [newJob] } }));
      await Promise.resolve();
    });
    await settle();
    expect(updatesGetCount).toBe(3);
    expect(notices).toEqual([]);
    const finalReceipt = container.querySelector('.updateReceipt')?.textContent || '';
    expect(finalReceipt).toContain('新任务失败');
    expect(finalReceipt).not.toContain('旧任务失败');
    // Pending cleared after failure resolution; update target is selectable again.
    expect(findButton('全部更新 (1)')?.disabled).toBe(false);
    expect(container.querySelector('.runtimePage [role="alert"]')?.textContent || '').toContain('新任务失败');

    // Clear the module submit timer deterministically via an offline observe reset.
    render(null);
    act(() => setActiveMachineScope('mch_cleanup', undefined, true));
    const cleanupFed = makeMockFederation(
      makePanorama([
        makePanoramaMachine('mch_cleanup', {
          isSelf: true,
          online: false,
          reachability: 'offline_snapshot',
          snapshotUpdatedAt: '2026-12-16T06:00:00.000Z'
        })
      ]),
      {
        activeScopeKey: 'mch_cleanup',
        activeScopeMachineId: 'mch_cleanup',
        isOfflineSnapshot: true
      }
    );
    function UpdatesCleanupProbe() {
      useUpdates([]);
      return null;
    }
    render(
      <ctx.Provider value={makeBaseApp(cleanupFed, { refresh: vi.fn(async () => undefined) })}>
        <UpdatesCleanupProbe />
      </ctx.Provider>
    );
    await settle(4);
  });

  it('residual-r2-CR-01: A -> B -> settle rejected POST -> A re-enter unlocks pending, stops 1800ms polling and allows retry', async () => {
    vi.useFakeTimers();
    const { createdEventSources } = setupRealAppGlobals();
    const { fedStatus, panorama } = buildFederationFixture();
    let currentJobs: any[] = [];
    const env = installRealAppFetch({
      fedStatus,
      panorama,
      updatesFor: (scope) => ({
        items: scope === 'self' ? { rt_a: updateItem('2.0.0') } : {},
        jobs: scope === 'self' ? currentJobs : []
      })
    });
    const findButton = (text: string) =>
      [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(text)) as
        | HTMLButtonElement
        | undefined;
    const updatesGets = () => env.calls.filter((c) => c.includes('GET /api/runtimes/updates')).length;

    history.replaceState({}, '', '/runtimes');
    render(<App />);
    await settle();
    expect(location.pathname).toBe('/runtimes');
    expect(updatesGets()).toBe(1);
    expect(findButton('全部更新 (1)')?.disabled).toBe(false);

    // A delayed batch POST leaves pending ['rt_a'] and disables batch.
    await startDelayedBatch(env.pendingPosts);
    expect(env.pendingPosts[0]!.url).toBe('/api/runtimes/updates/batch');
    expect(env.pendingPosts[0]!.body).toEqual({ runtimeIds: ['rt_a'] });
    expect(findButton('全部更新 (0)')?.disabled).toBe(true);

    // Leave /runtimes (unmount useUpdates) and switch to offline snapshot B.
    click(container.querySelector('.switcher button[title="连接与凭据"]') as HTMLButtonElement);
    await settle();
    expect(location.pathname).toBe('/connections');
    click(container.querySelector('.fedSysMachineRow[data-machine-id="mch_off"]') as HTMLButtonElement);
    await settle(120);
    expect(
      container.querySelector('.fedSysMachineRow[data-machine-id="mch_off"]')?.getAttribute('aria-selected')
    ).toBe('true');
    expect(env.calls.filter((c) => c.includes('/api/m/mch_off/runtimes/updates'))).toEqual([]);
    expect(createdEventSources.filter((u) => u.includes('/api/m/mch_off/'))).toEqual([]);

    // Old A POST rejects while user stays on B: zero notice, zero B updates GET.
    notices.length = 0;
    const callsBeforeReject = env.calls.length;
    await act(async () => {
      env.pendingPosts[0]!.reject(Object.assign(new Error('旧机 A 更新请求失败'), { status: 500 }));
      await Promise.resolve();
    });
    await settle();
    expect(notices).toEqual([]);
    expect(env.calls.slice(callsBeforeReject).filter((c) => c.includes('runtimes/updates'))).toEqual([]);
    expect(container.querySelector('.toast')?.textContent ?? '').not.toContain('更新未完成');
    expect(
      container.querySelector('.fedSysMachineRow[data-machine-id="mch_off"]')?.getAttribute('aria-selected')
    ).toBe('true');

    // On /connections switch back to A: same prefix as initial A (ABA), only generation distinguishes.
    click(container.querySelector('.fedSysMachineRow[data-machine-id="mch_0"]') as HTMLButtonElement);
    await settle(120);
    expect(
      container.querySelector('.fedSysMachineRow[data-machine-id="mch_0"]')?.getAttribute('aria-selected')
    ).toBe('true');
    expect(updatesGets()).toBe(1);

    // Re-enter /runtimes on A: generation reset clears pending; refresh GET runs once; button unlocks.
    const callsBeforeReenter = env.calls.length;
    click(container.querySelector('.switcher button[title="运行时"]') as HTMLButtonElement);
    await settle(120);
    expect(location.pathname).toBe('/runtimes');
    expect(container.querySelector('.fedSysMachineRow[aria-selected="true"]')?.getAttribute('data-machine-id')).toBe(
      'mch_0'
    );
    expect(
      env.calls.slice(callsBeforeReenter).filter((c) => c.includes('GET /api/runtimes/updates'))
    ).toHaveLength(1);
    expect(updatesGets()).toBe(2);
    const unlocked = findButton('全部更新 (1)');
    expect(unlocked).not.toBeUndefined();
    expect(unlocked?.disabled).toBe(false);

    // Advance >2x the 1800ms poll interval: stale pending must not cause an idle polling storm.
    const callsBeforeIdle = env.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    await settle();
    expect(env.calls.slice(callsBeforeIdle).filter((c) => c.includes('runtimes/updates'))).toEqual([]);
    expect(updatesGets()).toBe(2);

    // Clicking again starts a new update normally and the receipt appears on completion.
    await startDelayedBatch(env.pendingPosts, 2);
    expect(env.pendingPosts[1]!.url).toBe('/api/runtimes/updates/batch');
    expect(env.pendingPosts[1]!.body).toEqual({ runtimeIds: ['rt_a'] });
    expect(findButton('全部更新 (0)')?.disabled).toBe(true);
    const retryJob = {
      jobId: 'job_retry_fail',
      runtimeId: 'rt_a',
      kind: 'codex',
      status: 'failed',
      previousVersion: '1.0.0',
      migratedRuntimeConfigIds: [],
      queuedAt: '2026-12-16T00:02:00.000Z',
      strategyLabel: 'npm',
      displayCommand: 'npm i -g codex',
      errorMessage: '重试仍失败'
    };
    currentJobs = [retryJob];
    await act(async () => {
      env.pendingPosts[1]!.resolve(jsonResponse({ ok: true, data: { jobs: [retryJob] } }));
      await Promise.resolve();
    });
    await settle();
    expect(notices).toEqual([]);
    expect(container.querySelector('.updateReceipt')?.textContent || '').toContain('重试仍失败');
    expect(findButton('全部更新 (1)')?.disabled).toBe(false);
    expect(updatesGets()).toBe(3);
  });

  it('residual-r2-CR-01: A -> B -> settle delayed snapshot GET -> A re-enter refreshes, unlocks checking and rebinds latest A EventSource', async () => {
    const { createdEventSources, eventSources } = setupRealAppGlobals();
    const { fedStatus, panorama } = buildFederationFixture();
    const pendingSelfGets: Array<{ resolve: (r: Response) => void; reject: (e: any) => void; url: string }> = [];
    let selfUpdatesGets = 0;
    const env = installRealAppFetch({
      fedStatus,
      panorama,
      updatesFor: (scope) => ({
        items: scope === 'self' ? { rt_a: updateItem('2.0.0') } : {},
        jobs: []
      }),
      interceptUpdatesGet: (scope, rawUrl) => {
        if (scope !== 'self') return undefined;
        selfUpdatesGets += 1;
        if (selfUpdatesGets === 1) {
          return new Promise<Response>((resolve, reject) => {
            pendingSelfGets.push({ resolve, reject, url: rawUrl });
          });
        }
        return undefined;
      }
    });
    const updatesGetCalls = () => env.calls.filter((c) => c.includes('GET /api/runtimes/updates'));
    const findButton = (text: string) =>
      [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(text)) as
        | HTMLButtonElement
        | undefined;
    const updatesStatusButton = () =>
      [...container.querySelectorAll('button')].find(
        (b) => b.textContent?.includes('检查更新') || b.textContent?.includes('检查中…')
      ) as HTMLButtonElement | undefined;

    history.replaceState({}, '', '/runtimes');
    render(<App />);
    await settle();
    expect(location.pathname).toBe('/runtimes');
    expect(pendingSelfGets).toHaveLength(1);
    expect(pendingSelfGets[0]!.url).toBe('/api/runtimes/updates?refresh=0');
    expect(updatesGetCalls()).toHaveLength(1);
    const checkingBtn = updatesStatusButton();
    expect(checkingBtn).not.toBeUndefined();
    expect(checkingBtn?.textContent || '').toContain('检查中…');
    expect(checkingBtn?.disabled).toBe(true);

    // Leave /runtimes (unmount useUpdates) and switch to online B.
    click(container.querySelector('.switcher button[title="连接与凭据"]') as HTMLButtonElement);
    await settle();
    expect(location.pathname).toBe('/connections');
    click(container.querySelector('.fedSysMachineRow[data-machine-id="mch_on"]') as HTMLButtonElement);
    await settle(120);
    expect(
      container.querySelector('.fedSysMachineRow[data-machine-id="mch_on"]')?.getAttribute('aria-selected')
    ).toBe('true');
    expect(env.calls.filter((c) => c.includes('/api/m/mch_on/runtimes/updates'))).toEqual([]);

    // Old A delayed snapshot GET resolves while on B: zero notice, zero B updates GET, zero extra SSE.
    notices.length = 0;
    const callsBeforeResolve = env.calls.length;
    const sseBeforeResolve = createdEventSources.length;
    await act(async () => {
      pendingSelfGets[0]!.resolve(
        jsonResponse({
          ok: true,
          data: {
            items: { rt_a: updateItem('2.0.0') },
            jobs: [
              {
                jobId: 'job_old_snapshot',
                runtimeId: 'rt_a',
                kind: 'codex',
                status: 'failed',
                previousVersion: '1.0.0',
                migratedRuntimeConfigIds: [],
                queuedAt: '2026-12-16T00:00:00.000Z',
                strategyLabel: 'npm',
                displayCommand: 'npm i -g codex',
                errorMessage: '旧快照失败'
              }
            ]
          }
        })
      );
      await Promise.resolve();
    });
    await settle();
    expect(notices).toEqual([]);
    expect(env.calls.slice(callsBeforeResolve).filter((c) => c.includes('runtimes/updates'))).toEqual([]);
    expect(createdEventSources.length).toBe(sseBeforeResolve);
    expect(container.querySelector('.toast')?.textContent ?? '').not.toContain('更新未完成');

    // Switch back to A on /connections: still unmounted, must not issue updates GET yet.
    click(container.querySelector('.fedSysMachineRow[data-machine-id="mch_0"]') as HTMLButtonElement);
    await settle(120);
    expect(
      container.querySelector('.fedSysMachineRow[data-machine-id="mch_0"]')?.getAttribute('aria-selected')
    ).toBe('true');
    expect(updatesGetCalls()).toHaveLength(1);

    // Re-enter /runtimes on A: generation mismatch resets checking, issues a new GET and unlocks buttons.
    const callsBeforeReenter = env.calls.length;
    const sseBeforeReenter = createdEventSources.length;
    click(container.querySelector('.switcher button[title="运行时"]') as HTMLButtonElement);
    await settle(120);
    expect(location.pathname).toBe('/runtimes');
    expect(container.querySelector('.fedSysMachineRow[aria-selected="true"]')?.getAttribute('data-machine-id')).toBe(
      'mch_0'
    );
    const newGets = env.calls.slice(callsBeforeReenter).filter((c) => c.includes('GET /api/runtimes/updates'));
    expect(newGets).toHaveLength(1);
    expect(newGets[0]).toBe('GET /api/runtimes/updates?refresh=0');
    expect(updatesGetCalls()).toHaveLength(2);
    const readyBtn = updatesStatusButton();
    expect(readyBtn).not.toBeUndefined();
    expect(readyBtn?.textContent || '').toContain('检查更新');
    expect(readyBtn?.textContent || '').not.toContain('检查中');
    expect(readyBtn?.disabled).toBe(false);
    expect(findButton('全部更新 (1)')?.disabled).toBe(false);

    // A fresh /api/ui-events stream was created and bound for A on re-entry.
    expect(createdEventSources.slice(sseBeforeReenter).filter((u) => u === '/api/ui-events').length).toBeGreaterThanOrEqual(1);
    const latestAEvents = [...eventSources].reverse().find((es) => es.url === '/api/ui-events');
    expect(latestAEvents).not.toBeUndefined();
    expect(latestAEvents!.readyState).toBe(1);

    // Pushing runtimes.updates_changed on the latest A EventSource triggers another updates GET.
    const callsBeforeEvent = env.calls.length;
    await act(async () => {
      latestAEvents!.dispatchEvent(new Event('runtimes.updates_changed'));
      await Promise.resolve();
    });
    await settle();
    expect(env.calls.slice(callsBeforeEvent).filter((c) => c.includes('GET /api/runtimes/updates'))).toHaveLength(1);
    expect(updatesGetCalls()).toHaveLength(3);
  });
});
