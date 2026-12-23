// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'postcss';
import { act, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ctx, ConfirmHost } from '../shared/core';
import { ContextHost } from '../shared/ContextMenu';
import { LevelTrail } from '../shared/LevelTrail';
import { NavigationHistory, type NavApplyMeta, type NavFrame } from '../shell/navigation-history';
import { Editor } from '../panels/roles/RoleEditor';
import { App } from '../main';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

class MockEventSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  readonly url: string;
  readyState = MockEventSource.OPEN;
  onopen: ((ev: Event) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  constructor(url: string) {
    super();
    this.url = url;
  }
  close() {
    this.readyState = MockEventSource.CLOSED;
  }
}

class MockIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });
}

async function settle(rounds = 8) {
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

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  act(() => {
    flushSync(() => {
      setter.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
  });
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  (globalThis as any).IntersectionObserver = MockIntersectionObserver;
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
  Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1440 });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    flushSync(() => root.unmount());
  });
  container.remove();
  document.body.innerHTML = '';
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Step 3 clean endpoints and seam contracts', () => {
  it('App.refresh uses /api/skills and /api/connections/mcps and never touches retired endpoints', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        calls.push(`${method} ${url}`);
        const path = url.split('?')[0] ?? url;
        if (url === '/api/remote/status') {
          return jsonResponse({
            ok: true,
            data: {
              authenticated: true,
              authMode: 'local_loopback',
              remoteEnabled: false,
              machineId: 'mch_self',
              machineLabel: '本机'
            }
          });
        }
        if (path === '/api/federation/status') {
          return jsonResponse({ error: 'not_found', message: 'federation unavailable' }, 404);
        }
        if (path === '/api/federation/panorama') {
          return jsonResponse({ error: 'not_found', message: 'panorama unavailable' }, 404);
        }
        if (path === '/api/chats') return jsonResponse({ ok: true, data: [] });
        if (path === '/api/roles') return jsonResponse({ ok: true, data: [] });
        if (path === '/api/runtimes') {
          return jsonResponse({ ok: true, data: [], preferences: {} });
        }
        if (path === '/api/skills' || path === '/api/connections/mcps') {
          return jsonResponse({ ok: true, data: [] });
        }
        if (path === '/api/credentials' || path === '/api/memory-connections') {
          return jsonResponse({ ok: true, data: [] });
        }
        if (path === '/api/local-apps') {
          return jsonResponse({ ok: true, data: { apps: [] } });
        }
        if (path === '/api/task-space/summaries') return jsonResponse({ ok: true, data: [] });
        if (path === '/api/cli/worktrees/peer-bindings') {
          return jsonResponse({ ok: true, data: { bindings: {} } });
        }
        return jsonResponse({ ok: true, data: [] });
      })
    );
    history.replaceState(null, '', '/chats');
    act(() => {
      flushSync(() => root.render(<App />));
    });
    await waitFor(() => calls.some((c) => c.includes('/api/skills?includeArchived=true')));
    await settle(4);
    expect(calls.some((c) => c.includes('/api/skills?includeArchived=true'))).toBe(true);
    expect(calls.some((c) => c.includes('/api/connections/mcps?includeArchived=true'))).toBe(true);
    expect(calls.some((c) => c.includes('/api/resources'))).toBe(false);
    expect(calls.some((c) => c.includes('/api/runtime-configs'))).toBe(false);
  });

  it('RoleEditor saves runtime bindings directly through POST/PATCH /api/roles with zero runtime-configs calls', async () => {
    const fetched: Array<{ url: string; method: string; body?: any }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        let body: any;
        if (init?.body && typeof init.body === 'string') body = JSON.parse(init.body);
        fetched.push({ url, method, body });
        if (url.includes('auth-status')) {
          return jsonResponse({ ok: true, data: { models: [] } });
        }
        if (url.endsWith('/api/roles') && method === 'POST') {
          return jsonResponse({ ok: true, data: { roleId: 'role-new', ...body } });
        }
        if (url.includes('/api/roles/') && method === 'PATCH') {
          return jsonResponse({ ok: true, data: { roleId: 'role-edit', ...body } });
        }
        return jsonResponse({ ok: true, data: {} });
      })
    );
    const app = {
      section: 'roles',
      key: 'new',
      seed: {},
      go: vi.fn(),
      pop: vi.fn(),
      close: vi.fn(),
      refresh: vi.fn().mockResolvedValue(undefined),
      fresh: vi.fn(),
      chats: [],
      prefs: {},
      keys: [],
      rt: [
        {
          runtimeId: 'rt-codex',
          kind: 'codex',
          version: '1.0',
          brand: { name: 'Codex' },
          capabilities: { permissionModes: { status: 'supported', constraints: { supportedModes: ['full-access'] } } }
        }
      ],
      configs: [],
      roles: [],
      res: [],
      setFormDirty: vi.fn()
    };
    act(() => {
      flushSync(() =>
        root.render(
          <ctx.Provider value={app}>
            <Editor
              preset={{
                runtimeId: 'rt-codex',
                model: { providerId: 'openai', modelId: 'gpt-6' },
                name: '新建角色',
                description: '直接绑定运行时'
              }}
            />
          </ctx.Provider>
        )
      );
    });
    const createBtn = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      (b.textContent || '').trim() === '创建'
    )!;
    expect(createBtn).toBeTruthy();
    click(createBtn);
    await settle(4);
    const createCall = fetched.find((c) => c.url.endsWith('/api/roles') && c.method === 'POST');
    expect(createCall).toBeTruthy();
    expect(createCall!.body).toMatchObject({
      name: '新建角色',
      runtimeId: 'rt-codex',
      authSource: 'native_current',
      credentialIds: [],
      model: { providerId: 'openai', modelId: 'gpt-6' },
      thinking: null
    });
    expect(fetched.some((c) => c.url.includes('runtime-configs'))).toBe(false);
    expect(fetched.some((c) => c.url.includes('/resources'))).toBe(false);

    // Existing role edit path PATCH /api/roles/:id directly.
    fetched.length = 0;
    const existing = {
      roleId: 'role-edit',
      name: '编辑角色',
      description: '已有角色',
      instructions: '',
      revision: 3,
      archived: false,
      runtimeId: 'rt-codex',
      authSource: 'workbench_credential',
      credentialIds: ['cred-1'],
      model: { providerId: 'openai', modelId: 'gpt-6' },
      thinking: { variant: 'high' },
      resources: []
    };
    act(() => {
      flushSync(() =>
        root.render(
          <ctx.Provider value={{ ...app, key: 'role-edit', roles: [existing] }}>
            <Editor key="role-edit" item={existing} />
          </ctx.Provider>
        )
      );
    });
    const saveBtn = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('保存修改')
    )!;
    click(saveBtn);
    await settle(4);
    const patchCall = fetched.find((c) => c.url.endsWith('/api/roles/role-edit') && c.method === 'PATCH');
    expect(patchCall).toBeTruthy();
    expect(patchCall!.body).toMatchObject({
      runtimeId: 'rt-codex',
      authSource: 'workbench_credential',
      credentialIds: ['cred-1'],
      model: { providerId: 'openai', modelId: 'gpt-6' },
      thinking: { variant: 'high' },
      expectedRevision: 3
    });
    expect(fetched.some((c) => c.url.includes('runtime-configs'))).toBe(false);
  });

  it('renders reusable LevelTrail with ol/li, back, ancestors, current and narrow full-path Pop', () => {
    const back = vi.fn();
    const root1 = vi.fn();
    const root2 = vi.fn();
    const mid = vi.fn();
    act(() => {
      flushSync(() =>
        root.render(
          <LevelTrail
            ariaLabel="需求路径"
            back={{ label: '对话', ariaLabel: '返回对话', onClick: back }}
            ancestors={[
              { label: '项目甲', onClick: root1 },
              { label: '中段', onClick: mid },
              { label: '需求D', onClick: root2 }
            ]}
            current="任务A"
            endSlot={<button type="button" className="endSlotBtn">切换</button>}
          />
        )
      );
    });
    const nav = container.querySelector('nav.levelTrail[aria-label="需求路径"]')!;
    expect(nav).toBeTruthy();
    expect(nav.querySelectorAll(':scope > ol > li').length).toBeGreaterThan(0);
    const backBtn = nav.querySelector<HTMLButtonElement>('button.levelBack')!;
    expect(backBtn.textContent).toContain('对话');
    expect(backBtn.querySelector('svg')).toBeTruthy();
    expect(nav.querySelector('.levelCurrent')?.getAttribute('aria-current')).toBe('page');
    expect(nav.querySelector('.levelCurrent')?.textContent).toBe('任务A');
    expect(nav.querySelector('.levelAncestor')?.textContent).toContain('项目甲');
    expect(nav.querySelector('.levelSep')?.getAttribute('aria-hidden')).toBe('true');
    expect(nav.querySelector('.levelMore')?.getAttribute('aria-label')).toBe('完整路径');
    expect(nav.querySelector('.levelMoreList')).toBeNull();
    click(nav.querySelector('.levelMore'));
    const popButtons = [...document.body.querySelectorAll<HTMLButtonElement>('.levelMoreList button')];
    expect(popButtons.map((b) => b.textContent)).toEqual(['项目甲', '中段', '需求D']);
    click(popButtons[0]);
    expect(root1).toHaveBeenCalledTimes(1);
    click(backBtn);
    expect(back).toHaveBeenCalledTimes(1);
    expect(nav.querySelector('.endSlotBtn')).toBeTruthy();
  });

  it('NavigationHistory pushes same-URL drilldowns, replaces siblings, keeps opaque project refs and degrades safely', () => {
    history.replaceState(null, '', '/chats');
    const applied: Array<{ frame: NavFrame; meta: NavApplyMeta }> = [];
    const nav = new NavigationHistory({
      apply: (frame, meta) => applied.push({ frame, meta })
    });
    const dispose = nav.attach();
    try {
      expect(applied.length).toBe(1);
      expect(history.state.sideraNav).toMatchObject({ v: 1, path: 'chats', layer: 'list', index: 0 });
      const chainId = history.state.sideraNav.chainId;

      nav.enter({ path: 'chats', section: 'chats', layer: 'project', projectPath: '/secret/repo', parent: true });
      expect(location.pathname).toBe('/chats');
      expect(history.state.sideraNav).toMatchObject({ layer: 'project', index: 1, path: 'chats' });
      expect(history.state.sideraNav.parentEntryId).toBeTruthy();
      expect(JSON.stringify(history.state)).not.toContain('/secret/repo');
      const projectRef = history.state.sideraNav.projectRef;
      expect(projectRef).toMatch(/^proj_/);
      expect(nav.resolveProjectRef(projectRef)).toBe('/secret/repo');

      nav.enter({
        path: 'chats',
        section: 'chats',
        layer: 'demand',
        projectPath: '/secret/repo',
        demandId: 'dmd_1',
        parent: true
      });
      expect(history.state.sideraNav).toMatchObject({ layer: 'demand', demandId: 'dmd_1', index: 2 });

      // Same-level demand switch replaces the current slot.
      const demandEntryId = history.state.sideraNav.entryId;
      nav.enter({
        path: 'chats',
        section: 'chats',
        layer: 'demand',
        projectPath: '/secret/repo',
        demandId: 'dmd_2'
      });
      expect(history.state.sideraNav).toMatchObject({
        layer: 'demand',
        demandId: 'dmd_2',
        index: 2,
        entryId: demandEntryId
      });

      nav.enter({
        path: 'chats',
        section: 'chats',
        layer: 'task',
        projectPath: '/secret/repo',
        demandId: 'dmd_2',
        taskId: 'tsk_a',
        pane: 'demand',
        parent: true
      });
      expect(history.state.sideraNav).toMatchObject({ layer: 'task', taskId: 'tsk_a', index: 3 });
      const taskAEntry = history.state.sideraNav.entryId;
      nav.enter({
        path: 'chats',
        section: 'chats',
        layer: 'task',
        projectPath: '/secret/repo',
        demandId: 'dmd_2',
        taskId: 'tsk_b',
        pane: 'demand',
        parent: true
      });
      expect(history.state.sideraNav).toMatchObject({ layer: 'task', taskId: 'tsk_b', index: 4 });
      expect(history.state.sideraNav.parentEntryId).toBe(taskAEntry);
      expect(history.state.sideraNav.chainId).toBe(chainId);
      expect(location.pathname).toBe('/chats');

      // Cross-module jump pushes but does not attach a fake structural parent.
      nav.enter({ path: 'roles', section: 'roles', layer: 'list' });
      expect(history.state.sideraNav).toMatchObject({ path: 'roles', section: 'roles', index: 5 });
      expect(history.state.sideraNav.parentEntryId).toBeUndefined();
      expect(location.pathname).toBe('/roles');

      // Entering a role detail pushes from the list root; switching sibling role replaces.
      nav.enter({ path: 'roles/role-a', section: 'roles', layer: 'object' });
      expect(history.state.sideraNav).toMatchObject({ path: 'roles/role-a', index: 6 });
      const roleEntry = history.state.sideraNav.entryId;
      nav.enter({ path: 'roles/role-b', section: 'roles', layer: 'object' });
      expect(history.state.sideraNav).toMatchObject({
        path: 'roles/role-b',
        index: 6,
        entryId: roleEntry
      });
    } finally {
      dispose();
    }
  });

  it('handles direct deep entry, unknown history state, unresolved projectRef and dirty confirm guards', async () => {
    history.replaceState(null, '', '/roles/manager');
    const applied: Array<{ frame: NavFrame; meta: NavApplyMeta }> = [];
    const nav = new NavigationHistory({ apply: (frame, meta) => applied.push({ frame, meta }) });
    let dispose = nav.attach();
    try {
      expect(applied[0].frame).toMatchObject({ path: 'roles/manager', section: 'roles', layer: 'object', index: 0 });
      // Direct deep entry has no in-page parent: up uses replaceState, never guesses history.length.
      nav.up({ path: 'roles', section: 'roles', layer: 'list' });
      expect(location.pathname).toBe('/roles');
      expect(applied.at(-1)!.frame).toMatchObject({ path: 'roles', layer: 'list', index: 0 });
      expect(history.state.sideraNav.path).toBe('roles');
    } finally {
      dispose();
    }

    // Browser back/forward history traversal between roles list and detail.
    history.replaceState(null, '', '/roles/manager');
    applied.length = 0;
    const nav2 = new NavigationHistory({ apply: (frame, meta) => applied.push({ frame, meta }) });
    dispose = nav2.attach();
    try {
      nav2.up({ path: 'roles', section: 'roles', layer: 'list' });
      expect(location.pathname).toBe('/roles');
      nav2.enter({ path: 'roles/manager', section: 'roles', layer: 'object' });
      expect(location.pathname).toBe('/roles/manager');
      await act(async () => {
        history.back();
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(location.pathname).toBe('/roles');
      expect(applied.at(-1)!.frame).toMatchObject({ path: 'roles', layer: 'list' });
      await act(async () => {
        history.forward();
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(location.pathname).toBe('/roles/manager');
      expect(applied.at(-1)!.frame).toMatchObject({ path: 'roles/manager', layer: 'object' });
    } finally {
      dispose();
    }

    // Unresolved opaque project ref after a simulated reload degrades to the chat entry with a notice.
    history.replaceState(
      {
        other: 'kept',
        sideraNav: {
          v: 1,
          chainId: 'chain-x',
          entryId: 'entry-x',
          index: 3,
          parentEntryId: 'entry-p',
          section: 'chats',
          path: 'chats',
          machineId: null,
          layer: 'project',
          projectRef: 'proj_missing_ref'
        }
      },
      '',
      '/chats'
    );
    applied.length = 0;
    const nav3 = new NavigationHistory({ apply: (frame, meta) => applied.push({ frame, meta }) });
    dispose = nav3.attach();
    try {
      expect(applied.at(-1)!.frame).toMatchObject({ path: 'chats', section: 'chats', layer: 'list' });
      expect(applied.at(-1)!.meta.notice).toContain('任务空间已不可用');
      expect((history.state as any).other).toBe('kept');
      expect(location.pathname).toBe('/chats');
    } finally {
      dispose();
    }

    // Dirty guard: leaving asks once; cancel aborts; confirm proceeds.
    history.replaceState(null, '', '/roles/manager');
    let dirty = true;
    let allow = false;
    const confirmLeave = vi.fn(async () => allow);
    const nav4 = new NavigationHistory({
      apply: () => undefined,
      getDirty: () => dirty,
      confirmLeave
    });
    dispose = nav4.attach();
    try {
      nav4.enter({ path: 'roles', section: 'roles', layer: 'list' });
      await Promise.resolve();
      expect(confirmLeave).toHaveBeenCalledTimes(1);
      expect(location.pathname).toBe('/roles/manager');
      expect(nav4.currentFrame?.path).toBe('roles/manager');
      allow = true;
      nav4.enter({ path: 'roles', section: 'roles', layer: 'list' });
      await Promise.resolve();
      await Promise.resolve();
      expect(confirmLeave).toHaveBeenCalledTimes(2);
      expect(location.pathname).toBe('/roles');
      expect(nav4.currentFrame?.path).toBe('roles');
      dirty = false;
    } finally {
      dispose();
    }
  });
});

describe('Step 3 panels speak clean domain endpoints', () => {
  it('SkillsPanel + SkillDetail use /api/skills/* for load, save, archive and restore', async () => {
    const calls: Array<{ url: string; method: string; body?: any }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        let body: any;
        if (init?.body && typeof init.body === 'string') body = JSON.parse(init.body);
        calls.push({ url, method, body });
        if (url.includes('/api/skills/updates')) {
          return jsonResponse({ ok: true, data: { items: {}, jobs: {}, checkedAt: '2026-12-22T00:00:00Z', cached: true } });
        }
        if (url.includes('/api/skills/s1/package')) {
          return jsonResponse({
            ok: true,
            data: {
              format: 'sidera-skill-v1',
              totalBytes: 12,
              files: [{ path: 'SKILL.md', encoding: 'utf8', content: '---\nname: s1\n---\nold body', sizeBytes: 12 }]
            }
          });
        }
        if (url.includes('/api/skills/s1/archive') || url.includes('/api/skills/s1/unarchive')) {
          return jsonResponse({ ok: true, data: { slug: 's1', resourceId: 'skill:s1', archived: method === 'POST' && url.includes('/archive') } });
        }
        if (url.endsWith('/api/skills/s1/package') && method === 'PUT') {
          return jsonResponse({ ok: true, data: { slug: 's1', revision: 3 } });
        }
        return jsonResponse({ ok: true, data: {} });
      })
    );
    const skill = {
      slug: 's1',
      resourceId: 'skill:s1',
      kind: 'skill',
      name: '技能一',
      description: '技能描述',
      revision: 2,
      archived: false,
      configuration: { slug: 's1', sources: ['local'] },
      package: { format: 'sidera-skill-v1', totalBytes: 12, files: [{ path: 'SKILL.md' }] }
    };
    const app: any = {
      section: 'skills',
      key: 's1',
      seed: {},
      skills: [skill],
      res: [skill],
      roles: [],
      rt: [],
      configs: [],
      pulse: 0,
      pref: {},
      federation: undefined,
      go: vi.fn(),
      pop: vi.fn(),
      close: vi.fn(),
      refresh: vi.fn(async () => undefined),
      fresh: vi.fn(),
      setFormDirty: vi.fn(),
      nav: undefined,
      navFrame: null
    };
    const { SkillsPanel } = await import('../panels/skills/SkillsPanel');
    act(() => {
      flushSync(() =>
        root.render(
          <ctx.Provider value={app}>
            <ConfirmHost />
            <SkillsPanel />
          </ctx.Provider>
        )
      );
    });
    await waitFor(() => Boolean(document.body.textContent?.includes('old body')));
    // Switch to source editing and save a package.
    const editTab = [...document.body.querySelectorAll<HTMLButtonElement>('.skillDocument .seg button, .skillDocument .tabs button')].find((b) =>
      b.textContent?.includes('源码编辑')
    )!;
    click(editTab);
    await settle(3);
    await waitFor(() => Boolean(document.body.querySelector('.skillDocument textarea')));
    const textarea = document.body.querySelector<HTMLTextAreaElement>('.skillDocument textarea')!;
    setInputValue(textarea, '---\nname: s1\n---\nnew body');
    const savePkg = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('保存文件包')
    )!;
    click(savePkg);
    await settle(4);
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ url: '/api/skills/s1/package?revision=2' }),
        expect.objectContaining({
          url: '/api/skills/s1/package',
          method: 'PUT',
          body: expect.objectContaining({
            expectedRevision: 2,
            package: expect.objectContaining({
              format: 'sidera-skill-v1',
              files: [expect.objectContaining({ path: 'SKILL.md', content: '---\nname: s1\n---\nnew body' })]
            })
          })
        })
      ])
    );
    // Archive from the panel uses /api/skills/:slug/archive.
    const archiveBtn = [...document.body.querySelectorAll<HTMLButtonElement>('.studio .heading button')].find((b) =>
      b.textContent?.includes('归档')
    )!;
    click(archiveBtn);
    const approve = [...document.body.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find((b) =>
      b.textContent?.includes('归档')
    )!;
    click(approve);
    await settle(4);
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          url: '/api/skills/s1/archive',
          method: 'POST',
          body: { expectedRevision: 2 }
        })
      ])
    );
    expect(calls.some((c) => c.url.includes('/api/resources') || c.url.includes('runtime-configs'))).toBe(false);
  });

  it('ConnectionsPanel MCP edit/archive use /api/connections/mcps/*', async () => {
    const calls: Array<{ url: string; method: string; body?: any }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        let body: any;
        if (init?.body && typeof init.body === 'string') body = JSON.parse(init.body);
        calls.push({ url, method, body });
        if (url.includes('/api/mcp/parse-json')) {
          return jsonResponse({
            ok: true,
            data: { servers: [{ name: 'github', definition: { transport: 'http', url: body?.json?.mcpServers?.github?.url || 'https://new.example/mcp' } }] }
          });
        }
        return jsonResponse({ ok: true, data: {} });
      })
    );
    const mcp = {
      name: 'github',
      resourceId: 'mcp:github',
      kind: 'mcp',
      description: 'old desc',
      archived: false,
      revision: 2,
      configuration: {},
      package: { transport: 'http', url: 'https://old.example/mcp' }
    };
    const app: any = {
      section: 'connections',
      key: undefined,
      seed: {},
      keys: [],
      roles: [],
      res: [mcp],
      mcps: [mcp],
      mem: [],
      rt: [],
      configs: [],
      pulse: 0,
      federation: undefined,
      go: vi.fn(),
      pop: vi.fn(),
      close: vi.fn(),
      refresh: vi.fn(async () => undefined),
      fresh: vi.fn(),
      mobile: false,
      mob: vi.fn(),
      setFormDirty: vi.fn(),
      nav: undefined,
      navFrame: null
    };
    const { Connections } = await import('../panels/connections/ConnectionsPanel');
    function Harness() {
      const [popup, setPopup] = useState<any>(null);
      return (
        <ctx.Provider value={{ ...app, pop: setPopup, close: () => setPopup(null) }}>
          <ConfirmHost />
          <ContextHost />
          <Connections />
          {popup}
        </ctx.Provider>
      );
    }
    act(() => {
      flushSync(() => root.render(<Harness />));
    });
    const row = [...container.querySelectorAll<HTMLElement>('.connectionRow')].find((r) =>
      r.textContent?.includes('github')
    )!;
    expect(row).toBeTruthy();
    const editBtn = [...row.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === '编辑')!;
    click(editBtn);
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.getAttribute('aria-label')).toBe('编辑 MCP 服务');
    const urlInput = [...dialog.querySelectorAll<HTMLInputElement>('input')].find(
      (input) => input.value === 'https://old.example/mcp'
    )!;
    setInputValue(urlInput, 'https://new.example/mcp');
    const saveBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('保存')
    )!;
    click(saveBtn);
    await settle(4);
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
    // Archive action
    const archiveBtn = [...container.querySelectorAll<HTMLButtonElement>('.connectionRow button')].find((b) =>
      b.textContent?.includes('归档')
    )!;
    click(archiveBtn);
    const confirmBtn = [...document.body.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find((b) =>
      b.textContent?.trim() === '归档'
    )!;
    click(confirmBtn);
    await settle(4);
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          url: '/api/connections/mcps/github/archive',
          method: 'POST',
          body: { expectedRevision: 2 }
        })
      ])
    );
    expect(calls.some((c) => c.url.includes('/api/resources') || c.url.includes('runtime-configs'))).toBe(false);
  });
});

function taskFixture(overrides: Record<string, any> = {}) {
  return {
    taskId: 'tsk_a',
    projectKey: '/repo/proj',
    demandId: 'dmd_1',
    title: '任务 A',
    category: 'feature',
    status: 'in_progress',
    effectiveStatus: 'in_progress',
    needsMeReason: null,
    effectiveNeedsMeReason: null,
    goalSummary: '完成功能 A',
    progressSummary: '',
    ownerRoleId: 'role-dev',
    activeChatId: null,
    activeDispatchId: null,
    worktreePath: null,
    branch: null,
    subtopic: null,
    dependsOnTaskIds: [],
    commitSha: null,
    verificationStatus: 'unverified',
    verificationSummary: '',
    sortOrder: 1000,
    revision: 1,
    archivedAt: null,
    createdAt: '2026-12-20T09:00:00.000Z',
    updatedAt: '2026-12-20T10:00:00.000Z',
    pulse: null,
    sessionDetached: false,
    dependencyState: { total: 0, completed: 0, ready: true, blockingTitles: [] },
    ...overrides
  };
}

function makeTaskSpaceFixture() {
  const roles = [
    { roleId: 'role-mgr', name: '项目总管', avatar: 'pixel:manager', archived: false, permissionMode: 'full-access', studioAuthority: true, runtimeId: 'rt-codex', resources: [], runnable: true },
    { roleId: 'role-dev', name: '全栈开发', avatar: 'pixel:coder', archived: false, permissionMode: 'full-access', studioAuthority: false, runtimeId: 'rt-codex', resources: [], runnable: true }
  ];
  const overview = { summary: '', milestones: [], notes: [], workstreams: [] };
  const taskB = taskFixture({
    taskId: 'tsk_b',
    title: '任务 B',
    status: 'done',
    effectiveStatus: 'done',
    goalSummary: '前置任务 B',
    sortOrder: 900,
    verificationStatus: 'passed'
  });
  const taskA = taskFixture({
    taskId: 'tsk_a',
    title: '任务 A',
    dependsOnTaskIds: ['tsk_b'],
    dependencyState: { total: 1, completed: 1, ready: true, blockingTitles: [] }
  });
  const taskC = taskFixture({
    taskId: 'tsk_c',
    title: '待我决定的任务',
    status: 'needs_me',
    effectiveStatus: 'needs_me',
    needsMeReason: 'manual',
    effectiveNeedsMeReason: 'manual',
    goalSummary: '需要人工决定',
    sortOrder: 800
  });
  const board = {
    space: {
      projectKey: '/repo/proj',
      displayName: '项目甲',
      managerRoleId: 'role-mgr',
      managerChatId: 'chat-mgr',
      blackboardMarkdown: '',
      conventions: {
        branchPolicy: 'verify_then_merge',
        baseBranch: 'main',
        branchPrefix: 'feat/',
        docPaths: [],
        protectedPaths: [],
        verificationCommands: [],
        reviewPolicy: 'code_review',
        autonomyMode: 'plan_then_merge_gate'
      },
      roster: { executorRoleId: 'role-dev', designerRoleId: null, reviewerRoleId: null, verifierRoleId: null },
      projectOverview: overview,
      revision: 1,
      createdAt: '2026-12-20T09:00:00.000Z',
      updatedAt: '2026-12-20T10:00:00.000Z'
    },
    projectOverview: overview,
    currentBranch: 'main',
    isWorktree: false,
    stats: { total: 3, backlog: 0, inProgress: 1, needsMe: 1, done: 1 },
    tasks: [taskA, taskB, taskC],
    demands: [
      {
        demandId: 'dmd_1',
        projectKey: '/repo/proj',
        title: '需求 D',
        status: 'active',
        effectiveStatus: 'active',
        nextStepText: '推进任务 A',
        nextStepOwner: 'agent',
        briefMarkdown: '## 需求说明\n完成 A/B',
        planSummary: '',
        mergeSummary: '',
        leadRoleId: 'role-dev',
        leadRoleName: '全栈开发',
        branches: ['feat/d'],
        worktreePaths: [],
        allowPaths: [],
        isolatedExperiment: false,
        autonomyModeOverride: null,
        proposedRoles: [],
        ephemeralRoleIds: [],
        mergeCommitSha: null,
        latestCommitSha: null,
        participants: [],
        taskStats: { total: 2, completed: 1, inProgress: 1, needsMe: 0, verified: 1 },
        taskIds: ['tsk_a', 'tsk_b'],
        revision: 2,
        archivedAt: null,
        createdAt: '2026-12-20T09:00:00.000Z',
        updatedAt: '2026-12-20T10:00:00.000Z'
      }
    ],
    agentPool: {
      config: {
        mode: 'all_active',
        allowedRoleIds: [],
        recruitingPolicy: 'confirm_permanent_allow_ephemeral',
        defaultReviewerRoleId: null,
        defaultVerifierRoleId: null
      },
      members: roles.map((r) => ({
        roleId: r.roleId,
        name: r.name,
        avatar: r.avatar,
        permissionMode: r.permissionMode,
        studioAuthority: r.studioAuthority,
        archived: false,
        isEphemeral: false,
        ephemeralDemandId: null,
        activeDemandCount: 0
      })),
      ephemeralRoles: []
    },
    demandCounts: { active: 1, inbox: 0, archived: 0, needsHuman: 0 },
    blackboardShares: [],
    detectedDocPaths: [],
    managerChatPulse: { chatId: 'chat-mgr', exists: true, archived: false, title: 'Manager', runState: 'idle', sessionDetached: false }
  };
  const chat = {
    chatId: 'chat-c1',
    title: '入口对话',
    status: 'active',
    roleId: 'role-mgr',
    directory: '/repo/proj',
    revision: 1,
    createdAt: '2026-12-20T09:00:00.000Z',
    updatedAt: '2026-12-20T10:00:00.000Z',
    topic: null,
    subtopic: null,
    pinnedAt: null,
    unbound: false,
    settings: {}
  };
  return { roles, board, tasks: [taskA, taskB, taskC], chat };
}

function installTaskSpaceFetch(fixture: ReturnType<typeof makeTaskSpaceFixture>) {
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url}`);
      const u = new URL(url, 'http://localhost');
      const path = u.pathname.replace(/^\/api/, '') || '/';
      if (path === '/remote/status') {
        return jsonResponse({
          ok: true,
          data: { authenticated: true, authMode: 'local_loopback', remoteEnabled: false, machineId: 'mch_self', machineLabel: '本机' }
        });
      }
      if (path === '/federation/status') {
        return jsonResponse({
          ok: true,
          data: {
            self: { machineId: 'mch_self', label: '本机', hostname: 'local', platform: 'darwin', isSelf: true, online: true, hasSnapshot: false, lastSeenAt: null, queuedOutboxCount: 0, endpoints: [] },
            uplink: { configured: false, enabled: false, connected: false, hubUrl: null, hubMachineId: null, hubMachineLabel: null, lastConnectedAt: null, lastError: null },
            machines: [{ machineId: 'mch_self', label: '本机', hostname: 'local', platform: 'darwin', isSelf: true, online: true, hasSnapshot: false, lastSeenAt: null, queuedOutboxCount: 0, endpoints: [] }],
            traffic: { monthKey: '2026-12', relayApiBytes: 0, relayTransferBytes: 0, relayTotalBytes: 0, p2pTransferBytes: 0, softSingleLimitBytes: 0, hardMonthlyLimitBytes: 0 }
          }
        });
      }
      if (path === '/federation/panorama') {
        return jsonResponse({ error: 'not_found', message: 'no panorama' }, 404);
      }
      if (path === '/chats' && method === 'GET') {
        return jsonResponse({ ok: true, data: [fixture.chat] });
      }
      if (path === '/roles' && method === 'GET') return jsonResponse({ ok: true, data: fixture.roles });
      if (path === '/runtimes' && method === 'GET') {
        return jsonResponse({
          ok: true,
          data: [
            {
              runtimeId: 'rt-codex',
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
      if (path === '/skills' || path === '/connections/mcps' || path === '/credentials' || path === '/memory-connections') {
        return jsonResponse({ ok: true, data: [] });
      }
      if (path === '/local-apps') return jsonResponse({ ok: true, data: { apps: [] } });
      if (path === '/task-space/summaries') {
        return jsonResponse({
          ok: true,
          data: [{ projectKey: '/repo/proj', displayName: '项目甲', needsMe: 1, inProgress: 1, activeDemandCount: 1, total: 3, updatedAt: '2026-12-20T10:00:00.000Z' }]
        });
      }
      if (path === '/cli/worktrees/peer-bindings') return jsonResponse({ ok: true, data: { bindings: {} } });
      if (path === '/task-space/ephemeral-roles') return jsonResponse({ ok: true, data: { items: [] } });
      if (path === '/task-space/board') return jsonResponse({ ok: true, data: fixture.board });
      if (path.startsWith('/task-space/demands/')) {
        return jsonResponse({ error: 'not_found', message: 'not found' }, 404);
      }
      if (path.startsWith('/task-space/tasks/')) {
        const taskId = path.slice('/task-space/tasks/'.length);
        const task = fixture.tasks.find((t) => t.taskId === taskId);
        if (!task) return jsonResponse({ error: 'not_found', message: 'task not found' }, 404);
        return jsonResponse({
          ok: true,
          data: { task, handoffs: [], shares: [], space: fixture.board.space }
        });
      }
      if (path === '/chats/chat-c1/workspace') return jsonResponse({ ok: true, data: {} });
      if (path === '/chats/chat-c1/records') {
        return jsonResponse({ ok: true, data: { records: [], nextSequence: 0, hasMore: false } });
      }
      if (path === '/chats/chat-c1/inputs') return jsonResponse({ ok: true, data: [] });
      if (path.endsWith('/terminals') || path === '/workspace-terminals') {
        return jsonResponse({ ok: true, data: { items: [] } });
      }
      return jsonResponse({ ok: true, data: [] });
    })
  );
  return calls;
}

describe('Step 3 R2 style isolation and LevelTrail layout invariants', () => {
  it('scopes all legacy nav selectors to nav.workbenchRail and sizes LevelTrail full-width flex', () => {
    const style = readFileSync(join(process.cwd(), 'apps/web/src/shared/style.css'), 'utf8');
    const styleAst = parse(style);
    styleAst.walkRules((rule) => {
      for (const selector of rule.selectors) {
        expect(selector, 'bare nav selector').not.toMatch(/(^|[\s,>+~])nav(?![\w.-])/);
      }
    });
    expect(style).toContain('nav.workbenchRail');
    expect(style).toContain('.mobile nav.workbenchRail');

    const studio = readFileSync(join(process.cwd(), 'apps/web/src/shared/studio.css'), 'utf8');
    const studioAst = parse(studio);
    const declarationsOf = (selector: string) => {
      let found: Record<string, string> | null = null;
      studioAst.walkRules((rule) => {
        if (rule.parent?.type !== 'root' || rule.selector.trim() !== selector) return;
        const map: Record<string, string> = {};
        rule.walkDecls((decl) => {
          map[decl.prop] = decl.value.replace(/\s+/g, ' ').trim();
        });
        found = map;
      });
      return found as Record<string, string> | null;
    };
    const trail = declarationsOf('.levelTrail');
    expect(trail).toMatchObject({
      display: 'flex',
      'flex-direction': 'row',
      width: '100%',
      'min-width': '0',
      'max-width': '100%',
      'box-sizing': 'border-box'
    });
    const ol = declarationsOf('.levelTrail>ol');
    expect(ol).toMatchObject({
      display: 'flex',
      'flex-direction': 'row',
      width: '100%',
      'min-width': '0',
      'flex-wrap': 'nowrap'
    });
    const more = declarationsOf('.levelTrail .levelMoreItem');
    expect(more?.display).toBe('flex');
    const mid = declarationsOf('.levelTrail .levelMid');
    expect(mid?.display).toBe('none');
    const button = declarationsOf('.levelTrail button');
    expect(button).toMatchObject({ width: 'auto', height: 'auto', 'min-width': '34px' });

    // 800px shell breakpoint unifies detail return anchors and removes legacy 820px gaps there.
    expect(studio).not.toMatch(/@media\s*\(max-width:\s*820px\)/);
    expect(studio).toMatch(/@media\s*\(max-width:\s*800px\)\{[\s\S]*\.levelTrail \.fedMobileBackBtn\{[^}]*display:inline-flex/);
    expect(studio).toMatch(/@media\s*\(max-width:\s*800px\)\{[\s\S]*\.connTrail\{[^}]*display:flex/);
    expect(studio).toMatch(/@media\s*\(max-width:\s*800px\)\{[\s\S]*\.crumb button\.chatBack\{[^}]*width:44px/);
    expect(studio).toMatch(/\.crumb button\.chatNav\{[^}]*width:44px/);
    expect(studio).toMatch(
      /\.app\.workspace:not\(\.management\)\.frame-object:not\(:has\(\.space\)\) > \.hamb\{display:none\}/
    );
    expect(studio).toMatch(
      /\.app\.workspace:not\(\.management\)\.frame-object:not\(:has\(\.space\)\) \.crumb\{[^}]*padding-inline:12px/
    );
  });
});

describe('Step 3 hierarchical navigation integration', () => {
  it('drives C -> P -> D -> A -> B on the same URL, restores tabs, and dismisses once', async () => {
    const fixture = makeTaskSpaceFixture();
    installTaskSpaceFetch(fixture);
    history.replaceState(null, '', '/chats');
    act(() => {
      flushSync(() => root.render(<App />));
    });
    await waitFor(() => Boolean(container.querySelector('.projectNav')));
    const projectNav = container.querySelector<HTMLButtonElement>('.projectNav')!;
    click(projectNav);
    await waitFor(() => history.state?.sideraNav?.layer === 'project');
    let state = history.state.sideraNav;
    const projectIndex = state.index;
    const pEntry = state.entryId;
    expect(state.path).toBe('chats');
    expect(state.projectRef).toMatch(/^proj_/);
    expect(String(state.projectRef)).not.toContain('/repo/proj');
    expect(JSON.stringify(history.state)).not.toContain('/repo/proj');
    expect(location.pathname).toBe('/chats');
    await waitFor(() => Boolean(container.querySelector('.demandRow')));
    const demandRow = [...container.querySelectorAll<HTMLElement>('.demandRow')].find((row) =>
      row.textContent?.includes('需求 D')
    )!;
    const demandOpenBtn = demandRow.querySelector<HTMLButtonElement>('.demandOpenBtn')!;
    demandOpenBtn.focus();
    click(demandOpenBtn);
    await waitFor(() => history.state?.sideraNav?.layer === 'demand');
    state = history.state.sideraNav;
    const dEntry = state.entryId;
    expect(state.demandId).toBe('dmd_1');
    expect(state.index).toBe(projectIndex + 1);
    expect(location.pathname).toBe('/chats');
    expect(container.querySelectorAll('.crumbBack')).toHaveLength(1);
    expect(container.querySelector('nav.dwCrumb')).toBeNull();
    expect(container.querySelector('[role="navigation"].dwCrumb')).not.toBeNull();
    expect(container.querySelector('.dwTitle')?.textContent).toBe('需求 D');
    expect(container.querySelector('.spaceHead .dwCrumb')?.textContent).toContain('全部需求');

    await waitFor(() => Boolean(container.querySelector('.taskRow')));
    const taskARow = [...container.querySelectorAll<HTMLElement>('.taskRow')].find((row) =>
      row.textContent?.includes('任务 A')
    )!;
    click(taskARow.querySelector<HTMLButtonElement>('.taskBody'));
    await waitFor(() => history.state?.sideraNav?.taskId === 'tsk_a');
    state = history.state.sideraNav;
    const aEntry = state.entryId;
    expect(state).toMatchObject({ layer: 'task', demandId: 'dmd_1', pane: 'demand' });
    expect(state.index).toBe(projectIndex + 2);
    expect(state.parentEntryId).toBe(dEntry);
    expect(location.pathname).toBe('/chats');
    await waitFor(() => Boolean(document.body.querySelector('.detailTitle')));
    await waitFor(() => Boolean(document.body.querySelector('.depPill')));
    expect(document.body.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(document.body.querySelector('.detailTrail')?.textContent).toContain('返回需求「需求 D」');
    expect(document.body.querySelector('.detailTitle')?.textContent).toBe('任务 A');

    const depPill = document.body.querySelector<HTMLButtonElement>('.depPill');
    expect(depPill?.textContent).toContain('任务 B');
    click(depPill);
    await waitFor(() => history.state?.sideraNav?.taskId === 'tsk_b');
    state = history.state.sideraNav;
    expect(state.index).toBe(projectIndex + 3);
    expect(state.parentEntryId).toBe(aEntry);
    expect(location.pathname).toBe('/chats');
    expect(document.body.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    await waitFor(() => Boolean(document.body.querySelector('.detailTitle')?.textContent === '任务 B'));
    await waitFor(() => Boolean(document.body.querySelector('.detailTrail')?.textContent?.includes('返回「任务 A」')));

    // Trail back B -> A restores A in the same single drawer.
    click(document.body.querySelector('.detailTrail .levelBack'));
    await waitFor(() => history.state?.sideraNav?.taskId === 'tsk_a');
    expect(document.body.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(document.body.querySelector('.detailTitle')?.textContent).toBe('任务 A');

    // Esc steps A -> D (modal closes, demand workspace remains).
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    act(() => {
      flushSync(() => {
        dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
    });
    await waitFor(() => history.state?.sideraNav?.layer === 'demand');
    expect(document.body.querySelector('.modal.sheet[aria-label="任务详情"]')).toBeNull();
    expect(container.querySelector('.dwTitle')?.textContent).toBe('需求 D');

    // Forward re-opens A from history; back returns to D again.
    await act(async () => {
      history.forward();
      await new Promise((r) => setTimeout(r, 25));
    });
    await waitFor(() => history.state?.sideraNav?.taskId === 'tsk_a');
    await waitFor(() => Boolean(document.body.querySelector('.detailTitle')?.textContent === '任务 A'));
    await act(async () => {
      history.back();
      await new Promise((r) => setTimeout(r, 25));
    });
    await waitFor(() => history.state?.sideraNav?.layer === 'demand');

    // Re-open A -> B, then × dismisses the whole task chain straight back to D.
    const taskARow2 = [...container.querySelectorAll<HTMLElement>('.taskRow')].find((row) =>
      row.textContent?.includes('任务 A')
    )!;
    click(taskARow2.querySelector<HTMLButtonElement>('.taskBody'));
    await waitFor(() => history.state?.sideraNav?.taskId === 'tsk_a');
    await waitFor(() => Boolean(document.body.querySelector('.depPill')));
    click(document.body.querySelector('.depPill'));
    await waitFor(() => history.state?.sideraNav?.taskId === 'tsk_b');
    await waitFor(() => Boolean(document.body.querySelector('button[aria-label="关闭弹窗"]')));
    click(document.body.querySelector('button[aria-label="关闭弹窗"]'));
    await waitFor(() => history.state?.sideraNav?.layer === 'demand');
    expect(document.body.querySelector('.modal.sheet[aria-label="任务详情"]')).toBeNull();

    // Back from D to P via the single .crumbBack restores the source trigger focus.
    click(container.querySelector('.crumbBack'));
    await waitFor(() => history.state?.sideraNav?.layer === 'project');
    await waitFor(() => Boolean(container.querySelector('.focusTitleBtn')));
    await waitFor(() => document.activeElement?.getAttribute('data-nav-key') === 'demand:dmd_1');
    const focusBtn = [...container.querySelectorAll<HTMLButtonElement>('.focusTitleBtn')].find((b) =>
      b.textContent?.includes('待我决定的任务')
    )!;
    click(focusBtn);
    await waitFor(() => history.state?.sideraNav?.taskId === 'tsk_c');
    state = history.state.sideraNav;
    expect(state.pane).toBe('project');
    await waitFor(() => Boolean(document.body.querySelector('.modal.sheet[aria-label="任务详情"]')));
    click(document.body.querySelector('button[aria-label="关闭弹窗"]'));
    await waitFor(() => history.state?.sideraNav?.layer === 'project');
    expect(history.state.sideraNav.entryId === pEntry || history.state.sideraNav.layer === 'project').toBe(true);
  });
});

describe('Step 3 R2 task detail focus, cycle jump, missing dependency and dirty tab guard', () => {
  it('restores modal focus across A<->B, handles Escape from body, jumps cycles, labels missing deps and confirms tab switch', async () => {
    const fixture = makeTaskSpaceFixture();
    const taskB: any = fixture.tasks.find((t) => t.taskId === 'tsk_b')!;
    taskB.dependsOnTaskIds = ['tsk_a'];
    const lost = taskFixture({
      taskId: 'tsk_lost',
      title: '失联前置任务',
      dependsOnTaskIds: ['tsk_gone'],
      sortOrder: 700
    });
    fixture.tasks.push(lost);
    fixture.board.tasks.push(lost);
    fixture.board.demands[0].taskIds.push('tsk_lost');
    installTaskSpaceFetch(fixture);
    history.replaceState(null, '', '/chats');
    act(() => {
      flushSync(() => root.render(<App />));
    });
    await waitFor(() => Boolean(container.querySelector('.projectNav')));
    click(container.querySelector('.projectNav'));
    await waitFor(() => Boolean(container.querySelector('.demandRow')));
    const demandRow = [...container.querySelectorAll<HTMLElement>('.demandRow')].find((row) =>
      row.textContent?.includes('需求 D')
    )!;
    click(demandRow.querySelector('.demandOpenBtn'));
    await waitFor(() => Boolean(container.querySelector('.taskRow')));
    const openTask = (title: string) => {
      const row = [...container.querySelectorAll<HTMLElement>('.taskRow')].find((r) =>
        r.textContent?.includes(title)
      )!;
      click(row.querySelector('.taskBody'));
    };
    openTask('任务 A');
    await waitFor(() => history.state?.sideraNav?.taskId === 'tsk_a');
    await waitFor(() => Boolean(document.body.querySelector('.detailTitle')?.textContent === '任务 A'));
    const aIndex = history.state.sideraNav.index;
    await waitFor(() => Boolean(document.body.querySelector('.depPill')));

    // A -> B keeps one drawer and moves focus inside it after the dep trigger unmounts (focus falls to body).
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    click(document.body.querySelector('.depPill'));
    await waitFor(() => history.state?.sideraNav?.taskId === 'tsk_b');
    await waitFor(() => Boolean(document.body.querySelector('.detailTitle')?.textContent === '任务 B'));
    expect(history.state.sideraNav.index).toBe(aIndex + 1);
    expect(document.body.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    const modal = document.body.querySelector<HTMLElement>('.modal.sheet[aria-label="任务详情"]')!;
    await waitFor(() => Boolean(document.activeElement && modal.contains(document.activeElement)));
    expect(document.activeElement?.classList.contains('levelBack')).toBe(true);

    // B's dependency A is already an ancestor: jump back instead of pushing a duplicate frame.
    click(document.body.querySelector('.depPill'));
    await waitFor(() => history.state?.sideraNav?.taskId === 'tsk_a');
    await waitFor(() => Boolean(document.body.querySelector('.detailTitle')?.textContent === '任务 A'));
    expect(history.state.sideraNav.index).toBe(aIndex);
    expect(document.body.querySelectorAll('[role="dialog"]')).toHaveLength(1);

    // Re-open B, drop focus to body, and Escape must still step B -> A through the modal shell.
    await waitFor(() => Boolean(document.body.querySelector('.depPill')));
    (document.activeElement as HTMLElement | null)?.blur();
    click(document.body.querySelector('.depPill'));
    await waitFor(() => history.state?.sideraNav?.taskId === 'tsk_b');
    await waitFor(() => Boolean(document.body.querySelector('.detailTitle')?.textContent === '任务 B'));
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    act(() => {
      flushSync(() => {
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        );
      });
    });
    await waitFor(() => history.state?.sideraNav?.taskId === 'tsk_a');
    await waitFor(() => Boolean(document.body.querySelector('.detailTitle')?.textContent === '任务 A'));
    const modalAfterEsc = document.body.querySelector<HTMLElement>('.modal.sheet[aria-label="任务详情"]')!;
    await waitFor(() => Boolean(document.activeElement && modalAfterEsc.contains(document.activeElement)));

    // Close back to D and inspect a task whose dependency is absent from the board index.
    click(document.body.querySelector('button[aria-label="关闭弹窗"]'));
    await waitFor(() => history.state?.sideraNav?.layer === 'demand');
    await waitFor(() => Boolean(container.querySelector('.taskRow')));
    openTask('失联前置任务');
    await waitFor(() => history.state?.sideraNav?.taskId === 'tsk_lost');
    await waitFor(() => Boolean(document.body.querySelector('.depPill')));
    const missingPill = document.body.querySelector<HTMLButtonElement>('.depPill')!;
    expect(missingPill.disabled).toBe(true);
    expect(missingPill.textContent).toContain('前置任务不可用');
    expect(missingPill.textContent).not.toContain('tsk_gone');
    expect(missingPill.getAttribute('title')).toBe('tsk_gone');
    click(document.body.querySelector('button[aria-label="关闭弹窗"]'));
    await waitFor(() => history.state?.sideraNav?.layer === 'demand');
    await waitFor(() => Boolean(container.querySelector('.taskRow')));

    // Editing a task and switching tabs asks once; cancel keeps the editor, confirm switches cleanly.
    openTask('任务 A');
    await waitFor(() => history.state?.sideraNav?.taskId === 'tsk_a');
    await waitFor(() => Boolean(document.body.querySelector('.editToggleBtn')));
    click(document.body.querySelector('.editToggleBtn'));
    await waitFor(() => Boolean(document.body.querySelector('input[placeholder="要达成什么目标？"]')));
    setInputValue(
      document.body.querySelector<HTMLInputElement>('input[placeholder="要达成什么目标？"]')!,
      '未保存的任务目标改动'
    );
    await settle(2);
    const tabButton = (label: string) =>
      [...document.body.querySelectorAll<HTMLButtonElement>('.modal .tabs button')].find(
        (b) => b.textContent?.trim() === label
      )!;
    click(tabButton('角色交手'));
    await waitFor(() => Boolean(document.body.querySelector('.confirmLayer')));
    expect(document.body.querySelector('.confirmLayer')?.textContent).toContain('放弃未保存的修改？');
    expect(document.body.querySelector('.confirmLayer')?.textContent).toContain(
      '切换标签将丢弃当前任务编辑中尚未保存的改动。'
    );
    click(
      [...document.body.querySelectorAll<HTMLButtonElement>('.confirmLayer button')].find(
        (b) => b.textContent?.trim() === '取消'
      )!
    );
    await settle(2);
    expect(document.body.querySelector<HTMLInputElement>('input[placeholder="要达成什么目标？"]')?.value).toBe(
      '未保存的任务目标改动'
    );
    expect(tabButton('概览').getAttribute('aria-pressed')).toBe('true');
    click(tabButton('角色交手'));
    await waitFor(() => Boolean(document.body.querySelector('.confirmLayer')));
    click(
      [...document.body.querySelectorAll<HTMLButtonElement>('.confirmLayer button')].find(
        (b) => b.textContent?.trim() === '放弃修改'
      )!
    );
    await waitFor(() => !document.body.querySelector('input[placeholder="要达成什么目标？"]'));
    await waitFor(() => tabButton('角色交手').getAttribute('aria-pressed') === 'true');
    expect(document.body.querySelector('.modal.sheet[aria-label="任务详情"]')).toBeTruthy();
  });
});

describe('Step 3 hidden Conversation Escape ownership', () => {
  it('steps demand D -> project P -> chat list with Escape while the Conversation host is hidden', async () => {
    const fixture = makeTaskSpaceFixture();
    installTaskSpaceFetch(fixture);
    history.replaceState(null, '', '/chats');
    act(() => {
      flushSync(() => root.render(<App />));
    });
    await waitFor(() => Boolean(container.querySelector('.projectNav')));
    click(container.querySelector('.projectNav'));
    await waitFor(() => history.state?.sideraNav?.layer === 'project');
    expect(container.querySelector('.chatHost')?.hasAttribute('hidden')).toBe(true);
    await waitFor(() => Boolean(container.querySelector('.demandRow')));
    const demandRow = [...container.querySelectorAll<HTMLElement>('.demandRow')].find((row) =>
      row.textContent?.includes('需求 D')
    )!;
    click(demandRow.querySelector('.demandOpenBtn'));
    await waitFor(() => history.state?.sideraNav?.layer === 'demand');
    await waitFor(() => Boolean(container.querySelector('.dwTitle')));
    // No modal/popup is open: Escape must be consumed once by the shell hierarchy, never by hidden Conversation.
    act(() => {
      flushSync(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
    });
    await waitFor(() => history.state?.sideraNav?.layer === 'project');
    expect(history.state.sideraNav.demandId).toBeUndefined();
    act(() => {
      flushSync(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
    });
    await waitFor(() => history.state?.sideraNav?.layer === 'list' && history.state.sideraNav.path === 'chats');
    expect(location.pathname).toBe('/chats');
    expect(container.querySelector('.projectNav')).toBeTruthy();
  });
});

describe('Step 3 task edit dirty guard', () => {
  it('confirms before leaving edit mode via cancel or Escape, keeping the details drawer open', async () => {
    const fixture = makeTaskSpaceFixture();
    installTaskSpaceFetch(fixture);
    history.replaceState(null, '', '/chats');
    act(() => {
      flushSync(() => root.render(<App />));
    });
    await waitFor(() => Boolean(container.querySelector('.projectNav')));
    click(container.querySelector('.projectNav'));
    await waitFor(() => Boolean(container.querySelector('.demandRow')));
    const demandRow = [...container.querySelectorAll<HTMLElement>('.demandRow')].find((row) =>
      row.textContent?.includes('需求 D')
    )!;
    click(demandRow.querySelector('.demandOpenBtn'));
    await waitFor(() => Boolean(container.querySelector('.taskRow')));
    const taskARow = [...container.querySelectorAll<HTMLElement>('.taskRow')].find((row) =>
      row.textContent?.includes('任务 A')
    )!;
    click(taskARow.querySelector('.taskBody'));
    await waitFor(() => Boolean(document.body.querySelector('.detailTitle')));
    await waitFor(() => Boolean(document.body.querySelector('.editToggleBtn')));
    click(document.body.querySelector('.editToggleBtn'));
    await waitFor(() => Boolean(document.body.querySelector('input[placeholder="要达成什么目标？"]')));
    setInputValue(document.body.querySelector<HTMLInputElement>('input[placeholder="要达成什么目标？"]')!, '改过的目标');
    // Cancel edit button asks first; cancel keeps edit state and draft.
    click(document.body.querySelector('.editToggleBtn'));
    await waitFor(() => Boolean(document.body.querySelector('.confirmLayer')));
    expect(document.body.textContent).toContain('放弃未保存的修改？');
    click(
      [...document.querySelectorAll<HTMLButtonElement>('.confirmLayer button')].find(
        (b) => b.textContent?.trim() === '取消'
      )!
    );
    await settle(2);
    expect(document.body.querySelector('input[placeholder="要达成什么目标？"]')).toBeTruthy();
    expect((document.body.querySelector<HTMLInputElement>('input[placeholder="要达成什么目标？"]')!).value).toBe('改过的目标');
    // Escape inside the details dialog also asks before discarding the edit.
    const dialog = document.body.querySelector<HTMLElement>('.modal.sheet[aria-label="任务详情"]')!;
    act(() => {
      flushSync(() => {
        dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
    });
    await waitFor(() => Boolean(document.body.querySelector('.confirmLayer')));
    click(
      [...document.querySelectorAll<HTMLButtonElement>('.confirmLayer button')].find(
        (b) => b.textContent?.trim() === '放弃修改'
      )!
    );
    await waitFor(() => !document.body.querySelector('input[placeholder="要达成什么目标？"]'));
    expect(document.body.querySelector('.modal.sheet[aria-label="任务详情"]')).toBeTruthy();
    expect(document.body.querySelector('.detailTitle')?.textContent).toBe('任务 A');
    expect(document.body.querySelector('.inspectFoot')).toBeTruthy();
  });
});

describe('Step 3 runtimes trails, runtimeSwitch and invalid runtime ids', () => {
  function runtimeRow(runtimeId: string, kind: string, name: string, version = '1.0.0') {
    return {
      runtimeId,
      kind,
      brand: { name, icons: {} },
      version,
      executablePath: `/bin/${kind}`,
      capabilities: { permissionModes: { constraints: {} } }
    };
  }

  function installSingleMachineRuntimeFetch(withIssue = false) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        const path = url.split('?')[0] ?? url;
        if (path === '/api/remote/status') {
          return jsonResponse({
            ok: true,
            data: { authenticated: true, authMode: 'local_loopback', remoteEnabled: false, machineId: 'mch_self', machineLabel: '本机' }
          });
        }
        if (path === '/api/federation/status') {
          return jsonResponse({ error: 'not_found', message: 'federation unavailable' }, 404);
        }
        if (path === '/api/federation/panorama') {
          return jsonResponse({ error: 'not_found', message: 'panorama unavailable' }, 404);
        }
        if (path === '/api/chats') return jsonResponse({ ok: true, data: [] });
        if (path === '/api/roles') return jsonResponse({ ok: true, data: [] });
        if (path === '/api/runtimes') {
          return jsonResponse({
            ok: true,
            data: [
              { ...runtimeRow('rt_codex', 'codex', 'Codex'), ...(withIssue ? { installed: false, issueReason: '未检测到可用安装' } : {}) },
              runtimeRow('rt_claude', 'claude', 'Claude Code')
            ],
            preferences: {}
          });
        }
        if (path === '/api/local-apps') return jsonResponse({ ok: true, data: { apps: [] } });
        if (path === '/api/task-space/summaries') return jsonResponse({ ok: true, data: [] });
        if (path === '/api/cli/worktrees/peer-bindings') return jsonResponse({ ok: true, data: { bindings: {} } });
        if (path.endsWith('/terminals')) return jsonResponse({ ok: true, data: { items: [] } });
        if (path.includes('/usage') || path.includes('/updates') || path.includes('/auth-status')) {
          return jsonResponse({ ok: true, data: {} });
        }
        return jsonResponse({ ok: true, data: [] });
      })
    );
  }

  it('shows the single-machine trail, returns to the overview, and reports missing runtime ids safely', async () => {
    installSingleMachineRuntimeFetch();
    history.replaceState(null, '', '/runtimes');
    act(() => {
      flushSync(() => root.render(<App />));
    });
    await waitFor(() => Boolean(container.querySelector('.runtimePage')));
    await waitFor(() => Boolean(container.querySelector('.runtimeItem button')));
    expect(container.querySelector('.runtimePage .runtimeTrail')).toBeNull();
    const codexItem = [...container.querySelectorAll<HTMLButtonElement>('.runtimeItem button')].find((b) =>
      b.textContent?.includes('Codex')
    )!;
    click(codexItem);
    await waitFor(() => location.pathname === '/runtimes/rt_codex');
    await waitFor(() => Boolean(container.querySelector('.runtimePage .runtimeTrail')));
    expect(history.state.sideraNav).toMatchObject({ path: 'runtimes/rt_codex', layer: 'object', section: 'runtimes' });
    const trail = container.querySelector('.runtimePage .runtimeTrail')!;
    expect(trail.getAttribute('aria-label')).toBe('运行时路径');
    expect(trail.querySelector('.levelBack')?.textContent).toContain('全部运行时');
    expect(trail.querySelector('.levelCurrent')?.textContent).toContain('Codex');
    click(trail.querySelector('.levelBack'));
    await waitFor(() => location.pathname === '/runtimes');
    await waitFor(() => Boolean(container.querySelector('.runtimePage')));
    expect(container.querySelector('.runtimePage .runtimeTrail')).toBeNull();
    expect(history.state.sideraNav).toMatchObject({ path: 'runtimes', layer: 'overview' });

    // Direct deep link with an unknown runtime id keeps the same way back and never falls through to overview.
    act(() => {
      flushSync(() => root.render(null));
    });
    history.replaceState(null, '', '/runtimes/missing_id');
    act(() => {
      flushSync(() => root.render(<App />));
    });
    await waitFor(() => Boolean(container.querySelector('.runtimePage')));
    expect(container.querySelector('.runtimePage')?.textContent).toContain('此机器未找到该运行时');
    expect(container.querySelector('.runtimePage .runtimeTrail')?.textContent).toContain('全部运行时');
    click(container.querySelector('.runtimePage .runtimeTrail .levelBack'));
    await waitFor(() => location.pathname === '/runtimes');
    expect(history.state.sideraNav).toMatchObject({ path: 'runtimes', layer: 'overview' });
  });

  function installFederatedRuntimeFetch() {
    const selfMachine: any = {
      machineId: 'mch_self',
      label: '主机甲',
      hostname: 'host-a.local',
      platform: 'darwin',
      isSelf: true,
      online: true,
      hasSnapshot: false,
      lastSeenAt: '2026-12-22T00:00:00.000Z',
      queuedOutboxCount: 0,
      endpoints: []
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
      endpoints: [{ kind: 'overlay_ip', url: 'http://100.64.0.2:4519' }]
    };
    const fedStatus = {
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
        softSingleLimitBytes: 0,
        hardMonthlyLimitBytes: 0
      }
    };
    const panoMachine = (m: typeof selfMachine) => ({
      ...m,
      alias: null,
      reachability: m.isSelf ? 'local' : 'online',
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
      connectionsSummary: { mcpCount: 0, mcpIssueCount: 0, credentialCount: null, memoryCount: null, hasFullVisibility: true }
    });
    const panorama = {
      generatedAt: '2026-12-22T00:00:00.000Z',
      selfMachineId: 'mch_self',
      isFederated: true,
      machines: [panoMachine(selfMachine), panoMachine(remoteMachine)],
      roleAssets: [],
      skillAssets: []
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const path = url.split('?')[0] ?? url;
        if (path === '/api/remote/status') {
          return jsonResponse({
            ok: true,
            data: { authenticated: true, authMode: 'local_loopback', remoteEnabled: false, machineId: 'mch_self', machineLabel: '主机甲' }
          });
        }
        if (path === '/api/federation/status') return jsonResponse({ ok: true, data: fedStatus });
        if (path === '/api/federation/panorama') return jsonResponse({ ok: true, data: panorama });
        if (path === '/api/chats') return jsonResponse({ ok: true, data: [] });
        if (path === '/api/roles') return jsonResponse({ ok: true, data: [] });
        if (path === '/api/runtimes') {
          return jsonResponse({
            ok: true,
            data: [runtimeRow('rt_codex', 'codex', 'Codex'), runtimeRow('rt_claude', 'claude', 'Claude Code')],
            preferences: {}
          });
        }
        if (path === '/api/local-apps') return jsonResponse({ ok: true, data: { apps: [] } });
        if (path === '/api/task-space/summaries') return jsonResponse({ ok: true, data: [] });
        if (path === '/api/cli/worktrees/peer-bindings') return jsonResponse({ ok: true, data: { bindings: {} } });
        if (path.endsWith('/terminals')) return jsonResponse({ ok: true, data: { items: [] } });
        return jsonResponse({ ok: true, data: {} });
      })
    );
  }

  it('shows federated machine overview trail + runtimeSwitch and replaces brands on the same slot', async () => {
    installFederatedRuntimeFetch();
    history.replaceState(null, '', '/runtimes');
    act(() => {
      flushSync(() => root.render(<App />));
    });
    await waitFor(() => Boolean(container.querySelector('.runtimePage')));
    await waitFor(() => Boolean(container.querySelector('.fedRuntimeBrandRow')));
    const overviewTrail = container.querySelector('.runtimePage .runtimeTrail')!;
    expect(overviewTrail.classList.contains('fedSystemsDetailHead')).toBe(true);
    expect(overviewTrail.textContent).toContain('主机甲');
    expect(overviewTrail.textContent).toContain('运行时总览');
    expect(overviewTrail.querySelector('.fedMobileBackBtn')?.textContent).toContain('返回机器列表');
    const codexBrand = [...container.querySelectorAll<HTMLButtonElement>('.fedRuntimeBrandRow')].find((b) =>
      b.textContent?.includes('Codex')
    )!;
    click(codexBrand);
    await waitFor(() => location.pathname === '/runtimes/rt_codex');
    await waitFor(() => Boolean(container.querySelector('.runtimeSwitch')));
    let state = history.state.sideraNav;
    const entryId = state.entryId;
    const index = state.index;
    expect(state).toMatchObject({ path: 'runtimes/rt_codex', layer: 'object' });
    const detailTrail = container.querySelector('.runtimePage .runtimeTrail')!;
    expect(detailTrail.querySelector('.levelBack')?.getAttribute('aria-label')).toContain('主机甲');
    expect(detailTrail.querySelector('.levelCurrent')?.textContent).toContain('Codex');
    expect(detailTrail.querySelector('.runtimeSwitch')).toBeTruthy();
    click(container.querySelector('.runtimeSwitch'));
    await waitFor(() => Boolean(document.querySelector('.runtimeSwitchBox')));
    const popup = document.querySelector('.runtimeSwitchBox')!;
    expect(popup.textContent).toContain('此机运行时总览');
    const rows = [...popup.querySelectorAll<HTMLButtonElement>('.runtimeSwitchRow')];
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining('Codex'), expect.stringContaining('Claude Code')]);
    click(rows[1]);
    await waitFor(() => location.pathname === '/runtimes/rt_claude');
    await waitFor(() => Boolean(container.querySelector('.runtimeSwitch')));
    state = history.state.sideraNav;
    expect(state.path).toBe('runtimes/rt_claude');
    expect(state.entryId).toBe(entryId);
    expect(state.index).toBe(index);
    // Back returns to the machine runtime overview on the same slot history.
    click(container.querySelector('.runtimePage .runtimeTrail .levelBack'));
    await waitFor(() => location.pathname === '/runtimes');
    await waitFor(() => Boolean(container.querySelector('.runtimePage .runtimeTrail')));
    expect(history.state.sideraNav).toMatchObject({ path: 'runtimes', layer: 'overview' });
    // Re-clicking the already selected machine row also returns to that machine's overview from detail.
    const claudeBrand = [...container.querySelectorAll<HTMLButtonElement>('.fedRuntimeBrandRow')].find((b) =>
      b.textContent?.includes('Claude Code')
    )!;
    click(claudeBrand);
    await waitFor(() => location.pathname === '/runtimes/rt_claude');
    expect(history.state.sideraNav).toMatchObject({ path: 'runtimes/rt_claude', layer: 'object' });
    click(container.querySelector('.fedSysMachineRow[data-machine-id="mch_self"]'));
    await waitFor(() => location.pathname === '/runtimes');
    await waitFor(() => Boolean(container.querySelector('.runtimePage .runtimeTrail')));
    expect(history.state.sideraNav).toMatchObject({ path: 'runtimes', layer: 'overview' });
  });

  describe('Step 3 R3 runtime overview Shelf restoration', () => {
    const codexShelfButton = '.side.shelf .runtimeItem button[data-nav-key="runtime:rt_codex"]';
    const shelfOverviewButton = '.side.shelf .runtimeAll button';
    const trailBack = '.runtimePage .runtimeTrail .levelBack';

    function mountAt(path: string, width = 390) {
      Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: width });
      history.replaceState(null, '', path);
      act(() => {
        flushSync(() => root.render(<App />));
      });
    }

    function expectMobileShelf(open: boolean) {
      const workspace = container.querySelector('.app.workspace')!;
      expect(workspace.classList.contains('mobile')).toBe(open);
      expect(Boolean(container.querySelector('.scrim'))).toBe(open);
      if (open) {
        expect(localStorage.getItem('astra:side')).toBe('true');
        expect(container.querySelector(codexShelfButton)?.textContent).toContain('Codex');
      }
    }

    async function waitForOverview() {
      await waitFor(() => location.pathname === '/runtimes' && Boolean(container.querySelector('.workspace.frame-overview .runtimePage')));
      expect(history.state.sideraNav).toMatchObject({ path: 'runtimes', layer: 'overview' });
    }

    async function enterCodex(selector = codexShelfButton) {
      click(container.querySelector(selector));
      await waitFor(() => location.pathname === '/runtimes/rt_codex' && Boolean(container.querySelector('.workspace.frame-object .runtimeTrail .levelCurrent')));
      expect(container.querySelector('.runtimeTrail .levelCurrent')?.textContent).toContain('Codex');
      expectMobileShelf(false);
    }

    it('restores the narrow single-machine Shelf after trail back, Escape and native history back, and allows explicit overview selection', async () => {
      installSingleMachineRuntimeFetch();
      localStorage.setItem('astra:side', 'false');
      mountAt('/runtimes');
      await waitForOverview();
      await waitFor(() => Boolean(container.querySelector(codexShelfButton)));
      expectMobileShelf(false);

      click(container.querySelector('.hamb'));
      expectMobileShelf(true);
      await enterCodex();

      click(container.querySelector(trailBack));
      await waitForOverview();
      expectMobileShelf(true);
      await enterCodex();

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      await waitForOverview();
      expectMobileShelf(true);
      await enterCodex();

      await act(async () => {
        history.back();
      });
      await waitForOverview();
      expectMobileShelf(true);
      await enterCodex();

      // Explicit Shelf navigation clears the recorded parent's open state.
      click(container.querySelector('.hamb'));
      expectMobileShelf(true);
      click(container.querySelector(shelfOverviewButton));
      await waitForOverview();
      expectMobileShelf(false);
      expect(container.querySelector('.runtimePage h1')?.textContent).toBe('全部运行时汇总');

      // Selecting the active overview row also closes the Shelf without a navigation.
      click(container.querySelector('.hamb'));
      expectMobileShelf(true);
      const entryId = history.state.sideraNav.entryId;
      click(container.querySelector(shelfOverviewButton));
      expectMobileShelf(false);
      expect(history.state.sideraNav.entryId).toBe(entryId);
    });

    it('restores the narrow runtime Shelf after switching from roles and returning from a brand', async () => {
      installSingleMachineRuntimeFetch();
      mountAt('/roles');
      await waitFor(() => Boolean(container.querySelector('.workspace.frame-list .switcher button[title="运行时"]')));
      click(container.querySelector('.switcher button[title="运行时"]'));
      await waitForOverview();
      expectMobileShelf(false);
      click(container.querySelector('.hamb'));
      expectMobileShelf(true);
      await enterCodex();
      click(container.querySelector(trailBack));
      await waitForOverview();
      expectMobileShelf(true);
    });

    it('keeps the narrow Shelf closed when returning from single-machine diagnostics and federated overview brand rows', async () => {
      installSingleMachineRuntimeFetch(true);
      mountAt('/runtimes');
      await waitForOverview();
      await waitFor(() => Boolean(container.querySelector('.runtimeIssues .runtimeIssueRow button')));
      expectMobileShelf(false);
      await enterCodex('.runtimeIssues .runtimeIssueRow button');
      expect(container.querySelector('.runtimeIssueCurrent')?.textContent).toBe('当前诊断页');
      click(container.querySelector(trailBack));
      await waitForOverview();
      expectMobileShelf(false);
      expect(container.querySelector('.runtimePage h1')?.textContent).toBe('全部运行时汇总');

      act(() => {
        flushSync(() => root.render(null));
      });
      installFederatedRuntimeFetch();
      mountAt('/runtimes');
      await waitForOverview();
      await waitFor(() => Boolean(container.querySelector('.fedRuntimeBrandRow')));
      expectMobileShelf(false);
      await enterCodex('.fedRuntimeBrandRow[data-nav-key="runtime-brand:rt_codex"]');
      click(container.querySelector(trailBack));
      await waitForOverview();
      expectMobileShelf(false);
      expect(container.querySelector('.fedSystemsDetailHead')?.textContent).toContain('运行时总览');
      expect(container.querySelector('.fedRuntimeBrandRow[data-nav-key="runtime-brand:rt_codex"]')?.textContent).toContain('Codex');
    });

    it('keeps the desktop single-machine two-column overview free of a mobile overlay when returning from a Shelf brand', async () => {
      installSingleMachineRuntimeFetch();
      mountAt('/runtimes', 1440);
      await waitForOverview();
      expectMobileShelf(false);
      await enterCodex();
      click(container.querySelector(trailBack));
      await waitForOverview();
      expectMobileShelf(false);
      expect(localStorage.getItem('astra:side')).toBe('true');
      expect(container.querySelector(codexShelfButton)?.textContent).toContain('Codex');
    });
  });
});

describe('Step 3 workspace drawer hierarchical navigation', () => {
  it('pushes workspace root/preview/markdown-chain frames, keeps Git source on back and closes to chat once', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const path = url.split('?')[0] ?? url;
        if (path === '/api/remote/status') {
          return jsonResponse({
            ok: true,
            data: { authenticated: true, authMode: 'local_loopback', remoteEnabled: false, machineId: 'mch_self', machineLabel: '本机' }
          });
        }
        if (path === '/api/federation/status') return jsonResponse({ error: 'not_found', message: 'none' }, 404);
        if (path === '/api/federation/panorama') return jsonResponse({ error: 'not_found', message: 'none' }, 404);
        if (path === '/api/chats' && (init?.method ?? 'GET') === 'GET') {
          return jsonResponse({
            ok: true,
            data: [
              {
                chatId: 'chat-c1',
                title: '入口对话',
                status: 'active',
                roleId: 'role-mgr',
                directory: '/repo/proj',
                revision: 1,
                createdAt: '2026-12-20T09:00:00.000Z',
                updatedAt: '2026-12-20T10:00:00.000Z',
                topic: null,
                subtopic: null,
                pinnedAt: null,
                unbound: false,
                settings: {}
              }
            ]
          });
        }
        if (path === '/api/roles') {
          return jsonResponse({
            ok: true,
            data: [
              {
                roleId: 'role-mgr',
                name: '项目总管',
                avatar: 'pixel:manager',
                archived: false,
                permissionMode: 'full-access',
                studioAuthority: true,
                runtimeId: 'rt-codex',
                resources: [],
                runnable: true
              }
            ]
          });
        }
        if (path === '/api/runtimes') {
          return jsonResponse({
            ok: true,
            data: [
              {
                runtimeId: 'rt-codex',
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
        if (path === '/api/task-space/summaries') return jsonResponse({ ok: true, data: [] });
        if (path === '/api/cli/worktrees/peer-bindings') return jsonResponse({ ok: true, data: { bindings: {} } });
        if (path === '/api/chats/chat-c1/workspace') {
          return jsonResponse({
            ok: true,
            data: {
              git: {
                branch: 'main',
                headShortSha: 'abc12345',
                changedFiles: [
                  { path: 'src/a.ts', status: 'M', additions: 1, deletions: 0, patch: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new' }
                ],
                dirtySummary: { total: 1 },
                statusAvailable: true
              }
            }
          });
        }
        if (path === '/api/chats/chat-c1/workspace/tree') {
          return jsonResponse({
            ok: true,
            data: {
              entries: [
                { path: 'src', name: 'src', kind: 'directory', expandable: true, sizeBytes: null },
                { path: 'main.md', name: 'main.md', kind: 'file', sizeBytes: 20 }
              ]
            }
          });
        }
        if (path === '/api/chats/chat-c1/workspace/file-preview') {
          const file = new URL(url, 'http://localhost').searchParams.get('path');
          return jsonResponse({
            ok: true,
            data: { content: file === 'other.md' ? '# Other file' : '# Main file\n\n[open other](other.md)' }
          });
        }
        if (path === '/api/chats/chat-c1/records') {
          return jsonResponse({ ok: true, data: { records: [], nextSequence: 0, hasMore: false } });
        }
        if (path === '/api/chats/chat-c1/inputs') return jsonResponse({ ok: true, data: [] });
        if (path.endsWith('/terminals')) return jsonResponse({ ok: true, data: { items: [] } });
        if (path === '/api/skills' || path === '/api/connections/mcps' || path === '/api/credentials' || path === '/api/memory-connections') {
          return jsonResponse({ ok: true, data: [] });
        }
        if (path === '/api/local-apps') return jsonResponse({ ok: true, data: { apps: [] } });
        return jsonResponse({ ok: true, data: [] });
      })
    );
    history.replaceState(null, '', '/chats/chat-c1');
    act(() => {
      flushSync(() => root.render(<App />));
    });
    await waitFor(() => Boolean(container.querySelector('button[aria-label="文件与变更"]')));
    click(container.querySelector('button[aria-label="文件与变更"]'));
    await waitFor(() => history.state?.sideraNav?.layer === 'workspaceList');
    expect(location.pathname).toBe('/chats/chat-c1');
    expect(history.state.sideraNav).toMatchObject({ layer: 'workspaceList', pane: 'workspace' });
    await waitFor(() => Boolean(document.querySelector('.drawer .drawerTrail.levelTrail')));
    const rootTrail = document.querySelector('.drawer .drawerTrail')!;
    expect(rootTrail.querySelector('.levelBack')?.textContent).toContain('对话');
    expect(rootTrail.querySelector('.levelCurrent')?.textContent).toBe('文件树');

    await waitFor(() => Boolean([...document.querySelectorAll<HTMLButtonElement>('.drawer .tree button')].find((b) => b.textContent?.includes('main.md'))));
    const treeFile = [...document.querySelectorAll<HTMLButtonElement>('.drawer .tree button')].find((b) =>
      b.textContent?.includes('main.md')
    )!;
    click(treeFile);
    await waitFor(() => history.state?.sideraNav?.layer === 'preview');
    expect(location.pathname).toBe('/chats/chat-c1');
    await waitFor(() => Boolean(document.querySelector('.drawer .drawerTrail .levelCurrent')?.textContent === 'main.md'));
    let trail = document.querySelector('.drawer .drawerTrail')!;
    expect(trail.querySelector('.levelBack')?.textContent).toContain('文件树');
    expect(trail.querySelector('.levelBack')?.getAttribute('aria-label')).toBe('返回文件树');

    // Markdown inner link pushes another preview frame; back returns to the previous document.
    await waitFor(() => Boolean(document.querySelector('.drawer .document .inline')));
    click(document.querySelector('.drawer .document .inline'));
    await waitFor(() => history.state?.sideraNav?.pane === 'markdown');
    expect(history.state.sideraNav.layer).toBe('preview');
    await waitFor(() => Boolean(document.querySelector('.drawer .drawerTrail .levelCurrent')?.textContent === 'other.md'));
    trail = document.querySelector('.drawer .drawerTrail')!;
    expect(trail.querySelector('.levelBack')?.textContent).toContain('main.md');
    expect(trail.querySelector('.levelBack')?.getAttribute('aria-label')).toContain('返回「main.md」');
    click(trail.querySelector('.levelBack'));
    await waitFor(() => Boolean(document.querySelector('.drawer .drawerTrail .levelCurrent')?.textContent === 'main.md'));
    expect(history.state.sideraNav.pane).toBe('file');

    click(document.querySelector('.drawer .drawerTrail .levelBack'));
    await waitFor(() => history.state?.sideraNav?.layer === 'workspaceList');
    await waitFor(() => Boolean(document.querySelector('.drawer .drawerTrail .levelCurrent')?.textContent === '文件树'));

    // Git changed file opens diff preview with Git source; back restores the Git tab.
    const gitTab = [...document.querySelectorAll<HTMLButtonElement>('.drawer header .tabs button')].find((b) =>
      b.textContent?.includes('Git 变更')
    )!;
    click(gitTab);
    await waitFor(() => Boolean([...document.querySelectorAll<HTMLButtonElement>('.drawer .form button')].find((b) => b.textContent?.includes('src/a.ts'))));
    expect(document.querySelector('.drawer .drawerTrail .levelCurrent')?.textContent).toBe('Git 变更');
    const changedRow = [...document.querySelectorAll<HTMLButtonElement>('.drawer .form button')].find((b) =>
      b.textContent?.includes('src/a.ts')
    )!;
    click(changedRow);
    await waitFor(() => history.state?.sideraNav?.layer === 'preview' && history.state.sideraNav.pane === 'diff');
    await waitFor(() => Boolean(document.querySelector('.drawer .drawerTrail .levelCurrent')?.textContent?.includes('a.ts · Diff')));
    trail = document.querySelector('.drawer .drawerTrail')!;
    expect(trail.querySelector('.levelBack')?.textContent).toContain('Git 变更');
    expect(trail.querySelector('.levelBack')?.getAttribute('aria-label')).toBe('返回 Git 变更');
    click(trail.querySelector('.levelBack'));
    await waitFor(() => history.state?.sideraNav?.layer === 'workspaceList');
    await waitFor(() => Boolean(document.querySelector('.drawer header .tabs button[aria-pressed="true"]')?.textContent?.includes('Git 变更')));

    // × closes the whole workspace back to the chat once.
    click(document.querySelector('.drawer button[aria-label="收起工作区"]'));
    await waitFor(() => history.state?.sideraNav?.layer === 'object');
    expect(location.pathname).toBe('/chats/chat-c1');
    expect(document.querySelector('.drawer')).toBeNull();
  });

  it('atomically returns to clean list frames on top tabs and replaces diff file selection without pushing history', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const path = url.split('?')[0] ?? url;
        if (path === '/api/remote/status') {
          return jsonResponse({
            ok: true,
            data: { authenticated: true, authMode: 'local_loopback', remoteEnabled: false, machineId: 'mch_self', machineLabel: '本机' }
          });
        }
        if (path === '/api/federation/status' || path === '/api/federation/panorama') {
          return jsonResponse({ error: 'not_found', message: 'none' }, 404);
        }
        if (path === '/api/chats' && (init?.method ?? 'GET') === 'GET') {
          return jsonResponse({
            ok: true,
            data: [
              {
                chatId: 'chat-c1',
                title: '入口对话',
                status: 'active',
                roleId: 'role-mgr',
                directory: '/repo/proj',
                revision: 1,
                createdAt: '2026-12-20T09:00:00.000Z',
                updatedAt: '2026-12-20T10:00:00.000Z',
                topic: null,
                subtopic: null,
                pinnedAt: null,
                unbound: false,
                settings: {}
              }
            ]
          });
        }
        if (path === '/api/roles') {
          return jsonResponse({
            ok: true,
            data: [
              {
                roleId: 'role-mgr',
                name: '项目总管',
                avatar: 'pixel:manager',
                archived: false,
                permissionMode: 'full-access',
                studioAuthority: true,
                runtimeId: 'rt-codex',
                resources: [],
                runnable: true
              }
            ]
          });
        }
        if (path === '/api/runtimes') return jsonResponse({ ok: true, data: [], preferences: {} });
        if (path === '/api/task-space/summaries') return jsonResponse({ ok: true, data: [] });
        if (path === '/api/cli/worktrees/peer-bindings') return jsonResponse({ ok: true, data: { bindings: {} } });
        if (path === '/api/chats/chat-c1/workspace') {
          return jsonResponse({
            ok: true,
            data: {
              git: {
                branch: 'main',
                headShortSha: 'abc12345',
                changedFiles: [
                  { path: 'src/a.ts', status: 'M', additions: 1, deletions: 0, patch: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new' },
                  { path: 'src/b.ts', status: 'M', additions: 1, deletions: 0, patch: '--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1 +1 @@\n-old-b\n+new-b' }
                ],
                dirtySummary: { total: 2 },
                statusAvailable: true
              }
            }
          });
        }
        if (path === '/api/chats/chat-c1/workspace/tree') {
          return jsonResponse({
            ok: true,
            data: { entries: [{ path: 'main.md', name: 'main.md', kind: 'file', sizeBytes: 20 }] }
          });
        }
        if (path === '/api/chats/chat-c1/workspace/file-preview') {
          return jsonResponse({ ok: true, data: { content: '# Main file' } });
        }
        if (path === '/api/chats/chat-c1/records') {
          return jsonResponse({ ok: true, data: { records: [], nextSequence: 0, hasMore: false } });
        }
        if (path === '/api/chats/chat-c1/inputs') return jsonResponse({ ok: true, data: [] });
        if (path.endsWith('/terminals')) return jsonResponse({ ok: true, data: { items: [] } });
        if (path === '/api/skills' || path === '/api/connections/mcps' || path === '/api/credentials' || path === '/api/memory-connections') {
          return jsonResponse({ ok: true, data: [] });
        }
        if (path === '/api/local-apps') return jsonResponse({ ok: true, data: { apps: [] } });
        return jsonResponse({ ok: true, data: [] });
      })
    );
    history.replaceState(null, '', '/chats/chat-c1');
    act(() => {
      flushSync(() => root.render(<App />));
    });
    await waitFor(() => Boolean(container.querySelector('button[aria-label="文件与变更"]')));
    click(container.querySelector('button[aria-label="文件与变更"]'));
    await waitFor(() => history.state?.sideraNav?.layer === 'workspaceList');
    const rootState = { ...history.state.sideraNav };
    await waitFor(() => Boolean([...document.querySelectorAll<HTMLButtonElement>('.drawer .tree button')].find((b) => b.textContent?.includes('main.md'))));
    const openMain = () =>
      click([...document.querySelectorAll<HTMLButtonElement>('.drawer .tree button')].find((b) => b.textContent?.includes('main.md'))!);
    const topTab = (text: string) =>
      click([...document.querySelectorAll<HTMLButtonElement>('.drawer header .tabs button')].find((b) => b.textContent?.includes(text))!);

    // File preview -> top bar 文件树 returns atomically to the clean list frame.
    openMain();
    await waitFor(() => history.state?.sideraNav?.layer === 'preview');
    await waitFor(() => Boolean(document.querySelector('.drawer .drawerTrail .levelCurrent')?.textContent === 'main.md'));
    expect(history.state.sideraNav.index).toBe(rootState.index + 1);
    topTab('文件树');
    await waitFor(() => history.state?.sideraNav?.layer === 'workspaceList');
    expect(history.state.sideraNav.entryId).toBe(rootState.entryId);
    expect(history.state.sideraNav.index).toBe(rootState.index);
    await waitFor(() => Boolean(document.querySelector('.drawer .tree')));
    expect(document.querySelector('.drawer .document')).toBeNull();
    expect(document.querySelector('.drawer .drawerTrail .levelCurrent')?.textContent).toBe('文件树');
    expect(document.querySelector('.drawer .drawerTrail .levelBack')?.textContent).toContain('对话');

    // File preview -> top bar Git 变更 also returns cleanly, without carrying file/source.
    openMain();
    await waitFor(() => history.state?.sideraNav?.layer === 'preview');
    topTab('Git 变更');
    await waitFor(() => history.state?.sideraNav?.layer === 'workspaceList');
    expect(history.state.sideraNav.entryId).toBe(rootState.entryId);
    expect(history.state.sideraNav.index).toBe(rootState.index);
    await waitFor(() => Boolean(document.querySelector('.drawer .drawerTrail .levelCurrent')?.textContent === 'Git 变更'));
    expect(document.querySelector('.drawer .drawerTrail .levelBack')?.textContent).toContain('对话');
    expect(document.querySelector('.drawer .tabs button[aria-pressed="true"]')?.textContent).toContain('Git 变更');
    await waitFor(() => Boolean([...document.querySelectorAll<HTMLButtonElement>('.drawer .form button')].find((b) => b.textContent?.includes('src/a.ts'))));

    // Git list -> diff preview; switching the comparison file replaces in place.
    click([...document.querySelectorAll<HTMLButtonElement>('.drawer .form button')].find((b) => b.textContent?.includes('src/a.ts'))!);
    await waitFor(() => history.state?.sideraNav?.layer === 'preview' && history.state.sideraNav.pane === 'diff');
    await waitFor(() => Boolean(document.querySelector('.drawer .drawerTrail .levelCurrent')?.textContent?.includes('a.ts · Diff')));
    const diffState = { ...history.state.sideraNav };
    expect(diffState.index).toBe(rootState.index + 1);
    click(document.querySelector('.drawer button[aria-label="对比文件"]'));
    await waitFor(() => Boolean([...document.querySelectorAll<HTMLButtonElement>('.popup [role="option"]')].find((b) => b.textContent?.includes('src/b.ts'))));
    click([...document.querySelectorAll<HTMLButtonElement>('.popup [role="option"]')].find((b) => b.textContent?.includes('src/b.ts'))!);
    await waitFor(() => Boolean(document.querySelector('.drawer .drawerTrail .levelCurrent')?.textContent?.includes('b.ts · Diff')));
    expect(history.state.sideraNav.entryId).toBe(diffState.entryId);
    expect(history.state.sideraNav.index).toBe(diffState.index);
    expect(history.state.sideraNav.layer).toBe('preview');
    expect(document.querySelector('.drawer .drawerTrail .levelBack')?.textContent).toContain('Git 变更');
    // Back to clean Git list frame.
    click(document.querySelector('.drawer .drawerTrail .levelBack'));
    await waitFor(() => history.state?.sideraNav?.layer === 'workspaceList');
    expect(history.state.sideraNav.entryId).toBe(rootState.entryId);
    await waitFor(() => Boolean(document.querySelector('.drawer .drawerTrail .levelCurrent')?.textContent === 'Git 变更'));
  });
});

describe('Step 3 R2 cross-machine dirty scope guard', () => {
  it('asks once before switching machine from a dirty form; cancel keeps the draft and confirm switches without a second prompt', async () => {
    const selfMachine: any = {
      machineId: 'mch_self',
      label: '主机甲',
      hostname: 'host-a.local',
      platform: 'darwin',
      isSelf: true,
      online: true,
      hasSnapshot: false,
      lastSeenAt: null,
      queuedOutboxCount: 0,
      endpoints: []
    };
    const remoteMachine: any = {
      machineId: 'mch_remote',
      label: '远端乙',
      hostname: 'host-b.local',
      platform: 'darwin',
      isSelf: false,
      online: true,
      hasSnapshot: false,
      lastSeenAt: '2026-12-22T00:00:00.000Z',
      queuedOutboxCount: 0,
      endpoints: [{ kind: 'overlay_ip', address: '100.64.0.2', url: 'http://100.64.0.2:4519' }]
    };
    const fedStatus = {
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
        softSingleLimitBytes: 0,
        hardMonthlyLimitBytes: 0
      }
    };
    const panoMachine = (m: any) => ({
      ...m,
      alias: null,
      reachability: m.isSelf ? 'local' : 'online',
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
      connectionsSummary: { mcpCount: 0, mcpIssueCount: 0, credentialCount: null, memoryCount: null, hasFullVisibility: true }
    });
    const panorama = {
      generatedAt: '2026-12-22T00:00:00.000Z',
      selfMachineId: 'mch_self',
      isFederated: true,
      machines: [panoMachine(selfMachine), panoMachine(remoteMachine)],
      roleAssets: [],
      skillAssets: []
    };
    const role = {
      roleId: 'role-mgr',
      name: '项目总管',
      description: '统筹',
      instructions: '',
      avatar: 'pixel:manager',
      revision: 1,
      archived: false,
      runtimeId: 'rt-codex',
      authSource: 'native_current',
      credentialIds: [],
      model: { providerId: 'openai', modelId: 'gpt-6' },
      thinking: null,
      resources: [],
      permissionModes: [],
      permissionMode: 'full-access',
      studioAuthority: true,
      runnable: true
    };
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const raw = String(input);
        const method = init?.method ?? 'GET';
        calls.push(`${method} ${raw}`);
        const parsed = new URL(raw, 'http://localhost');
        const scoped = /^\/api\/m\/([^/]+)(\/.*)?$/.exec(parsed.pathname);
        const path = scoped ? scoped[2] || '/' : parsed.pathname.replace(/^\/api/, '') || '/';
        if (path === '/remote/status') {
          return jsonResponse({
            ok: true,
            data: { authenticated: true, authMode: 'local_loopback', remoteEnabled: false, machineId: 'mch_self', machineLabel: '主机甲' }
          });
        }
        if (path === '/federation/status') return jsonResponse({ ok: true, data: fedStatus });
        if (path === '/federation/panorama') return jsonResponse({ ok: true, data: panorama });
        if (path === '/roles' && method === 'GET') return jsonResponse({ ok: true, data: [role] });
        if (path === '/chats' && method === 'GET') return jsonResponse({ ok: true, data: [] });
        if (path === '/runtimes') return jsonResponse({ ok: true, data: [], preferences: {} });
        if (path === '/task-space/summaries') return jsonResponse({ ok: true, data: [] });
        if (path === '/cli/worktrees/peer-bindings') return jsonResponse({ ok: true, data: { bindings: {} } });
        if (path === '/local-apps') return jsonResponse({ ok: true, data: { apps: [] } });
        if (path.includes('auth-status')) return jsonResponse({ ok: true, data: { models: [] } });
        if (path.endsWith('/terminals')) return jsonResponse({ ok: true, data: { items: [] } });
        return jsonResponse({ ok: true, data: [] });
      })
    );
    history.replaceState(null, '', '/roles/role-mgr');
    act(() => {
      flushSync(() => root.render(<App />));
    });
    await waitFor(() => Boolean(container.querySelector('input[placeholder="智能体名称"]')));
    await waitFor(() => Boolean(container.querySelector('.fedRailBtn')));
    const input = container.querySelector<HTMLInputElement>('input[placeholder="智能体名称"]')!;
    setInputValue(input, '未保存的改名草稿');
    await settle(3);

    const openRemoteSwitch = async () => {
      if (document.body.querySelector('.popup')) {
        act(() => {
          flushSync(() => {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
          });
        });
        await settle(2);
      }
      click(container.querySelector('.fedRailBtn'));
      await waitFor(() => Boolean(document.body.querySelector('.peerMachineCard[data-machine-id="mch_remote"] .peerScopeSwitchBtn')));
      click(document.body.querySelector('.peerMachineCard[data-machine-id="mch_remote"] .peerScopeSwitchBtn'));
    };

    // Cancel keeps the scope, db, and draft intact with exactly one confirmation.
    await openRemoteSwitch();
    await waitFor(() => Boolean(document.body.querySelector('.confirmLayer')));
    expect(document.body.querySelectorAll('.confirmLayer')).toHaveLength(1);
    expect(document.body.querySelector('.confirmLayer')?.textContent).toContain('放弃未保存的修改？');
    expect(container.querySelector<HTMLInputElement>('input[placeholder="智能体名称"]')?.value).toBe('未保存的改名草稿');
    expect(calls.some((c) => c.includes('/api/m/mch_remote/'))).toBe(false);
    click(
      [...document.body.querySelectorAll<HTMLButtonElement>('.confirmLayer button')].find(
        (b) => b.textContent?.trim() === '取消'
      )!
    );
    await waitFor(() => !document.body.querySelector('.confirmLayer'));
    await settle(3);
    expect(container.querySelector<HTMLInputElement>('input[placeholder="智能体名称"]')?.value).toBe('未保存的改名草稿');
    expect(calls.some((c) => c.includes('/api/m/mch_remote/'))).toBe(false);

    // Confirm switches once and never raises a second confirmation.
    await openRemoteSwitch();
    await waitFor(() => Boolean(document.body.querySelector('.confirmLayer')));
    expect(document.body.querySelectorAll('.confirmLayer')).toHaveLength(1);
    click(
      [...document.body.querySelectorAll<HTMLButtonElement>('.confirmLayer button')].find(
        (b) => b.textContent?.trim() === '放弃修改'
      )!
    );
    await waitFor(() => calls.some((c) => c.includes('/api/m/mch_remote/roles')));
    await settle(8);
    expect(document.body.querySelector('.confirmLayer')).toBeNull();
    expect(calls.some((c) => c.includes('/api/m/mch_remote/roles'))).toBe(true);
  });
});

describe('Step 3 switcher root, detail back, dirty guard and mobile anchors', () => {
  function installRolesFetch() {
    const role = {
      roleId: 'role-mgr',
      name: '项目总管',
      description: '统筹',
      instructions: '',
      revision: 1,
      archived: false,
      runtimeId: 'rt-codex',
      authSource: 'native_current',
      credentialIds: [],
      model: { providerId: 'openai', modelId: 'gpt-6' },
      thinking: null,
      resources: [],
      permissionModes: [],
      permissionMode: 'full-access',
      studioAuthority: true,
      runnable: true
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const path = url.split('?')[0] ?? url;
        if (path === '/api/remote/status') {
          return jsonResponse({
            ok: true,
            data: { authenticated: true, authMode: 'local_loopback', remoteEnabled: false, machineId: 'mch_self', machineLabel: '本机' }
          });
        }
        if (path === '/api/federation/status' || path === '/api/federation/panorama') {
          return jsonResponse({ error: 'not_found', message: 'none' }, 404);
        }
        if (path === '/api/chats') return jsonResponse({ ok: true, data: [] });
        if (path === '/api/roles') return jsonResponse({ ok: true, data: [role] });
        if (path === '/api/runtimes') {
          return jsonResponse({
            ok: true,
            data: [
              {
                runtimeId: 'rt-codex',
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
        if (path.includes('auth-status')) {
          return jsonResponse({
            ok: true,
            data: {
              models: [{ providerId: 'openai', modelId: 'gpt-6', displayName: 'GPT 6', isDefault: true, efforts: ['low', 'high'] }]
            }
          });
        }
        if (path.includes('/api/roles/role-mgr') && method === 'PATCH') {
          return jsonResponse({ ok: true, data: { ...role, ...JSON.parse(String(init?.body || '{}')) } });
        }
        if (path === '/api/task-space/summaries') return jsonResponse({ ok: true, data: [] });
        if (path === '/api/cli/worktrees/peer-bindings') return jsonResponse({ ok: true, data: { bindings: {} } });
        if (path.endsWith('/terminals')) return jsonResponse({ ok: true, data: { items: [] } });
        if (path === '/api/skills' || path === '/api/connections/mcps' || path === '/api/credentials' || path === '/api/memory-connections') {
          return jsonResponse({ ok: true, data: [] });
        }
        if (path === '/api/local-apps') return jsonResponse({ ok: true, data: { apps: [] } });
        return jsonResponse({ ok: true, data: [] });
      })
    );
    return role;
  }

  it('resets the active module to its root, shows asset back trails, and guards dirty forms on click and native back', async () => {
    installRolesFetch();
    history.replaceState(null, '', '/roles/role-mgr');
    act(() => {
      flushSync(() => root.render(<App />));
    });
    await waitFor(() => Boolean(container.querySelector('.assetTrail')));
    expect(location.pathname).toBe('/roles/role-mgr');
    expect(container.querySelector('.assetTrail .levelBack')?.textContent).toContain('返回智能体列表');
    // Re-clicking the active main rail resets the module to its root.
    const rolesRail = container.querySelector<HTMLButtonElement>('.switcher button[title="智能体"]')!;
    click(rolesRail);
    await waitFor(() => location.pathname === '/roles');
    expect(history.state.sideraNav).toMatchObject({ path: 'roles', layer: 'list' });
    expect(container.querySelector('.assetTrail')).toBeNull();

    await waitFor(() => Boolean(container.querySelector('.shelfItem button')));
    const roleRow = [...container.querySelectorAll<HTMLButtonElement>('.shelfItem button')].find((b) =>
      b.textContent?.includes('项目总管')
    )!;
    click(roleRow);
    await waitFor(() => location.pathname === '/roles/role-mgr');
    await waitFor(() => Boolean(container.querySelector('.assetTrail')));
    expect(history.state.sideraNav).toMatchObject({ path: 'roles/role-mgr', layer: 'object' });
    // Back trail returns to the list.
    click(container.querySelector('.assetTrail .levelBack'));
    await waitFor(() => location.pathname === '/roles');
    expect(history.state.sideraNav).toMatchObject({ path: 'roles', layer: 'list' });

    // Enter again, dirty the editor, then navigate via rail: confirm dialog blocks until confirmed.
    click([...container.querySelectorAll<HTMLButtonElement>('.shelfItem button')].find((b) => b.textContent?.includes('项目总管'))!);
    await waitFor(() => location.pathname === '/roles/role-mgr');
    await waitFor(() => Boolean(container.querySelector('input[placeholder="智能体名称"]')));
    setInputValue(container.querySelector<HTMLInputElement>('input[placeholder="智能体名称"]')!, '改名草稿');
    await settle(2);
    click(rolesRail);
    await waitFor(() => Boolean(document.querySelector('.confirmLayer')));
    expect(document.body.textContent).toContain('放弃未保存的修改？');
    expect(location.pathname).toBe('/roles/role-mgr');
    const cancelBtn = [...document.querySelectorAll<HTMLButtonElement>('.confirmLayer button')].find((b) =>
      b.textContent?.trim() === '取消'
    )!;
    click(cancelBtn);
    await settle(2);
    expect(location.pathname).toBe('/roles/role-mgr');
    expect(history.state.sideraNav).toMatchObject({ path: 'roles/role-mgr', layer: 'object' });

    // Native browser back while dirty is compensated, then asks; cancel keeps the detail intact.
    await act(async () => {
      history.back();
      await new Promise((r) => setTimeout(r, 30));
    });
    await waitFor(() => Boolean(document.querySelector('.confirmLayer')));
    expect(location.pathname).toBe('/roles/role-mgr');
    expect(container.querySelector('input[placeholder="智能体名称"]')).toBeTruthy();
    click([...document.querySelectorAll<HTMLButtonElement>('.confirmLayer button')].find((b) => b.textContent?.trim() === '取消')!);
    await settle(2);
    expect(location.pathname).toBe('/roles/role-mgr');
    expect(history.state.sideraNav).toMatchObject({ path: 'roles/role-mgr', layer: 'object' });

    // Second native back, confirm discard: navigator replays the original delta to the list.
    await act(async () => {
      history.back();
      await new Promise((r) => setTimeout(r, 30));
    });
    await waitFor(() => Boolean(document.querySelector('.confirmLayer')));
    click(
      [...document.querySelectorAll<HTMLButtonElement>('.confirmLayer button')].find(
        (b) => b.textContent?.trim() === '放弃修改'
      )!
    );
    await waitFor(() => location.pathname === '/roles');
    expect(history.state.sideraNav).toMatchObject({ path: 'roles', layer: 'list' });
    expect(document.querySelector('.assetTrail')).toBeNull();
  });

  it('offers a mobile back anchor in chat detail and enters the clicked preview chat from the list', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push(url);
        const path = url.split('?')[0] ?? url;
        if (path === '/api/remote/status') {
          return jsonResponse({
            ok: true,
            data: { authenticated: true, authMode: 'local_loopback', remoteEnabled: false, machineId: 'mch_self', machineLabel: '本机' }
          });
        }
        if (path === '/api/federation/status' || path === '/api/federation/panorama') {
          return jsonResponse({ error: 'not_found', message: 'none' }, 404);
        }
        if (path === '/api/chats') {
          return jsonResponse({
            ok: true,
            data: [
              {
                chatId: 'chat-c1',
                title: '入口对话',
                status: 'active',
                roleId: 'role-mgr',
                directory: '/repo/proj',
                revision: 1,
                createdAt: '2026-12-20T09:00:00.000Z',
                updatedAt: '2026-12-20T10:00:00.000Z',
                topic: null,
                subtopic: null,
                pinnedAt: null,
                unbound: false,
                settings: {}
              }
            ]
          });
        }
        if (path === '/api/roles') return jsonResponse({ ok: true, data: [] });
        if (path === '/api/runtimes') return jsonResponse({ ok: true, data: [], preferences: {} });
        if (path === '/api/task-space/summaries') return jsonResponse({ ok: true, data: [] });
        if (path === '/api/cli/worktrees/peer-bindings') return jsonResponse({ ok: true, data: { bindings: {} } });
        if (path === '/api/chats/chat-c1/records') {
          return jsonResponse({ ok: true, data: { records: [], nextSequence: 0, hasMore: false } });
        }
        if (path === '/api/chats/chat-c1/inputs') return jsonResponse({ ok: true, data: [] });
        if (path === '/api/chats/chat-c1/workspace') return jsonResponse({ ok: true, data: {} });
        if (path.endsWith('/terminals')) return jsonResponse({ ok: true, data: { items: [] } });
        if (path === '/api/skills' || path === '/api/connections/mcps' || path === '/api/credentials' || path === '/api/memory-connections') {
          return jsonResponse({ ok: true, data: [] });
        }
        if (path === '/api/local-apps') return jsonResponse({ ok: true, data: { apps: [] } });
        return jsonResponse({ ok: true, data: [] });
      })
    );
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 390 });
    history.replaceState(null, '', '/chats/chat-c1');
    act(() => {
      flushSync(() => root.render(<App />));
    });
    await waitFor(() => Boolean(container.querySelector('button[aria-label="返回对话列表"]')));
    const backBtn = container.querySelector<HTMLButtonElement>('button[aria-label="返回对话列表"]')!;
    const navBtn = container.querySelector<HTMLButtonElement>('button[aria-label="导航"]')!;
    expect(navBtn).toBeTruthy();
    // Right-side navigation button opens the overlay on mobile detail (replacing the hidden hamb).
    click(navBtn);
    await waitFor(() => Boolean(container.querySelector('.app.workspace.mobile')));
    expect(container.querySelector('.side')).toBeTruthy();
    click(container.querySelector('.scrim'));
    await waitFor(() => !container.querySelector('.app.workspace.mobile'));
    click(backBtn);
    await waitFor(() => location.pathname === '/chats');
    await waitFor(() => Boolean(container.querySelector('.app.workspace.mobile')));
    expect(history.state.sideraNav).toMatchObject({ path: 'chats', layer: 'list' });
    // Root list has the floating hamb, not the detail-only chatBack button.
    expect(container.querySelector('.chatBack')).toBeNull();
    // Clicking the currently previewed chat still enters detail instead of merely closing the overlay.
    await waitFor(() => Boolean(container.querySelector('.thread button')));
    const thread = container.querySelector<HTMLButtonElement>('.thread button')!;
    click(thread);
    await waitFor(() => location.pathname === '/chats/chat-c1');
    expect(history.state.sideraNav).toMatchObject({ path: 'chats/chat-c1', layer: 'object' });
    expect(container.querySelector('.app.workspace.mobile')).toBeNull();
    expect(container.querySelector('.chatBack')).toBeTruthy();
  });

  it('restores mobile Shelf and sidebar when returning to a narrow module list and closes the drawer on re-entry', async () => {
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 390 });
    installRolesFetch();
    localStorage.setItem('astra:side', 'false');
    history.replaceState(null, '', '/roles/role-mgr');
    act(() => {
      flushSync(() => root.render(<App />));
    });
    await waitFor(() => Boolean(container.querySelector('.assetTrail')));
    expect(container.querySelector('.app.workspace.mobile')).toBeNull();
    expect(localStorage.getItem('astra:side')).toBe('false');
    click(container.querySelector('.assetTrail .levelBack'));
    await waitFor(() => location.pathname === '/roles');
    await waitFor(() => Boolean(container.querySelector('.app.workspace.mobile')));
    await waitFor(() => localStorage.getItem('astra:side') === 'true');
    expect(history.state.sideraNav).toMatchObject({ path: 'roles', layer: 'list' });
    await waitFor(() => Boolean(container.querySelector('.shelfItem button')));
    const roleRow = [...container.querySelectorAll<HTMLButtonElement>('.shelfItem button')].find((b) =>
      b.textContent?.includes('项目总管')
    )!;
    click(roleRow);
    await waitFor(() => location.pathname === '/roles/role-mgr');
    await waitFor(() => !container.querySelector('.app.workspace.mobile'));
    expect(container.querySelector('.assetTrail')).toBeTruthy();
  });
});
