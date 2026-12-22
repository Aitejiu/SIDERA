// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, type AtRule, type Root } from 'postcss';
import { act, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root as ReactRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../panels/chats/workspace-terminal/WorkspaceTerminal', () => ({
  useTerminal: () => ({ quotes: [], setQuotes: vi.fn(), rememberNative: vi.fn() }),
  TerminalProvider: ({ children }: any) => children,
  TerminalTrigger: () => null,
  TerminalDrawer: () => null
}));

import { ctx, canonWorkspacePath } from '../shared/core';
import { ConfirmHost } from '../shared/core';
import { ContextHost } from '../shared/ContextMenu';
import { PeerMachineModal } from '../panels/peer-share/PeerMachineModal';
import { Studio } from '../shell/StudioRouter';
import { Connections } from '../panels/connections/ConnectionsPanel';
import { Composer } from '../panels/chats/Composer';
import { Drawer } from '../panels/chats/Drawer';
import { DispatchWakeupCard } from '../panels/chats/DispatchWakeupCard';
import { FocusTask } from '../panels/task-space/Details';
import { ProjectNav } from '../panels/task-space/TaskSpace';
import { categories, categoryLabel } from '../panels/task-space/shared';
import type { FederationController, FederationMachine } from '../shared/federation-context';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: ReactRoot;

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

async function settle(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function click(el: Element | null | undefined) {
  expect(el, 'click target').toBeTruthy();
  act(() => {
    flushSync(() => (el as HTMLElement).click());
  });
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement | null | undefined, value: string) {
  expect(el).not.toBeNull();
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  act(() => {
    flushSync(() => {
      setter.call(el!, value);
      el!.dispatchEvent(new Event('input', { bubbles: true }));
    });
  });
}

function findButton(text: string, scope: ParentNode = document.body): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
    (btn.textContent || '').includes(text)
  );
}

function findExactButton(text: string, scope: ParentNode = document.body): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll<HTMLButtonElement>('button')].find(
    (btn) => (btn.textContent || '').trim() === text
  );
}

function makeMachine(
  overrides: Partial<FederationMachine> & { readonly machineId: string; readonly label: string }
): FederationMachine {
  return {
    hostname: overrides.machineId,
    platform: 'darwin',
    isSelf: false,
    online: true,
    hasSnapshot: false,
    lastSeenAt: '2026-12-22T00:00:00.000Z',
    endpoints: [],
    ...overrides
  } as FederationMachine;
}

function makeFed(overrides: Partial<FederationController> = {}): FederationController {
  const self = makeMachine({ machineId: 'mch_self', label: '主机甲', isSelf: true, online: true });
  const remoteOnline = makeMachine({
    machineId: 'mch_remote',
    label: '书房电脑',
    online: true,
    endpoints: [{ kind: 'overlay_ip', url: 'http://100.64.0.2:4519' }]
  });
  const remoteOffline = makeMachine({
    machineId: 'mch_offline',
    label: '机房主机',
    online: false,
    hasSnapshot: true,
    platform: 'linux'
  });
  const machines = overrides.machines ?? [self, remoteOnline, remoteOffline];
  return {
    supported: true,
    ready: true,
    isFederated: true,
    status: {
      self,
      uplink: {
        configured: true,
        enabled: true,
        connected: true,
        hubUrl: null,
        hubMachineId: null,
        hubMachineLabel: null,
        lastConnectedAt: null,
        lastError: null
      },
      machines,
      traffic: {
        monthKey: '2026-12',
        relayApiBytes: 0,
        relayTransferBytes: 0,
        relayTotalBytes: 0,
        p2pTransferBytes: 0,
        softSingleLimitBytes: 20 * 1024 * 1024,
        hardMonthlyLimitBytes: 20 * 1024 * 1024 * 1024
      }
    },
    panorama: null,
    panoramaSupported: false,
    machines,
    selfMachine: self,
    activeMachineId: null,
    activeMachine: self,
    activeScopeKey: 'self',
    activeScopeMachineId: self.machineId,
    isRemoteMachine: false,
    isOfflineSnapshot: false,
    snapshotAt: null,
    displayMap: new Map(),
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
    reloadStatus: vi.fn(async () => null),
    reloadPanorama: vi.fn(async () => null),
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
  } as FederationController;
}

function baseApp(overrides: Record<string, any> = {}) {
  return {
    chats: [],
    work: {},
    roles: [],
    rt: [],
    res: [],
    configs: [],
    prefs: {},
    keys: [],
    mem: [],
    seed: {},
    pulse: 0,
    section: 'chats',
    key: undefined,
    current: undefined,
    mob: vi.fn(),
    go: vi.fn(),
    fresh: vi.fn(),
    pop: vi.fn(),
    close: vi.fn(),
    refresh: vi.fn(async () => undefined),
    refreshChats: vi.fn(async () => undefined),
    invalidate: vi.fn(),
    setView: vi.fn(),
    openProject: vi.fn(),
    remote: null,
    remoteAccess: null,
    federation: undefined,
    ...overrides
  };
}

const CSS_ROOT_MAP: Record<string, string> = {
  'peer-share/peer-share.css': '../panels/peer-share/peer-share.css',
  'federation/federation.css': '../panels/federation/federation.css',
  'studio.css': '../shared/studio.css',
  'workspace.css': '../shared/workspace.css',
  'task-space/space.css': '../panels/task-space/space.css',
  'style.css': '../shared/style.css',
  'dialogs.css': '../shared/dialogs.css'
};
function cssRoot(file: string): Root {
  return parse(readFileSync(join(import.meta.dirname, CSS_ROOT_MAP[file] ?? file), 'utf8'));
}

function normSelector(selector: string): string {
  return selector.replace(/\s+/g, ' ').replace(/\s*>\s*/g, '>').trim();
}

function declarations(
  ast: Root,
  selector: string,
  atRule?: string
): Map<string, string> {
  const found = new Map<string, string>();
  const targetAt = atRule ? atRule.replace(/\s+/g, '') : null;
  ast.walkRules((rule) => {
    const parent = rule.parent?.type === 'atrule' ? (rule.parent as AtRule) : null;
    const parentKey = parent ? `${parent.name}${parent.params}`.replace(/\s+/g, '') : '';
    if (targetAt !== null) {
      if (parentKey !== targetAt) return;
    } else if (parent) {
      return;
    }
    if (!rule.selectors.some((candidate) => normSelector(candidate) === normSelector(selector))) return;
    rule.walkDecls((decl) => {
      found.set(decl.prop, decl.value.trim());
    });
  });
  return found;
}

function hasSelector(ast: Root, selector: string, atRule?: string): boolean {
  let found = false;
  const targetAt = atRule ? atRule.replace(/\s+/g, '') : null;
  ast.walkRules((rule) => {
    const parent = rule.parent?.type === 'atrule' ? (rule.parent as AtRule) : null;
    const parentKey = parent ? `${parent.name}${parent.params}`.replace(/\s+/g, '') : '';
    if (targetAt !== null) {
      if (parentKey !== targetAt) return;
    } else if (parent) {
      return;
    }
    if (rule.selectors.some((candidate) => normSelector(candidate) === normSelector(selector))) {
      found = true;
    }
  });
  return found;
}

function assertReducedMotionLast(ast: Root) {
  const topNodes = ast.nodes.filter((node) => node.type !== 'comment');
  const last = topNodes.at(-1) as AtRule;
  expect(last.type).toBe('atrule');
  expect(last.name).toBe('media');
  expect(last.params.replace(/\s+/g, '')).toBe('(prefers-reduced-motion:reduce)');
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  Element.prototype.scrollIntoView = () => undefined;
  localStorage.clear();
  sessionStorage.clear();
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

describe('L4-UI-U8 Stage 2 UI/UX polish', () => {
  it('UX-01: PeerMachineModal renders one action row and at most one primary CTA per card, with trailing destructive actions', async () => {
    const fed = makeFed();
    const close = vi.fn();
    renderNode(
      <ctx.Provider value={baseApp({ federation: fed, close, remoteAccess: { status: { authMode: 'local_loopback' } } })}>
        <PeerMachineModal />
      </ctx.Provider>
    );
    const modal = document.querySelector('.peerModal')!;
    const selfCard = modal.querySelector<HTMLElement>('[data-machine-id="mch_self"]')!;
    const remoteCard = modal.querySelector<HTMLElement>('[data-machine-id="mch_remote"]')!;
    const offlineCard = modal.querySelector<HTMLElement>('[data-machine-id="mch_offline"]')!;

    for (const card of [selfCard, remoteCard, offlineCard]) {
      expect(card.querySelectorAll('.peerMachineActions').length).toBeLessThanOrEqual(1);
      expect(card.querySelectorAll('.primary').length).toBeLessThanOrEqual(1);
    }
    expect(remoteCard.querySelectorAll('.peerMachineActions')).toHaveLength(1);
    expect(remoteCard.querySelectorAll('.primary')).toHaveLength(1);
    const scopeBtn = findExactButton('切换至此机器', remoteCard)!;
    expect(scopeBtn.className).toContain('primary');
    const sendBtn = findExactButton('发送文件', remoteCard)!;
    expect(sendBtn.className).toContain('peerSmallBtn');
    expect(sendBtn.className).not.toContain('primary');
    const remoteButtons = [...remoteCard.querySelectorAll<HTMLButtonElement>('.peerMachineActions button')];
    expect(remoteButtons.at(-1)?.textContent?.trim()).toBe('移除');
    expect(offlineCard.querySelectorAll('.primary')).toHaveLength(1);
    expect(findExactButton('查看离线快照', offlineCard)?.className).toContain('primary');
    expect(selfCard.querySelectorAll('.primary')).toHaveLength(0);
    expect(findExactButton('断开互联', selfCard)).toBeDefined();

    // When already viewing the remote machine, 发送文件 becomes the sole primary CTA.
    const viewingRemote = makeFed({
      activeMachineId: 'mch_remote',
      activeMachine: fed.machines.find((m) => m.machineId === 'mch_remote')!,
      activeScopeKey: 'mch_remote',
      activeScopeMachineId: 'mch_remote',
      isRemoteMachine: true
    });
    renderNode(
      <ctx.Provider value={baseApp({ federation: viewingRemote, close, remoteAccess: { status: { authMode: 'local_loopback' } } })}>
        <PeerMachineModal />
      </ctx.Provider>
    );
    const activeModal = document.querySelector('.peerModal')!;
    const activeRemote = activeModal.querySelector<HTMLElement>('[data-machine-id="mch_remote"]')!;
    expect(activeRemote.querySelectorAll('.primary')).toHaveLength(1);
    expect(findExactButton('发送文件', activeRemote)?.className).toContain('primary');
    expect(findExactButton('切换至此机器', activeRemote)).toBeUndefined();
    const selfWhenRemote = activeModal.querySelector<HTMLElement>('[data-machine-id="mch_self"]')!;
    expect(findExactButton('切回本机', selfWhenRemote)?.className).toContain('primary');
    expect(selfWhenRemote.querySelectorAll('.primary')).toHaveLength(1);

    const css = cssRoot('peer-share/peer-share.css');
    const actions = declarations(css, '.peerMachineActions');
    expect(actions.get('gap')).toBe('8px');
    expect(actions.get('align-items')).toBe('center');
    expect(actions.get('padding-top')).toBe('2px');
    expect(declarations(css, '.peerMachineActions .peerDangerBtn').get('margin-left')).toBe('auto');
    expect(declarations(css, '.peerMachineActions .peerDangerGhost').get('margin-left')).toBe('auto');
    expect(declarations(css, '.peerMachineActions .peerInlineConfirm').get('flex')).toBe('1 1 100%');
    expect(
      declarations(css, '.peerMachineActions > button', 'media(max-width:800px)').get('margin-left')
    ).toBe('0');
    expect(
      declarations(css, '.peerMachineActions > .peerDangerBtn', 'media(max-width:800px)').get('flex')
    ).toBe('0 0 auto');
    assertReducedMotionLast(css);
  });

  it('UX-02: canonicalizes /private/var and /private/tmp paths, preserves fedNameTail spacing, and binds summaries', async () => {
    expect(canonWorkspacePath('/private/var/folders/x/demo-repo/')).toBe('/var/folders/x/demo-repo');
    expect(canonWorkspacePath('/private/tmp/demo/')).toBe('/tmp/demo');
    expect(canonWorkspacePath('/var/folders/x/demo-repo')).toBe('/var/folders/x/demo-repo');
    expect(canonWorkspacePath('/tmp/demo')).toBe('/tmp/demo');

    const fedCss = cssRoot('federation/federation.css');
    expect(declarations(fedCss, '.fedNameTail').get('white-space')).toBe('pre');
    const chatSource = readFileSync(join(import.meta.dirname, '..', 'panels', 'chats', 'Chat.tsx'), 'utf8');
    expect(chatSource).toContain('coveredPaths.add(canonWorkspacePath');
    expect(chatSource).toContain('canonWorkspacePath(p.projectKey)');

    renderNode(
      <ctx.Provider
        value={baseApp({
          project: '',
          summaries: [
            {
              projectKey: '/private/var/folders/x/demo-repo',
              needsMe: 2,
              inProgress: 1,
              total: 3
            }
          ]
        })}
      >
        <ProjectNav path="/var/folders/x/demo-repo" />
      </ctx.Provider>
    );
    const nav = container.querySelector('.projectNav')!;
    expect(nav.textContent).toContain('2 待处理');
    expect(nav.textContent).toContain('3');
  });

  it('UX-03: Studio Head places the primary CTA last and mobile CSS scopes hamburger clearance with 36px touch floor', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('ephemeral-roles')) return jsonResponse({ ok: true, data: { items: [] } });
        if (url.includes('skills/updates')) return jsonResponse({ ok: true, data: { items: {}, jobs: {} } });
        if (url.includes('/package?')) return jsonResponse({ ok: true, data: { files: [] } });
        return jsonResponse({ ok: true, data: {} });
      })
    );
    const role = {
      roleId: 'role_active',
      name: '活跃角色',
      description: '',
      instructions: '',
      runtimeConfigId: 'rcfg_a',
      revision: 1,
      archived: false,
      resources: [],
      runnable: true
    };
    renderNode(
      <ctx.Provider value={baseApp({ section: 'roles', key: 'role_active', roles: [role], configs: [], rt: [] })}>
        <Studio />
      </ctx.Provider>
    );
    await settle();
    const heading = container.querySelector('.studio .heading')!;
    const buttons = [...heading.querySelectorAll<HTMLButtonElement>('button')].map((btn) =>
      (btn.textContent || '').trim()
    );
    expect(buttons.at(-1)).toBe('开始对话');
    expect(buttons.indexOf('归档')).toBeLessThan(buttons.indexOf('开始对话'));

    const css = cssRoot('studio.css');
    const hamb = declarations(css, '.management .hamb', 'media(max-width:800px)');
    expect(hamb.get('width')).toBe('40px');
    expect(hamb.get('height')).toBe('40px');
    expect(hamb.get('top')).toBe('calc(8px + env(safe-area-inset-top))');
    expect(
      declarations(
        css,
        '.management .studio > :first-child:is(.heading,.runtimeTitle) .grow',
        'media(max-width:800px)'
      ).get('padding-left')
    ).toBe('38px');
    expect(
      declarations(
        css,
        '.management .studio > :first-child:is(.fedAssetInstanceWrap,.fedOutOfRange,.fedSystemsDetailHead)',
        'media(max-width:800px)'
      ).get('margin-left')
    ).toBe('38px');
    expect(
      declarations(
        css,
        '.management .studio > .heading:not(:first-child) .grow',
        'media(max-width:800px)'
      ).get('padding-left')
    ).toBe('0');
    expect(
      declarations(css, '.studio .heading button', 'media(max-width:760px)').get('min-height')
    ).toBe('36px');
    expect(
      declarations(css, '.studio .heading button.border', 'media(max-width:760px)').get('min-height')
    ).toBe('36px');
    expect(
      declarations(css, '.management .heading .grow', 'media(max-width:760px)').has('padding-left')
    ).toBe(false);
  });

  it('UX-04: /connections rows expose bordered secondary buttons with connDanger and >=48x36 mobile targets', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('ephemeral-roles')) return jsonResponse({ ok: true, data: { items: [] } });
        return jsonResponse({ ok: true, data: {} });
      })
    );
    const res = [
      {
        resourceId: 'mcp:github',
        kind: 'mcp',
        name: 'github',
        description: 'GitHub',
        revision: 2,
        archived: false,
        package: { name: 'github', transport: 'http', url: 'https://example.test/mcp' }
      },
      {
        resourceId: 'mcp:old',
        kind: 'mcp',
        name: 'old',
        description: 'Old',
        revision: 1,
        archived: true,
        package: { name: 'old', transport: 'stdio', command: 'node' }
      }
    ];
    function Harness() {
      const [popup, pop] = useState<any>(null);
      const app = baseApp({
        section: 'connections',
        roles: [],
        res,
        keys: [],
        mem: [],
        pop: (node: any) => pop(node),
        close: () => pop(null)
      });
      return (
        <ctx.Provider value={app}>
          <Connections />
          <ContextHost />
          <ConfirmHost />
          {popup}
        </ctx.Provider>
      );
    }
    renderNode(<Harness />);
    await settle();
    const activeRow = [...container.querySelectorAll<HTMLElement>('.connectionRow')].find((row) =>
      row.textContent?.includes('github')
    )!;
    const archiveBtn = findExactButton('归档', activeRow)!;
    expect(archiveBtn.className).toContain('connDanger');
    click(findExactButton('已归档', container));
    await settle();
    const archivedRow = [...container.querySelectorAll<HTMLElement>('.connectionRow')].find((row) =>
      row.textContent?.includes('old')
    )!;
    expect(findExactButton('永久删除', archivedRow)?.className).toContain('connDanger');

    const css = cssRoot('studio.css');
    const button = declarations(css, '.studio .connectionRow > button');
    expect(button.get('border')).toBe('1px solid var(--edge)');
    expect(button.get('background')).toBe('var(--panel)');
    expect(button.get('border-radius')).toBe('7px');
    expect(button.get('min-height')).toBe('30px');
    expect(button.get('padding')).toBe('4px 10px');
    expect(
      declarations(css, '.studio .connectionRow>button.connDanger:hover:not(:disabled)').get('color')
    ).toBe('var(--bad-ink)');
    const mobileGrow = declarations(css, '.studio .connectionRow>.grow', 'media(max-width:600px)');
    expect(mobileGrow.get('flex')).toBe('1 1 calc(100% - 36px)');
    expect(mobileGrow.get('min-width')).toBe('0');
    const mobileButton = declarations(css, '.studio .connectionRow > button', 'media(max-width:600px)');
    expect(mobileButton.get('min-height')).toBe('36px');
    expect(mobileButton.get('min-width')).toBe('48px');
  });

  it('UX-05: Stream/DispatchWakeupCard use semantic CSS classes, no empty author pill, and clean code headers', async () => {
    const wakeup = {
      parentChatId: 'c1',
      eventCount: 2,
      stillRunning: 0,
      items: [
        {
          index: 1,
          status: 'done',
          autoReadonly: false,
          dispatchId: 'dsp_1',
          title: '长摘要任务',
          branch: 'feat/u8',
          summary:
            '这是一段很长的摘要内容，用来验证展开摘要按钮的语义类与折叠行为。'.repeat(6)
        },
        {
          index: 2,
          status: 'escalated',
          autoReadonly: false,
          dispatchId: 'dsp_2',
          title: '失败任务',
          escalation: 'worker_turn_failed'
        }
      ],
      envelope: '',
      note: '',
      plain: ''
    } as any;
    renderNode(
      <ctx.Provider
        value={baseApp({
          chats: [{ chatId: 'dsp_1', title: '长摘要任务', parentChatId: 'c1', directory: '/repo' }],
          work: { c1: {} },
          go: vi.fn()
        })}
      >
        <DispatchWakeupCard wakeup={wakeup} />
      </ctx.Provider>
    );
    const card = container.querySelector<HTMLElement>('.dispatchWakeupCard')!;
    expect(card).not.toBeNull();
    expect(card.getAttribute('style')).toBeNull();
    expect(card.querySelectorAll('[style]')).toHaveLength(0);
    expect(card.querySelectorAll('.wakeupHead')).toHaveLength(1);
    expect(card.querySelectorAll('.wakeupItem')).toHaveLength(2);
    expect(card.querySelectorAll('.wakeupItemHead')).toHaveLength(2);
    expect(card.querySelector('.wakeupBranchChip')).not.toBeNull();
    expect(card.querySelector('.wakeupDetail.isEscalated')).not.toBeNull();
    expect(card.querySelector('.wakeupFoot')).not.toBeNull();
    const toggle = card.querySelector<HTMLButtonElement>('.wakeupToggleBtn')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(card.querySelector('.wakeupOpenBtn')).not.toBeNull();

    const streamSource = readFileSync(join(import.meta.dirname, '..', 'panels', 'chats', 'Stream.tsx'), 'utf8');
    expect(streamSource).toContain('authorModel');
    expect(streamSource).toContain('authorTime');
    expect(streamSource).not.toContain('style={wakeup?');
    expect(streamSource).not.toContain('<small className="cut">{model?.modelId}</small>');

    const css = cssRoot('workspace.css');
    expect(declarations(css, '.workspace .author .authorModel').get('background')).toBe('var(--soft)');
    expect(declarations(css, '.workspace .author .authorTime').get('color')).toBe('var(--quiet)');
    expect(
      declarations(css, '.workspace .author .authorTime', 'container(max-width:600px)').get('display')
    ).toBe('none');
    expect(declarations(css, '.workspace .snippet > .line > code').get('background')).toBe('none');
    const wakeupBubble = declarations(css, '.bubble:has(.dispatchWakeupCard)');
    expect(wakeupBubble.get('background')).toBe('none');
    expect(wakeupBubble.get('padding')).toBe('0');
    expect(wakeupBubble.get('width')).toBe('min(480px,92%)');
    expect(declarations(css, '.dispatchWakeupCard').get('display')).toBe('grid');
    expect(declarations(css, '.wakeupDetail.isEscalated').get('color')).toBe('var(--bad)');
    expect(declarations(css, '.wakeupToggleBtn svg').get('transition')).toBe('transform .14s');
    expect(hasSelector(css, '.wakeupToggleBtn svg', 'media(prefers-reduced-motion:reduce)')).toBe(true);
    assertReducedMotionLast(css);
  });

  it('UX-06: unknown categories get readable fallback labels and FocusTask secondary actions use bordered compact buttons', () => {
    expect(categories).toEqual({
      feature: '功能',
      maintenance: '维护',
      bugfix: '缺陷',
      research: '调研'
    });
    expect(categoryLabel('ui')).toBe('界面');
    expect(categoryLabel('ux')).toBe('体验');
    expect(categoryLabel('docs')).toBe('文档');
    expect(categoryLabel('refactor')).toBe('重构');
    expect(categoryLabel('test')).toBe('测试');
    expect(categoryLabel('chore')).toBe('工程');
    expect(categoryLabel('feature')).toBe('功能');
    expect(categoryLabel('custom-cat')).toBe('custom-cat');
    expect(categoryLabel(null)).toBe('');

    const task = {
      taskId: 'tsk_1',
      title: '需要验收的任务',
      revision: 2,
      status: 'in_progress',
      effectiveStatus: 'needs_me',
      effectiveNeedsMeReason: 'review',
      ownerRoleId: 'r1',
      activeChatId: 'c1',
      sessionDetached: false,
      progressSummary: '进展摘要',
      goalSummary: '目标',
      pulse: { runState: 'idle' }
    };
    renderNode(
      <ctx.Provider value={baseApp({ roles: [{ roleId: 'r1', name: '助手' }] })}>
        <FocusTask t={task} open={vi.fn()} onOpenDemand={vi.fn()} />
      </ctx.Provider>
    );
    const takeOver = findButton('我来接管', container)!;
    expect(takeOver.className).toContain('border');
    expect(takeOver.className).toContain('compactBtn');
    const rework = findButton('退回修改', container)!;
    expect(rework.className).toContain('border');
    expect(rework.className).toContain('compactBtn');
    expect(findButton('验收通过', container)?.className).toContain('primary');

    const spaceCss = cssRoot('task-space/space.css');
    expect(declarations(spaceCss, '.cat:empty').get('display')).toBe('none');
    const focusBorder = declarations(spaceCss, '.focusTask button.border');
    expect(focusBorder.get('background')).toBe('var(--panel)');
    expect(focusBorder.get('border-color')).toBe('var(--warn-edge)');
    expect(focusBorder.get('color')).toBe('var(--ink)');
    assertReducedMotionLast(spaceCss);

    const taskSpaceSource = readFileSync(join(import.meta.dirname, '..', 'panels', 'task-space', 'TaskSpace.tsx'), 'utf8');
    expect(taskSpaceSource).toContain('categoryLabel(t.category)');
    expect(taskSpaceSource).toContain('className="border compactBtn"');
    const detailsSource = readFileSync(join(import.meta.dirname, '..', 'panels', 'task-space', 'Details.tsx'), 'utf8');
    expect(detailsSource).toContain('categoryLabel(t.category)');
  });

  it('UX-07: recovery screen renders structured recoveryCard markup and CSS', () => {
    const mainSource = readFileSync(join(import.meta.dirname, '..', 'shell', 'AppShell.tsx'), 'utf8');
    expect(mainSource).toContain('className="empty recoveryScreen"');
    expect(mainSource).toContain('className="recoveryCard"');
    expect(mainSource).toContain('className="line wrap recoveryCardActions"');
    expect(mainSource).not.toContain('justifyContent: \'center\', marginTop: 12');

    const style = cssRoot('style.css');
    const screen = declarations(style, '.recoveryScreen');
    expect(screen.get('min-height')).toBe('100dvh');
    expect(screen.get('display')).toBe('grid');
    expect(screen.get('place-items')).toBe('center');
    expect(screen.get('padding')).toBe('24px 16px');
    const card = declarations(style, '.recoveryCard');
    expect(card.get('width')).toBe('min(440px,100%)');
    expect(card.get('background')).toBe('var(--panel)');
    expect(card.get('border')).toBe('1px solid var(--edge)');
    expect(card.get('border-radius')).toBe('14px');
    expect(card.get('box-shadow')).toBe('var(--lift)');
    expect(card.get('padding')).toBe('26px 24px');
    expect(card.get('display')).toBe('flex');
    expect(card.get('flex-direction')).toBe('column');
    expect(card.get('align-items')).toBe('center');
    expect(card.get('gap')).toBe('10px');
    expect(card.get('color')).toBe('var(--text)');
    expect(declarations(style, '.recoveryCard p').get('font-size')).toBe('13px');
    const actions = declarations(style, '.recoveryCardActions');
    expect(actions.get('justify-content')).toBe('center');
    expect(actions.get('margin-top')).toBe('6px');
    expect(actions.get('gap')).toBe('8px');
    expect(declarations(style, '.recoveryCardActions button').get('min-height')).toBe('38px');
  });

  it('UX-08: Editor inline styles migrate to dual-theme classes while keeping the Manager shield inline dimensions', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('ephemeral-roles')) return jsonResponse({ ok: true, data: { items: [] } });
        if (url.includes('skills/updates')) return jsonResponse({ ok: true, data: { items: {}, jobs: {} } });
        return jsonResponse({ ok: true, data: {} });
      })
    );
    const role = {
      roleId: 'manager',
      name: '项目总管',
      description: '总管',
      instructions: '统筹',
      runtimeConfigId: 'rcfg_m',
      revision: 1,
      archived: false,
      studioAuthority: true,
      resources: [],
      runnable: true
    };
    const res = [
      {
        resourceId: 'skill:1',
        kind: 'skill',
        name: 'lint-check',
        description: 'Run lint',
        revision: 1,
        archived: false,
        configuration: {},
        package: { files: [{ path: 'SKILL.md' }], totalBytes: 10 }
      },
      {
        resourceId: 'mcp:1',
        kind: 'mcp',
        name: 'github-mcp',
        description: 'GitHub',
        revision: 1,
        archived: false,
        configuration: {},
        package: { transport: 'stdio', command: 'node' }
      }
    ];
    renderNode(
      <ctx.Provider value={baseApp({ section: 'roles', key: 'manager', roles: [role], res, configs: [], rt: [] })}>
        <Studio />
      </ctx.Provider>
    );
    await settle();
    const shieldSvg = container.querySelector<SVGElement>('.heading h1 .subtopicChip svg')!;
    expect(shieldSvg.style.width).toBe('13px');
    expect(shieldSvg.style.height).toBe('13px');

    const authority = container.querySelector<HTMLElement>('.authorityChoice')!;
    expect(authority).not.toBeNull();
    expect(authority.getAttribute('style')).toBeNull();
    const checkbox = authority.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox.getAttribute('style')).toBeNull();

    const tabButtons = [...container.querySelectorAll<HTMLButtonElement>('.tabs button')];
    click(tabButtons.find((b) => b.textContent?.startsWith('技能'))!);
    await settle();
    expect(container.querySelector('.resourceIsoHint')?.getAttribute('style')).toBeNull();
    const mountRow = container.querySelector<HTMLElement>('.resourceMountRow')!;
    expect(mountRow).not.toBeNull();
    expect(mountRow.getAttribute('style')).toBeNull();
    const mountBtn = container.querySelector<HTMLElement>('.resourceMountBtn')!;
    expect(mountBtn).not.toBeNull();
    expect(mountBtn.getAttribute('style')).toBeNull();
    expect(container.querySelector('.resourceMountState')).not.toBeNull();
    expect(container.querySelector('.resourceJumpBtn')).not.toBeNull();

    const css = cssRoot('studio.css');
    expect(declarations(css, '.authorityChoice').get('border')).toBe('1px solid var(--edge)');
    expect(declarations(css, '.authorityChoice').get('padding')).toBe('10px 12px');
    expect(declarations(css, '.authorityChoice:has(:checked)').get('background')).toBe('var(--wash)');
    expect(declarations(css, '.authorityChoice:has(:disabled)').get('opacity')).toBe('.65');
    expect(declarations(css, '.resourceIsoHint').get('color')).toBe('var(--sub)');
    expect(declarations(css, '.resourceMountRow').get('gap')).toBe('6px');
    expect(declarations(css, '.resourceMountBtn').get('padding')).toBe('9px 11px');
    expect(declarations(css, '.resourceMountBtn[aria-pressed="true"]').get('border-color')).toBe(
      'var(--accent)'
    );
    expect(declarations(css, '.resourceMountCheck').get('color')).toBe('var(--accent)');
    expect(declarations(css, '.resourceMountState').get('flex')).toBe('none');
    expect(declarations(css, '.resourceJumpBtn').get('border')).toBe('1px solid var(--edge)');
  });

  it('UX-09: Composer welcome directory picker uses welcomeDirBtn and mobile toolbar caps fit composeSettings on one row', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ ok: true, data: { models: [] } }))
    );
    const role = {
      roleId: 'r1',
      name: '助手',
      archived: false,
      runtimeConfigId: 'rc1',
      studioAuthority: false,
      resources: []
    };
    renderNode(
      <ctx.Provider
        value={baseApp({
          roles: [role],
          configs: [{ runtimeConfigId: 'rc1', runtimeId: 'rt1', model: { modelId: 'm1' } }],
          rt: [
            {
              runtimeId: 'rt1',
              kind: 'claude',
              brand: { name: 'Claude' },
              capabilities: { permissionModes: { constraints: { defaultMode: 'full-access', supportedModes: ['full-access'] } } }
            }
          ]
        })}
      >
        <Composer
          data={{ inputs: [], records: [] }}
          draft=""
          write={vi.fn()}
          editDir={vi.fn()}
          attach={[]}
          setAttach={vi.fn()}
          dir="/repo/demo"
          reload={vi.fn()}
          bottom={false}
          jump={vi.fn()}
        />
      </ctx.Provider>
    );
    await settle();
    expect(container.querySelector('.welcome .welcomeDirBtn')).not.toBeNull();

    const css = cssRoot('workspace.css');
    const welcomeDir = declarations(css, '.welcome .welcomeDirBtn');
    expect(welcomeDir.get('min-height')).toBe('34px');
    expect(welcomeDir.get('padding')).toBe('4px 11px');
    expect(welcomeDir.get('border-radius')).toBe('9px');
    expect(welcomeDir.get('border')).toBe('1px solid var(--edge)');
    expect(welcomeDir.get('background')).toBe('var(--panel)');
    expect(welcomeDir.get('color')).toBe('var(--text)');
    expect(welcomeDir.get('font-size')).toBe('13px');
    expect(welcomeDir.get('font-weight')).toBe('500');
    expect(
      declarations(css, '.welcome .welcomeDirBtn', 'media(max-width:800px)').get('min-height')
    ).toBe('44px');
    const modelAnchor = declarations(
      css,
      '.workspace .toolbar .composeSettings>.anchor:has([aria-label="选择模型"])',
      'container(max-width:600px)'
    );
    expect(modelAnchor.get('max-width')).toBe('24%');
    expect(modelAnchor.get('flex')).toBe('0 1 auto');
    expect(modelAnchor.get('min-width')).toBe('0');
    const permissionAnchor = declarations(
      css,
      '.workspace .toolbar .composeSettings>.anchor:has([aria-label="权限模式"])',
      'container(max-width:600px)'
    );
    expect(permissionAnchor.get('flex')).toBe('0 1 auto');
    expect(permissionAnchor.get('min-width')).toBe('0');
    const autonomyAnchor = declarations(
      css,
      '.workspace .toolbar .composeSettings>.anchor:has(.autonomyPick)',
      'container(max-width:600px)'
    );
    expect(autonomyAnchor.get('max-width')).toBe('28%');
    expect(autonomyAnchor.get('flex')).toBe('0 1 auto');
    expect(autonomyAnchor.get('min-width')).toBe('0');
    const settingsRow = declarations(
      css,
      '.workspace .toolbar .composeSettings:has(.autonomyPick)',
      'container(max-width:600px)'
    );
    expect(settingsRow.get('flex-wrap')).toBe('wrap');
    const modelPill = declarations(
      css,
      '.workspace .toolbar [aria-label="选择模型"]',
      'container(max-width:600px)'
    );
    expect(modelPill.get('border-radius')).toBe('999px');
    expect(modelPill.get('padding')).toBe('3px 6px');
    const permissionPill = declarations(
      css,
      '.workspace .toolbar [aria-label="权限模式"]',
      'container(max-width:600px)'
    );
    expect(permissionPill.get('border-radius')).toBe('999px');
    expect(permissionPill.get('padding')).toBe('3px 6px');
    expect(readFileSync(join(import.meta.dirname, '..', 'panels', 'chats', 'Composer.tsx'), 'utf8')).toContain(
      'className="welcomeDirBtn"'
    );
  });

  it('UX-10: crumb disclosure at 880px and Drawer hide .git unless searched, with heavyEntry dimming', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/workspace/tree')) {
          const parsed = new URL(url, 'http://localhost');
          if (parsed.searchParams.get('path') !== '') return jsonResponse({ ok: true, data: { entries: [] } });
          return jsonResponse({
            ok: true,
            data: {
              entries: [
                { path: '.git', name: '.git', kind: 'directory', expandable: true },
                { path: 'src', name: 'src', kind: 'directory', expandable: true },
                { path: 'node_modules', name: 'node_modules', kind: 'directory', expandable: true, ignoredOrHeavy: true },
                { path: 'README.md', name: 'README.md', kind: 'file', sizeBytes: 10 }
              ]
            }
          });
        }
        return jsonResponse({ ok: true, data: {} });
      })
    );
    renderNode(
      <ctx.Provider
        value={baseApp({
          current: {
            chatId: 'c1',
            title: '会话',
            roleId: 'r1',
            revision: 1,
            status: 'active',
            queuePaused: false,
            settings: {},
            directory: '/repo/project'
          },
          apps: [],
          work: { c1: {} },
          federation: makeFed()
        })}
      >
        <Drawer
          drawer={{ tab: 0 }}
          open={vi.fn()}
          dir="/repo/project"
          preview={vi.fn()}
          last={null}
          setAttach={vi.fn()}
        />
        <ContextHost />
      </ctx.Provider>
    );
    await settle();
    const treeLabels = () =>
      [...container.querySelectorAll<HTMLButtonElement>('.tree button')].map((btn) =>
        (btn.textContent || '').trim()
      );
    expect(treeLabels().some((label) => label.includes('src'))).toBe(true);
    expect(treeLabels().some((label) => label.includes('.git'))).toBe(false);
    const heavy = [...container.querySelectorAll<HTMLButtonElement>('.tree button')].find((btn) =>
      btn.textContent?.includes('node_modules')
    )!;
    expect(heavy.className).toContain('heavyEntry');

    const search = container.querySelector<HTMLInputElement>('input[placeholder="搜索工作区文件"]')!;
    setInputValue(search, '.git');
    await settle();
    expect(treeLabels().some((label) => label.includes('.git'))).toBe(true);

    const css = cssRoot('workspace.css');
    expect(
      declarations(css, '.crumb .traceToggle span', 'container(max-width:880px)').get('display')
    ).toBe('none');
    expect(
      declarations(css, '.crumb .shareBtn span', 'container(max-width:880px)').get('display')
    ).toBe('none');
    expect(declarations(css, '.crumb .project', 'container(max-width:880px)').get('max-width')).toBe(
      '16%'
    );
    expect(declarations(css, '.crumb .gitTag', 'container(max-width:880px)').get('max-width')).toBe(
      '16%'
    );
    expect(declarations(css, '.heavyEntry').get('opacity')).toBe('.62');
  });

  it('UX-11: runtime update button uses border class and runtimeActions height parity CSS', () => {
    const updates = readFileSync(join(import.meta.dirname, '..', 'panels', 'runtimes', 'Updates.tsx'), 'utf8');
    expect(updates).toContain('<button type="button" className="border" disabled={checking||offline}');
    const css = cssRoot('studio.css');
    const runtimeActions = declarations(css, '.runtimeActions > button');
    expect(runtimeActions.get('min-height')).toBe('32px');
    expect(runtimeActions.get('padding')).toBe('6px 12px');
  });

  it('UX-12: preferences segment heights, theme-color meta sync, and shelf hover cohesion', () => {
    const dialogs = cssRoot('dialogs.css');
    const seg = declarations(dialogs, '.preferences .seg button');
    expect(seg.get('flex')).toBe('1');
    expect(seg.get('justify-content')).toBe('center');
    expect(seg.get('min-height')).toBe('32px');
    expect(
      declarations(dialogs, '.preferences .seg button', 'media(max-width:600px)').get('min-height')
    ).toBe('40px');

    const mainSource = readFileSync(join(import.meta.dirname, '..', 'shell', 'AppShell.tsx'), 'utf8');
    expect(mainSource).toContain('meta[name="theme-color"]');
    expect(mainSource).toContain("dark ? '#16171b' : '#fdfcfb'");

    const studio = cssRoot('studio.css');
    const shelf = declarations(studio, '.shelfItem');
    expect(shelf.get('border-radius')).toBe('8px');
    expect(shelf.get('padding-right')).toBe('4px');
    expect(declarations(studio, '.shelfItem:hover').get('background')).toBe('var(--hover)');
    expect(
      declarations(studio, '.shelfItem>button:hover:not([aria-pressed=true])').get('background')
    ).toBe('none');
    const workspace = cssRoot('workspace.css');
    expect(hasSelector(workspace, '.shelfItem:hover .rowMore')).toBe(true);
    expect(hasSelector(workspace, '.shelfItem:focus-within .rowMore')).toBe(true);
  });
});
