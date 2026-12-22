// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../panels/chats/Stream', () => ({
  Stream: () => null,
  Rich: ({ text }: any) => <pre>{text}</pre>
}));

import { ctx } from '../shared/core';
import { ContextHost } from '../shared/ContextMenu';
import { ConfirmHost } from '../shared/core';
import { Studio } from '../shell/StudioRouter';
import { Connections } from '../panels/connections/ConnectionsPanel';
import { PeerMachineModal } from '../panels/peer-share/PeerMachineModal';
import type { FederationController, FederationMachine } from '../shared/federation-context';
import { ShareTrigger } from '../panels/task-space/Sharing';
import { parseShare } from '../shared/shareText';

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
    lastSeenAt: '2026-12-20T00:00:00.000Z',
    endpoints: [],
    ...overrides
  } as FederationMachine;
}

function makeFed(overrides: Partial<FederationController> = {}): FederationController {
  const self = makeMachine({
    machineId: 'mch_self',
    label: '主机甲',
    isSelf: true,
    online: true
  });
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
        configured: false,
        enabled: false,
        connected: false,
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
    mob: vi.fn(),
    go: vi.fn(),
    fresh: vi.fn(),
    pop: vi.fn(),
    close: vi.fn(),
    refresh: vi.fn(async () => undefined),
    setView: vi.fn(),
    openProject: vi.fn(),
    remote: null,
    remoteAccess: null,
    federation: undefined,
    ...overrides
  };
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  Element.prototype.scrollIntoView = () => undefined;
  localStorage.clear();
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

describe('L4-UI-U7 web functional repairs', () => {
  it('FUNC-04: PeerMachineModal marks the active workbench scope and offers switch/back/offline-snapshot actions', async () => {
    const fed = makeFed({
      activeMachineId: 'mch_remote',
      activeMachine: makeMachine({ machineId: 'mch_remote', label: '书房电脑', online: true }),
      activeScopeKey: 'mch_remote',
      activeScopeMachineId: 'mch_remote',
      isRemoteMachine: true
    });
    const close = vi.fn();
    renderNode(
      <ctx.Provider value={baseApp({ federation: fed, close, remoteAccess: { status: { authMode: 'local_loopback' } } })}>
        <PeerMachineModal />
      </ctx.Provider>
    );
    const modal = document.querySelector('.peerModal')!;
    const selfCard = modal.querySelector('[data-machine-id="mch_self"]')!;
    const remoteCard = modal.querySelector('[data-machine-id="mch_remote"]')!;
    const offlineCard = modal.querySelector('[data-machine-id="mch_offline"]')!;
    expect(remoteCard.textContent).toContain('当前工作台');
    expect(selfCard.textContent).not.toContain('当前工作台');
    expect(selfCard.textContent).toContain('切回本机');
    expect(remoteCard.textContent).not.toContain('切换至此机器');
    expect(offlineCard.textContent).toContain('查看离线快照');

    click(findExactButton('切回本机', selfCard));
    expect(fed.selectMachine).toHaveBeenCalledWith(null);
    expect(close).toHaveBeenCalledTimes(1);

    click(findExactButton('查看离线快照', offlineCard));
    expect(fed.selectMachine).toHaveBeenCalledWith('mch_offline');
    expect(close).toHaveBeenCalledTimes(2);

    // When self is active, online remote and offline snapshot machines expose switch actions.
    const selfActiveFed = makeFed({ activeMachineId: null, activeMachine: undefined });
    renderNode(
      <ctx.Provider value={baseApp({ federation: selfActiveFed, close })}>
        <PeerMachineModal />
      </ctx.Provider>
    );
    const selfActiveModal = document.querySelector('.peerModal')!;
    const selfActiveSelf = selfActiveModal.querySelector('[data-machine-id="mch_self"]')!;
    const selfActiveRemote = selfActiveModal.querySelector('[data-machine-id="mch_remote"]')!;
    expect(selfActiveSelf.textContent).toContain('当前工作台');
    expect(selfActiveRemote.textContent).toContain('切换至此机器');
    click(findExactButton('切换至此机器', selfActiveRemote));
    expect(selfActiveFed.selectMachine).toHaveBeenCalledWith('mch_remote');
  });

  it('FUNC-06: Studio archived roles/skills expose RowMenu and header restore/permanent-delete actions', async () => {
    const calls: Array<{ url: string; method: string; body: any }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ url, method, body });
        if (url.includes('ephemeral-roles')) return jsonResponse({ ok: true, data: { items: [] } });
        if (url.includes('skills/updates')) {
          return jsonResponse({ ok: true, data: { items: {}, jobs: {}, checkedAt: null, cached: false } });
        }
        if (url.includes('/package?')) {
          return jsonResponse({
            ok: true,
            data: { files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# body' }] }
          });
        }
        return jsonResponse({ ok: true, data: {} });
      })
    );
    const refresh = vi.fn(async () => undefined);
    const roles = [
      {
        roleId: 'role_active',
        name: '活跃角色',
        description: '',
        instructions: '',
        runtimeConfigId: 'rcfg_a',
        revision: 1,
        archived: false,
        resources: [],
        runnable: true
      },
      {
        roleId: 'role_arch',
        name: '归档角色',
        description: '',
        instructions: '',
        runtimeConfigId: 'rcfg_b',
        revision: 2,
        archived: true,
        resources: [],
        runnable: true
      }
    ];
    function Harness({ section, itemKey, res = [] }: { section: string; itemKey?: string; res?: any[] }) {
      const [popup, pop] = useState<any>(null);
      const popSpy = vi.fn();
      const closeSpy = vi.fn();
      const app = baseApp({
        section,
        key: itemKey,
        roles,
        res,
        configs: [],
        rt: [],
        refresh,
        pop: (node: any) => {
          pop(node);
          popSpy(node);
        },
        close: () => {
          pop(null);
          closeSpy();
        }
      });
      return (
        <ctx.Provider value={app}>
          <Studio />
          <ContextHost />
          <ConfirmHost />
          {popup}
        </ctx.Provider>
      );
    }

    renderNode(<Harness section="roles" />);
    await settle();
    click(findButton('已归档', container));
    const row = [...container.querySelectorAll('.shelfItem')].find((el) =>
      el.textContent?.includes('归档角色')
    )!;
    expect(row).toBeTruthy();
    const more = row.querySelector<HTMLButtonElement>('button[aria-label="更多操作：归档角色"]');
    expect(more).not.toBeNull();
    click(more);
    const menu = document.body.querySelector<HTMLElement>('[role="menu"]')!;
    expect(menu).not.toBeNull();
    expect(menu.textContent).toContain('查看详情');
    expect(menu.textContent).toContain('恢复');
    expect(menu.textContent).toContain('永久删除');
    click([...menu.querySelectorAll('button')].find((btn) => btn.textContent?.includes('恢复')));
    await settle();
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          url: '/api/roles/role_arch/unarchive',
          method: 'POST',
          body: { expectedRevision: 2 }
        })
      ])
    );
    expect(refresh).toHaveBeenCalledTimes(1);

    const moreAgain = [...container.querySelectorAll('.shelfItem')]
      .find((el) => el.textContent?.includes('归档角色'))!
      .querySelector<HTMLButtonElement>('button[aria-label="更多操作：归档角色"]');
    click(moreAgain);
    const menuAgain = document.body.querySelector<HTMLElement>('[role="menu"]')!;
    click([...menuAgain.querySelectorAll('button')].find((btn) => btn.textContent?.includes('永久删除')));
    const confirm = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(confirm).not.toBeNull();
    click([...confirm.querySelectorAll('button')].find((btn) => btn.textContent?.trim() === '永久删除'));
    await settle();
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ url: '/api/roles/role_arch', method: 'DELETE' })
      ])
    );
    expect(refresh).toHaveBeenCalledTimes(2);

    // Archived detail header exposes 恢复 and 永久删除 directly.
    renderNode(<Harness section="roles" itemKey="role_arch" />);
    await settle();
    const heading = container.querySelector('.studio .heading')!;
    expect(findButton('恢复', heading)).toBeDefined();
    expect(findButton('永久删除', heading)).toBeDefined();
    click(findButton('恢复', heading));
    await settle();
    expect(calls.filter((c) => c.url === '/api/roles/role_arch/unarchive')).toHaveLength(2);

    // Archived skills share the same restore/delete flow through /api/resources.
    const archivedSkill = {
      resourceId: 'skill:arch',
      kind: 'skill',
      name: '归档技能',
      description: '',
      revision: 2,
      archived: true,
      configuration: { sources: ['local'] },
      package: { files: [{ path: 'SKILL.md' }], totalBytes: 10 }
    };
    renderNode(<Harness section="skills" res={[archivedSkill]} />);
    await settle();
    click(findButton('已归档', container));
    const skillRow = [...container.querySelectorAll('.shelfItem')].find((el) =>
      el.textContent?.includes('归档技能')
    )!;
    const skillMore = skillRow.querySelector<HTMLButtonElement>(
      'button[aria-label="更多操作：归档技能"]'
    );
    expect(skillMore).not.toBeNull();
    click(skillMore);
    const skillMenu = document.body.querySelector<HTMLElement>('[role="menu"]')!;
    click([...skillMenu.querySelectorAll('button')].find((btn) => btn.textContent?.includes('恢复')));
    await settle();
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          url: '/api/skills/arch/unarchive',
          method: 'POST',
          body: { expectedRevision: 2 }
        })
      ])
    );

    renderNode(<Harness section="skills" itemKey="skill:arch" res={[archivedSkill]} />);
    await settle();
    const skillHeading = container.querySelector('.studio .heading')!;
    click(findButton('永久删除', skillHeading));
    const skillConfirm = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!;
    click(
      [...skillConfirm.querySelectorAll('button')].find(
        (btn) => btn.textContent?.trim() === '永久删除'
      )
    );
    await settle();
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ url: '/api/skills/arch', method: 'DELETE' })
      ])
    );
  });

  it('FUNC-06/07: Connections edits MCP servers, fixes modal title spacing, guards memory saves, and restores/deletes archived rows', async () => {
    const calls: Array<{ url: string; method: string; body: any }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ url, method, body });
        if (url === '/api/mcp/parse-json' && method === 'POST') {
          const parsed = JSON.parse(String(body.json)) as Record<string, any>;
          const entry = Object.entries(parsed.mcpServers)[0]!;
          const name = entry[0];
          const def = entry[1] as Record<string, any>;
          return jsonResponse({
            ok: true,
            data: {
              servers: [
                {
                  name,
                  definition:
                    def.type === 'http'
                      ? { name, transport: 'http', url: def.url }
                      : { name, transport: 'stdio', command: def.command, args: def.args || [] }
                }
              ]
            }
          });
        }
        return jsonResponse({ ok: true, data: {} });
      })
    );
    const refresh = vi.fn(async () => undefined);
    const res = [
      {
        resourceId: 'mcp:github',
        kind: 'mcp',
        name: 'github',
        description: 'GitHub tools',
        revision: 2,
        archived: false,
        package: { name: 'github', transport: 'http', url: 'https://old.example/mcp' }
      },
      {
        resourceId: 'mcp:old',
        kind: 'mcp',
        name: 'old',
        description: 'Old tools',
        revision: 1,
        archived: true,
        package: { name: 'old', transport: 'stdio', command: 'node', args: ['old.js'] }
      }
    ];
    const keys = [
      {
        credentialId: 'cred_1',
        alias: 'OpenAI',
        providerId: 'openai',
        usage: 'model-provider',
        status: 'active',
        version: 1
      }
    ];
    const mem = [
      {
        connectionId: 'mem:default',
        name: '共享记忆库',
        description: 'default',
        archived: true,
        revision: 2,
        resourceId: 'mem:default',
        resourceRef: { resourceId: 'mem:default', revision: 2 }
      },
      {
        connectionId: 'mem:custom',
        name: '项目记忆',
        description: 'custom',
        archived: true,
        revision: 2,
        resourceId: 'mem:custom',
        resourceRef: { resourceId: 'mem:custom', revision: 2 }
      }
    ];
    const roles = [{ roleId: 'r1', name: '助手', archived: false, resources: [] }];
    function Harness() {
      const [popup, pop] = useState<any>(null);
      const popSpy = vi.fn();
      const closeSpy = vi.fn();
      const app = baseApp({
        section: 'connections',
        roles,
        res,
        keys,
        mem,
        refresh,
        pop: (node: any) => {
          pop(node);
          popSpy(node);
        },
        close: () => {
          pop(null);
          closeSpy();
        }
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

    // Active MCP row exposes 编辑 button and context menu entry.
    const githubRow = [...container.querySelectorAll('.connectionRow')].find((row) =>
      row.textContent?.includes('github')
    )!;
    expect(githubRow).toBeTruthy();
    const editBtn = findExactButton('编辑', githubRow);
    expect(editBtn).toBeDefined();
    act(() => {
      flushSync(() => {
        githubRow.dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 })
        );
      });
    });
    const contextMenuEl = document.body.querySelector<HTMLElement>('[role="menu"]')!;
    expect(contextMenuEl.textContent).toContain('编辑 MCP 服务');
    act(() => {
      flushSync(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
    });

    click(editBtn);
    let dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.getAttribute('aria-label')).toBe('编辑 MCP 服务');
    const nameInput = dialog.querySelector<HTMLInputElement>('label input')!;
    expect(nameInput.value).toBe('github');
    expect(nameInput.disabled).toBe(true);
    const urlInput = [...dialog.querySelectorAll<HTMLInputElement>('input')].find(
      (input) => input.value === 'https://old.example/mcp'
    )!;
    expect(urlInput).toBeTruthy();
    setInputValue(urlInput, 'https://new.example/mcp');
    click(findButton('保存', dialog));
    await settle();
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          url: '/api/connections/mcps/github',
          method: 'PUT',
          body: expect.objectContaining({
            expectedRevision: 2,
            package: expect.objectContaining({ transport: 'http', url: 'https://new.example/mcp' })
          })
        })
      ])
    );
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();

    // Modal title spacing for API key and memory connection forms.
    click(findButton('API 密钥', container));
    await settle();
    click(findButton('新建 API 密钥', container));
    dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.getAttribute('aria-label')).toBe('新建 API 密钥');
    expect(dialog.querySelector('h2')?.textContent).toBe('新建 API 密钥');
    expect(findButton('保存', dialog)?.disabled).toBe(true);
    click(dialog.querySelector('button[aria-label="关闭弹窗"]'));
    await settle();

    click(findButton('记忆连接', container));
    await settle();
    click(findButton('新建记忆连接', container));
    dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.getAttribute('aria-label')).toBe('新建记忆连接');
    const saveBtn = findButton('保存', dialog)!;
    expect(saveBtn.disabled).toBe(true);
    const memoryName = dialog.querySelector<HTMLInputElement>('label input')!;
    setInputValue(memoryName, '新记忆');
    expect(findButton('保存', dialog)!.disabled).toBe(false);
    click(dialog.querySelector('button[aria-label="关闭弹窗"]'));
    await settle();

    // Archived MCP rows can be restored and permanently deleted.
    click(findButton('MCP 服务', container));
    await settle();
    click(findExactButton('已归档', container));
    await settle();
    const archivedMcpRow = [...container.querySelectorAll('.connectionRow')].find((row) =>
      row.textContent?.includes('old')
    )!;
    expect(archivedMcpRow).toBeTruthy();
    click(findButton('恢复', archivedMcpRow));
    await settle();
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          url: '/api/connections/mcps/old/unarchive',
          method: 'POST',
          body: { expectedRevision: 1 }
        })
      ])
    );
    click(findButton('永久删除', archivedMcpRow));
    let confirm = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(confirm).not.toBeNull();
    click(
      [...confirm.querySelectorAll('button')].find(
        (btn) => btn.textContent?.trim() === '永久删除'
      )
    );
    await settle();
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ url: '/api/connections/mcps/old', method: 'DELETE' })
      ])
    );

    // Archived memory connections restore/delete custom rows; default cannot be permanently deleted.
    click(findButton('记忆连接', container));
    await settle();
    click(findExactButton('已归档', container));
    await settle();
    const defaultRow = [...container.querySelectorAll('.connectionRow')].find((row) =>
      row.textContent?.includes('共享记忆库')
    )!;
    expect(defaultRow).toBeTruthy();
    expect(findButton('恢复', defaultRow)).toBeDefined();
    expect(findButton('永久删除', defaultRow)).toBeUndefined();
    const customRow = [...container.querySelectorAll('.connectionRow')].find((row) =>
      row.textContent?.includes('项目记忆')
    )!;
    click(findButton('恢复', customRow));
    await settle();
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          url: '/api/memory-connections/mem:custom/unarchive',
          method: 'POST',
          body: { expectedRevision: 2 }
        })
      ])
    );
    click(findButton('永久删除', customRow));
    confirm = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!;
    click(
      [...confirm.querySelectorAll('button')].find(
        (btn) => btn.textContent?.trim() === '永久删除'
      )
    );
    await settle();
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          url: '/api/memory-connections/mem:custom',
          method: 'DELETE'
        })
      ])
    );
  });

  it('U7-QA-01: federated Studio surfaces archived panorama assets and reloads panorama after archive/unarchive/delete', async () => {
    const calls: Array<{ url: string; method: string; body: any }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ url, method, body });
        if (url.includes('ephemeral-roles')) return jsonResponse({ ok: true, data: { items: [] } });
        if (url.includes('skills/updates')) {
          return jsonResponse({ ok: true, data: { items: {}, jobs: {}, checkedAt: null, cached: false } });
        }
        if (url.includes('/package?')) return jsonResponse({ ok: true, data: { files: [] } });
        return jsonResponse({ ok: true, data: {} });
      })
    );
    const selfMachine = makeMachine({
      machineId: 'mch_self',
      label: '主机甲',
      isSelf: true,
      online: true
    });
    const activeRoleAsset = {
      assetKey: 'role:role_active',
      name: '活跃角色',
      description: '活跃描述',
      avatar: 'pixel:coder',
      ephemeral: false,
      installedCount: 1,
      applicableCount: 1,
      unknownMachineIds: [],
      hasVariantDiff: false,
      activeSessionCount: 0,
      instances: [
        {
          machineId: 'mch_self',
          roleId: 'role_active',
          name: '活跃角色',
          definitionFingerprint: 'fp-active',
          runtimeLabel: null,
          missingSkillCount: 0,
          activeSessionCount: 0,
          archived: false,
          isSnapshot: false,
          updatedAt: '2026-12-22T00:00:00.000Z'
        }
      ]
    };
    const archivedRoleAsset = {
      ...activeRoleAsset,
      assetKey: 'role:role_arch',
      name: '归档角色',
      description: '归档描述',
      instances: [
        {
          ...activeRoleAsset.instances[0],
          roleId: 'role_arch',
          name: '归档角色',
          definitionFingerprint: 'fp-archived',
          archived: true
        }
      ]
    };
    const reloadPanorama = vi.fn(async () => null);
    const fed = makeFed({
      isFederated: true,
      selfMachine,
      activeScopeMachineId: 'mch_self',
      panorama: {
        generatedAt: '2026-12-22T00:00:00.000Z',
        selfMachineId: 'mch_self',
        isFederated: true,
        machines: [],
        roleAssets: [activeRoleAsset, archivedRoleAsset],
        skillAssets: []
      } as any,
      reloadPanorama
    });
    const refresh = vi.fn(async () => undefined);
    const activeRole = {
      roleId: 'role_active',
      name: '活跃角色',
      description: '活跃描述',
      avatar: 'pixel:coder',
      instructions: '',
      runtimeConfigId: 'rcfg_a',
      revision: 1,
      archived: false,
      resources: [],
      runnable: true
    };
    const archivedRole = {
      ...activeRole,
      roleId: 'role_arch',
      name: '归档角色',
      description: '归档描述',
      revision: 2,
      archived: true
    };
    function Harness({ itemKey, roles = [] }: { itemKey?: string; roles?: any[] }) {
      const [popup, pop] = useState<any>(null);
      const popSpy = vi.fn();
      const closeSpy = vi.fn();
      const app = baseApp({
        section: 'roles',
        key: itemKey,
        roles,
        res: [],
        configs: [],
        rt: [],
        federation: fed,
        refresh,
        pop: (node: any) => {
          pop(node);
          popSpy(node);
        },
        close: () => {
          pop(null);
          closeSpy();
        }
      });
      return (
        <ctx.Provider value={app}>
          <Studio />
          <ContextHost />
          <ConfirmHost />
          {popup}
        </ctx.Provider>
      );
    }

    renderNode(<Harness />);
    await settle();
    const archivedTab = findButton('已归档 1', container);
    expect(archivedTab).toBeDefined();
    click(archivedTab);
    expect(container.textContent).toContain('归档角色');
    expect(container.textContent).toContain('归档描述');

    renderNode(<Harness itemKey="role_arch" roles={[archivedRole]} />);
    await settle();
    const archivedHeading = container.querySelector('.studio .heading')!;
    expect(archivedHeading.textContent).toContain('已归档');
    click(findButton('恢复', archivedHeading));
    await settle();
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          url: '/api/roles/role_arch/unarchive',
          method: 'POST',
          body: { expectedRevision: 2 }
        })
      ])
    );
    expect(reloadPanorama).toHaveBeenCalledTimes(1);

    renderNode(<Harness itemKey="role_active" roles={[activeRole]} />);
    await settle();
    const activeHeading = container.querySelector('.studio .heading')!;
    click(findButton('归档', activeHeading));
    const archiveConfirm = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(archiveConfirm).not.toBeNull();
    click(
      [...archiveConfirm.querySelectorAll('button')].find(
        (btn) => btn.textContent?.trim() === '归档'
      )
    );
    await settle();
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          url: '/api/roles/role_active/archive',
          method: 'POST',
          body: { expectedRevision: 1 }
        })
      ])
    );
    expect(reloadPanorama).toHaveBeenCalledTimes(2);

    renderNode(<Harness itemKey="role_arch" roles={[archivedRole]} />);
    await settle();
    const deleteHeading = container.querySelector('.studio .heading')!;
    click(findButton('永久删除', deleteHeading));
    const deleteConfirm = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(deleteConfirm).not.toBeNull();
    click(
      [...deleteConfirm.querySelectorAll('button')].find(
        (btn) => btn.textContent?.trim() === '永久删除'
      )
    );
    await settle();
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ url: '/api/roles/role_arch', method: 'DELETE' })
      ])
    );
    expect(reloadPanorama).toHaveBeenCalledTimes(3);
  });

  it('U7-QA-01: workspace.css reveals .rowMore on desktop hover/focus-within for thread and shelfItem rows', () => {
    const css = readFileSync(join(import.meta.dirname, '..', 'shared', 'workspace.css'), 'utf8');
    expect(css).toMatch(/\.rowMore\{display:none\}/);
    expect(css).toMatch(/\.thread:hover \.rowMore/);
    expect(css).toMatch(/\.thread:focus-within \.rowMore/);
    expect(css).toMatch(/\.shelfItem:hover \.rowMore/);
    expect(css).toMatch(/\.shelfItem:focus-within \.rowMore/);
    expect(css).toMatch(
      /\.thread:hover \.rowMore,[^{]*\{display:\s*inline-flex\}/
    );
  });

  it('FUNC-09: Sharing keeps the searchable checkbox checked when destination targets change, and parseShare reads the new envelope attributes', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/task-space/shares/preview') {
          return jsonResponse({
            ok: true,
            data: {
              turns: [{ turnIndex: 1, userText: '问', assistantText: '答' }],
              summaryDraft: '摘要'
            }
          });
        }
        return jsonResponse({ ok: true, data: {} });
      })
    );
    const app = baseApp({
      chats: [
        { chatId: 'c1', title: '来源对话', directory: '/repo' },
        { chatId: 'c2', title: '接收对话', directory: '/repo' }
      ],
      roles: [{ roleId: 'r1', name: '助手', archived: false }]
    });
    renderNode(
      <ctx.Provider value={app}>
        <ShareTrigger chat={{ chatId: 'c1', title: '来源对话', directory: '/repo' }} />
      </ctx.Provider>
    );
    click(container.querySelector('button[aria-label="分享对话"]'));
    await settle();
    click(findButton('总结与历史', document.body));
    await settle();
    const checkbox = (): HTMLInputElement => {
      const label = [...document.querySelectorAll('label')].find((el) =>
        el.textContent?.includes('授权接收方检索本次脱敏历史快照')
      )!;
      return label.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    };
    expect(checkbox().checked).toBe(false);
    click(checkbox());
    expect(checkbox().checked).toBe(true);

    click(document.querySelector('button[aria-label="选择接收对话"]'));
    const targetOption = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(
      (btn) => btn.textContent?.includes('接收对话')
    );
    click(targetOption);
    expect(checkbox().checked).toBe(true);

    click(document.querySelector('button[aria-label="分享至"]'));
    const destOption = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(
      (btn) => btn.textContent?.includes('项目任务')
    );
    click(destOption);
    await settle();
    expect(checkbox().checked).toBe(true);

    const envelope =
      '<sidera_conversation_share id="shr_1" mode="selected_turns" title="A · 分享" source_title="A &amp; B" source-chat="c1" turns="2" searchable="true" created-at="2026-12-22T00:00:00.000Z">\n### 第 1 轮\n\n**用户**\n\n问\n\n**助手**\n\n答\n</sidera_conversation_share>';
    expect(parseShare(envelope)).toMatchObject({
      id: 'shr_1',
      title: 'A & B',
      label: '精选 2 轮',
      searchable: true
    });
  });
});
