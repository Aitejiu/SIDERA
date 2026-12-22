// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, type AtRule, type Container } from 'postcss';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';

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
  Stream: () => null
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

import { ConfirmHost, ctx } from '../shared/core';
import { ContextHost } from '../shared/ContextMenu';
import { Chat, RestoreBranch, topics } from '../panels/chats/Chat';
import { Composer } from '../panels/chats/Composer';
import { ROLE_PRESETS } from '../panels/roles/rolePresets';

interface FetchCall {
  readonly url: string;
  readonly method: string;
  readonly body: any;
}

let container: HTMLDivElement;
let root: Root;
let calls: FetchCall[];
let notices: string[];
let noticeHandler: (e: Event) => void;

const MANAGER_ROLE = {
  roleId: 'role-mgr',
  name: '项目总管',
  avatar: 'pixel:manager',
  studioAuthority: true,
  permissionMode: 'full-access',
  runtimeConfigId: 'rc1',
  resources: []
};
const CODER_ROLE = {
  roleId: 'role-coder',
  name: '全栈开发',
  avatar: 'pixel:coder',
  studioAuthority: false,
  permissionMode: 'full-access',
  runtimeConfigId: 'rc1',
  resources: []
};
const DESIGNER_ROLE = {
  roleId: 'role-designer',
  name: 'UI 设计',
  avatar: 'pixel:designer',
  studioAuthority: false,
  permissionMode: 'full-access',
  runtimeConfigId: 'rc1',
  resources: []
};
const REVIEWER_ROLE = {
  roleId: 'role-rev',
  name: '代码审查',
  avatar: 'pixel:reviewer',
  studioAuthority: false,
  permissionMode: 'plan',
  runtimeConfigId: 'rc1',
  resources: []
};
const QA_ROLE = {
  roleId: 'role-qa',
  name: '测试验证',
  avatar: 'pixel:qa',
  studioAuthority: false,
  permissionMode: 'full-access',
  runtimeConfigId: 'rc1',
  resources: []
};

function makeApp(overrides: Record<string, any> = {}) {
  return {
    chats: [],
    roles: [MANAGER_ROLE, CODER_ROLE, DESIGNER_ROLE, REVIEWER_ROLE, QA_ROLE],
    configs: [
      {
        runtimeConfigId: 'rc1',
        runtimeId: 'rt1',
        model: { providerId: 'codex', modelId: 'gpt-5' }
      }
    ],
    rt: [{ runtimeId: 'rt1', capabilities: { permissionModes: { constraints: {} } } }],
    res: [],
    work: {},
    seed: {},
    unread: [],
    running: '',
    sidebar: true,
    mobile: false,
    view: 0,
    pulse: 0,
    chatPulse: 0,
    project: '',
    current: null,
    setView: vi.fn(),
    side: vi.fn(),
    mob: vi.fn(),
    command: vi.fn(),
    fresh: vi.fn(),
    go: vi.fn(),
    openProject: vi.fn(),
    pop: vi.fn(),
    close: vi.fn(),
    refresh: vi.fn(async () => undefined),
    invalidate: vi.fn(),
    setUnread: vi.fn(),
    ...overrides
  };
}

function stubFetch(handler?: (url: string, method: string, body: any) => { status?: number; body: any }) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, body });
      const custom = handler?.(url, method, body);
      if (custom) {
        return new Response(JSON.stringify(custom.body), {
          status: custom.status ?? 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (url.includes('/task-space/summaries')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      if (url.includes('/auth-status')) {
        return new Response(JSON.stringify({ data: { models: [] } }), { status: 200 });
      }
      if (url.includes('/records?')) {
        return new Response(JSON.stringify({ data: { records: [], nextSequence: 0, hasMore: false } }), {
          status: 200
        });
      }
      if (url.includes('/inputs?')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: {} }), { status: 200 });
    })
  );
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  calls = [];
  notices = [];
  noticeHandler = (e: Event) => notices.push(String((e as CustomEvent).detail));
  window.addEventListener('notice', noticeHandler);
  class MockEventSource extends EventTarget {
    close() {}
  }
  vi.stubGlobal('EventSource', MockEventSource);
  HTMLElement.prototype.scrollIntoView = vi.fn();
  Object.defineProperty(window, 'innerWidth', { writable: true, value: 1440 });
  Object.defineProperty(window, 'innerHeight', { writable: true, value: 900 });
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation(() => ({
      matches: true,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    }))
  });
  stubFetch();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  window.removeEventListener('notice', noticeHandler);
  vi.unstubAllGlobals();
  flushSync(() => root.unmount());
  container.remove();
});

describe('C2 sidebar persistent folding, review collapse & branch archive', () => {
  it('persists group fold state in localStorage[astra:folded-groups] and folds inactive non-main branches via header menu', () => {
    const now = '2026-12-15T12:00:00.000Z';
    const chats = [
      { chatId: 'c-main', roleId: 'role-mgr', title: 'Main Mgr', directory: '/repo/app', status: 'active', revision: 1, updatedAt: now },
      { chatId: 'c-idle', roleId: 'role-coder', title: 'Idle Feature', directory: '/wt/idle', status: 'active', revision: 1, updatedAt: now },
      { chatId: 'c-busy', roleId: 'role-coder', title: 'Busy Feature', directory: '/wt/busy', status: 'active', revision: 1, updatedAt: now, runState: 'running' }
    ];
    const work = {
      'c-main': { workspaceDirectory: '/repo/app', git: { repoRoot: '/repo/app', branch: 'main', isWorktree: false } },
      'c-idle': { workspaceDirectory: '/wt/idle', git: { repoRoot: '/repo/app', branch: 'feat/idle', isWorktree: true } },
      'c-busy': { workspaceDirectory: '/wt/busy', git: { repoRoot: '/repo/app', branch: 'feat/busy', isWorktree: true } }
    };
    const app = makeApp({ chats, work });

    flushSync(() => {
      root.render(
        <ctx.Provider value={app}>
          <Chat />
          <ContextHost />
        </ctx.Provider>
      );
    });

    // Open project group context menu and click `折叠全部非活跃分支`
    const mainHead = container.querySelector<HTMLElement>('.branchGroup.main > .groupHead')!;
    flushSync(() => {
      mainHead.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    const foldBtn = [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) =>
      b.textContent?.includes('折叠全部非活跃分支')
    )!;
    expect(foldBtn).toBeDefined();
    flushSync(() => foldBtn.click());

    // Idle non-main branch is folded; main & busy remain visible!
    expect(container.textContent).not.toContain('Idle Feature');
    expect(container.textContent).toContain('Main Mgr');
    expect(container.textContent).toContain('Busy Feature');

    const stored = JSON.parse(localStorage.getItem('astra:folded-groups') || '{}');
    expect(Object.keys(stored).some((k) => k.includes('feat/idle'))).toBe(true);
    expect(Object.keys(stored).some((k) => k.includes('feat/busy'))).toBe(false);

    // Remount Chat -> fold state persists across reloads
    flushSync(() => root.unmount());
    root = createRoot(container);
    flushSync(() => {
      root.render(
        <ctx.Provider value={app}>
          <Chat />
        </ctx.Provider>
      );
    });
    expect(container.textContent).not.toContain('Idle Feature');
    expect(container.textContent).toContain('Busy Feature');
  });

  it('collapses >= 2 settled plan review chats under a single toggle while keeping coder and running review visible', () => {
    const now = '2026-12-15T12:00:00.000Z';
    const baseWork = (ids: string[]) =>
      Object.fromEntries(
        ids.map((id) => [
          id,
          { workspaceDirectory: '/wt/rev', git: { repoRoot: '/repo/app', branch: 'feat/rev', isWorktree: true } }
        ])
      );

    // Only 1 settled review -> shown flat
    const oneReviewChats = [
      { chatId: 'c-code', roleId: 'role-coder', title: 'Impl Task', directory: '/wt/rev', status: 'active', revision: 1, updatedAt: now },
      { chatId: 'c-r1', roleId: 'role-rev', title: 'Review Round 1', directory: '/wt/rev', status: 'active', revision: 1, updatedAt: now }
    ];
    flushSync(() => {
      root.render(
        <ctx.Provider value={makeApp({ chats: oneReviewChats, work: baseWork(['c-code', 'c-r1']) })}>
          <Chat />
        </ctx.Provider>
      );
    });
    expect(container.querySelector('.reviewToggle')).toBeNull();
    expect(container.textContent).toContain('Review Round 1');

    // 2 settled reviews + 1 running review + 1 coder -> 2 settled collapsed under toggle
    const manyChats = [
      ...oneReviewChats,
      { chatId: 'c-r2', roleId: 'role-rev', title: 'Review Round 2', directory: '/wt/rev', status: 'active', revision: 1, updatedAt: now },
      { chatId: 'c-r3', roleId: 'role-rev', title: 'Review Round 3 Live', directory: '/wt/rev', status: 'active', revision: 1, updatedAt: now, currentExecutionId: 'exec-live' }
    ];
    flushSync(() => {
      root.render(
        <ctx.Provider value={makeApp({ chats: manyChats, work: baseWork(['c-code', 'c-r1', 'c-r2', 'c-r3']) })}>
          <Chat />
        </ctx.Provider>
      );
    });
    const toggle = container.querySelector<HTMLButtonElement>('.reviewToggle')!;
    expect(toggle).not.toBeNull();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('已归档/已完成审查记录 (2)');
    expect(container.textContent).toContain('Impl Task');
    expect(container.textContent).toContain('Review Round 3 Live');
    expect(container.textContent).not.toContain('Review Round 1');
    expect(container.textContent).not.toContain('Review Round 2');

    // Clicking toggle expands settled review rows
    flushSync(() => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('Review Round 1');
    expect(container.textContent).toContain('Review Round 2');
  });

  it('archives a branch via POST /api/cli/worktrees/archive-branch and toasts clean release vs dirty preservation', async () => {
    const now = '2026-12-15T12:00:00.000Z';
    const chat = {
      chatId: 'c-feat',
      roleId: 'role-coder',
      title: 'Feature Coder',
      directory: '/wt/feat',
      status: 'active',
      revision: 2,
      updatedAt: now
    };
    const app = makeApp({
      chats: [chat],
      current: chat,
      work: {
        'c-feat': { workspaceDirectory: '/wt/feat', git: { repoRoot: '/repo/app', branch: 'feat/pay', isWorktree: true } }
      }
    });

    stubFetch((url, method) => {
      if (url === '/api/cli/worktrees/archive-branch' && method === 'POST') {
        return {
          body: {
            ok: true,
            data: {
              archivedChatIds: ['c-feat'],
              worktreeReleased: false,
              releaseSkipReason: 'worktree_dirty',
              removedWorktreePath: null,
              branch: 'feat/pay'
            }
          }
        };
      }
      return undefined as any;
    });

    flushSync(() => {
      root.render(
        <ctx.Provider value={app}>
          <Chat />
          <ContextHost />
          <ConfirmHost />
        </ctx.Provider>
      );
    });

    const subHead = container.querySelector<HTMLElement>('.branchGroup.sub > .groupHead')!;
    flushSync(() => {
      subHead.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    const archiveItem = [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) =>
      b.textContent?.includes('归档分支…')
    )!;
    flushSync(() => archiveItem.click());

    const confirmBox = document.body.querySelector('.confirmBox')!;
    expect(confirmBox.textContent).toContain('100% 保留');
    expect(confirmBox.textContent).toContain('未提交改动');

    const confirmBtn = confirmBox.querySelector<HTMLButtonElement>('button.primary')!;
    flushSync(() => confirmBtn.click());

    await vi.waitFor(() => {
      expect(calls.some((c) => c.url === '/api/cli/worktrees/archive-branch' && c.method === 'POST')).toBe(true);
    });
    const req = calls.find((c) => c.url === '/api/cli/worktrees/archive-branch')!;
    expect(req.body).toMatchObject({
      project: '/repo/app',
      branch: 'feat/pay',
      chatIds: ['c-feat'],
      releaseWorktree: true
    });
    await vi.waitFor(() => {
      expect(notices.some((n) => n.includes('未提交改动') && n.includes('保留 Worktree 目录'))).toBe(true);
    });
    expect(app.go).toHaveBeenCalledWith('chats');
  });

  it('R2-01: groups CLI-archived branch with released worktree under project via server peer-bindings when storage is empty and renders recall entry', async () => {
    const now = '2026-12-15T12:00:00.000Z';
    const deletedWt = '/tmp/sidera-wt/repo-app/feat-legacy-auth-cleanup';
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);

    const activeMain = {
      chatId: 'c-main',
      roleId: 'role-mgr',
      title: 'Main Manager',
      directory: '/repo/app',
      status: 'active',
      revision: 1,
      updatedAt: now
    };
    const arch1 = {
      chatId: 'c-cli-1',
      roleId: 'role-coder',
      title: 'Legacy Coder',
      directory: deletedWt,
      status: 'archived',
      revision: 2,
      updatedAt: now
    };
    const arch2 = {
      chatId: 'c-cli-2',
      roleId: 'role-designer',
      title: 'Legacy Designer',
      subtopic: '旧认证清理',
      directory: deletedWt,
      status: 'archived',
      revision: 2,
      updatedAt: now
    };

    const pop = vi.fn();
    const app = makeApp({
      chats: [activeMain, arch1, arch2],
      current: activeMain,
      pop,
      work: {
        'c-main': { workspaceDirectory: '/repo/app', git: { repoRoot: '/repo/app', branch: 'main', isWorktree: false } },
        'c-cli-1': { workspaceDirectory: deletedWt, status: 'unavailable', reasonCode: 'directory_missing', git: null },
        'c-cli-2': { workspaceDirectory: deletedWt, status: 'unavailable', reasonCode: 'directory_missing', git: null }
      }
    });

    const bindings = {
      'c-cli-1': { repoRoot: '/repo/app', branch: 'feat/legacy-auth-cleanup', subtopic: '旧认证清理', isWorktree: true as const },
      'c-cli-2': { repoRoot: '/repo/app', branch: 'feat/legacy-auth-cleanup', subtopic: '旧认证清理', isWorktree: true as const }
    };
    stubFetch((url) => {
      if (url === '/api/cli/worktrees/peer-bindings') {
        return { body: { ok: true, data: { bindings } } };
      }
      return undefined as any;
    });

    // Direct topics() checks: uses binding when git is null; prefers liveWork.git when present
    expect(topics({ ...app, peerBindings: bindings }, arch1)).toEqual({
      main: 'app',
      sub: '旧认证清理',
      branch: 'feat/legacy-auth-cleanup',
      path: '/repo/app',
      linked: true
    });
    expect(
      topics(
        {
          work: { 'c-cli-1': { git: { repoRoot: '/repo/app', branch: 'feat/live', isWorktree: true } } },
          peerBindings: bindings
        },
        { ...arch1, status: 'active' }
      )
    ).toEqual({
      main: 'app',
      sub: 'feat/live',
      branch: 'feat/live',
      path: '/repo/app',
      linked: true
    });

    flushSync(() => {
      root.render(
        <ctx.Provider value={app}>
          <Chat />
          <ContextHost />
          <ConfirmHost />
        </ctx.Provider>
      );
    });

    await vi.waitFor(() => {
      expect(calls.some((c) => c.url === '/api/cli/worktrees/peer-bindings')).toBe(true);
    });

    // Switch sidebar to archived view
    const archBtn = [...container.querySelectorAll<HTMLButtonElement>('footer button')].find((b) =>
      b.textContent?.includes('已归档')
    )!;
    flushSync(() => archBtn.click());

    await vi.waitFor(() => {
      const recallBtn = container.querySelector<HTMLButtonElement>('button[aria-label="捞回分支与智能体"]');
      expect(recallBtn).not.toBeNull();
    });

    const mainGroups = [...container.querySelectorAll('.branchGroup.main')];
    expect(mainGroups).toHaveLength(1);
    expect(mainGroups[0]!.querySelector('.groupHead')?.textContent).toContain('app');
    const subHead = mainGroups[0]!.querySelector<HTMLElement>('.branchGroup.sub > .groupHead')!;
    expect(subHead.textContent).toContain('旧认证清理');
    expect(subHead.textContent).toContain('feat/legacy-auth-cleanup');

    // Context menu also offers recall entry
    flushSync(() => {
      subHead.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    expect(
      [...document.body.querySelectorAll('[role="menuitem"]')].some((el) =>
        el.textContent?.includes('捞回分支与智能体…')
      )
    ).toBe(true);

    // Clicking recall icon opens RestoreBranch bound to repoRoot + branch
    const recallBtn = container.querySelector<HTMLButtonElement>('button[aria-label="捞回分支与智能体"]')!;
    flushSync(() => recallBtn.click());
    expect(pop).toHaveBeenCalledTimes(1);
    const popped = pop.mock.calls[0]![0];
    expect(popped.props).toMatchObject({
      branch: 'feat/legacy-auth-cleanup',
      project: '/repo/app',
      subtopic: '旧认证清理'
    });
  });
});

describe('C2 peer agent recall modal (RestoreBranch)', () => {
  it('fetches peers, renders role badges & rehydration hint, supports 1-click single recall and whole-branch recall', async () => {
    const now = '2026-12-15T12:00:00.000Z';
    const peersPayload = {
      project: '/repo/app',
      branch: 'feat/checkout',
      worktreeExists: false,
      worktreePath: null,
      dirty: false,
      peers: [
        { chatId: 'p-coder', roleId: 'role-coder', roleName: '全栈开发', roleAvatar: 'pixel:coder', permissionMode: 'full-access', title: 'Checkout API', subtopic: null, branch: 'feat/checkout', directory: '/wt/checkout', status: 'archived', turnCount: 3, updatedAt: now },
        { chatId: 'p-des', roleId: 'role-designer', roleName: 'UI 设计', roleAvatar: 'pixel:designer', permissionMode: 'full-access', title: 'Checkout Card', subtopic: null, branch: 'feat/checkout', directory: '/wt/checkout', status: 'archived', turnCount: 2, updatedAt: now },
        { chatId: 'p-rev', roleId: 'role-rev', roleName: '代码审查', roleAvatar: 'pixel:reviewer', permissionMode: 'plan', title: 'Audit R1', subtopic: null, branch: 'feat/checkout', directory: '/wt/checkout', status: 'archived', turnCount: 1, updatedAt: now },
        { chatId: 'p-qa', roleId: 'role-qa', roleName: '测试验证', roleAvatar: 'pixel:qa', permissionMode: 'full-access', title: 'E2E Verify', subtopic: null, branch: 'feat/checkout', directory: '/wt/checkout', status: 'archived', turnCount: 1, updatedAt: now }
      ]
    };

    stubFetch((url, method, body) => {
      if (url.startsWith('/api/cli/worktrees/peers?')) {
        return { body: { ok: true, data: peersPayload } };
      }
      if (url === '/api/cli/worktrees/recall-branch' && method === 'POST') {
        return {
          body: {
            ok: true,
            data: {
              branch: 'feat/checkout',
              worktreePath: '/wt/checkout',
              rehydrated: true,
              recalledChatIds: body.chatIds,
              primaryChatId: body.chatIds[0],
              peers: peersPayload.peers
            }
          }
        };
      }
      return undefined as any;
    });

    const app = makeApp();
    flushSync(() => {
      root.render(
        <ctx.Provider value={app}>
          <RestoreBranch branch="feat/checkout" project="/repo/app" rows={[]} />
        </ctx.Provider>
      );
    });

    await vi.waitFor(() => {
      expect(document.body.querySelectorAll('.peerRecallRow')).toHaveLength(4);
    });
    const modal = document.body.querySelector('.modal')!;
    expect(modal.querySelector('h2')?.textContent).toBe('捞回分支与智能体');
    expect(modal.textContent).toContain('临时 Worktree 目录已回收');
    expect(modal.textContent).toContain('整个分支全部会话 · 4 个会话');

    const badges = [...modal.querySelectorAll('.peerBadge')].map((el) => el.textContent);
    expect(badges).toEqual(['全栈开发', 'UI 设计', '代码审查', '测试验证']);
    expect(modal.querySelectorAll('.avatar')).toHaveLength(4);

    // 1-click single peer recall on UI Designer
    const singleBtns = [...modal.querySelectorAll<HTMLButtonElement>('.peerOneBtn')];
    flushSync(() => singleBtns[1]!.click());

    await vi.waitFor(() => {
      expect(calls.some((c) => c.url === '/api/cli/worktrees/recall-branch')).toBe(true);
    });
    const singleReq = calls.find((c) => c.url === '/api/cli/worktrees/recall-branch')!;
    expect(singleReq.body).toEqual({
      project: '/repo/app',
      branch: 'feat/checkout',
      chatIds: ['p-des']
    });
    await vi.waitFor(() => {
      expect(app.close).toHaveBeenCalled();
      expect(app.go).toHaveBeenCalledWith('chats/p-des');
    });
    expect(notices.some((n) => n.includes('已重挂分支 Worktree'))).toBe(true);
  });

  it('R2-03: prioritizes explicit domain avatar/name signals over permissionMode === plan in roleTypeLabel', async () => {
    const now = '2026-12-15T12:00:00.000Z';
    const peers = [
      { chatId: 'q1', roleId: 'r-q1', roleName: 'QA 审查', roleAvatar: 'pixel:qa', permissionMode: 'plan', title: 'QA Plan', subtopic: null, branch: 'feat/b', directory: '/wt/b', status: 'archived', turnCount: 1, updatedAt: now },
      { chatId: 'd1', roleId: 'r-d1', roleName: 'UI 审查', roleAvatar: 'pixel:designer', permissionMode: 'plan', title: 'UI Plan', subtopic: null, branch: 'feat/b', directory: '/wt/b', status: 'archived', turnCount: 1, updatedAt: now },
      { chatId: 'd2', roleId: 'r-d2', roleName: 'UX Review', roleAvatar: 'pixel:default', permissionMode: 'plan', title: 'UX Plan', subtopic: null, branch: 'feat/b', directory: '/wt/b', status: 'archived', turnCount: 1, updatedAt: now },
      { chatId: 'm1', roleId: 'r-m1', roleName: '项目总管', roleAvatar: 'pixel:manager', permissionMode: 'plan', title: 'Mgr Plan', subtopic: null, branch: 'feat/b', directory: '/wt/b', status: 'archived', turnCount: 1, updatedAt: now },
      { chatId: 'r1', roleId: 'r-r1', roleName: '只读复核', roleAvatar: 'pixel:default', permissionMode: 'plan', title: 'Fallback Plan', subtopic: null, branch: 'feat/b', directory: '/wt/b', status: 'archived', turnCount: 1, updatedAt: now }
    ];
    stubFetch((url) => {
      if (url.startsWith('/api/cli/worktrees/peers?')) {
        return { body: { ok: true, data: { project: '/repo/app', branch: 'feat/b', worktreeExists: false, worktreePath: null, dirty: false, peers } } };
      }
      return undefined as any;
    });
    const app = makeApp();
    flushSync(() => {
      root.render(
        <ctx.Provider value={app}>
          <RestoreBranch branch="feat/b" project="/repo/app" rows={[]} />
        </ctx.Provider>
      );
    });
    await vi.waitFor(() => {
      expect(document.body.querySelectorAll('.peerBadge')).toHaveLength(5);
    });
    const badges = [...document.body.querySelectorAll('.peerBadge')].map((el) => el.textContent);
    expect(badges).toEqual(['测试验证', 'UI 设计', 'UI 设计', '项目总管', '代码审查']);
  });
});

describe('C2 Composer Manager autonomy mode switcher', () => {
  it('shows custom Pick only for Manager (studioAuthority) with workspace dir, syncs via pulse, and PATCHes conventions.autonomyMode', async () => {
    let boardAutonomy = 'full_local_auto';
    let boardRev = 4;
    stubFetch((url, method, body) => {
      if (url.startsWith('/api/task-space/board?')) {
        return {
          body: {
            ok: true,
            data: { space: { revision: boardRev, conventions: { autonomyMode: boardAutonomy } } }
          }
        };
      }
      if (url === '/api/task-space/board' && method === 'PATCH') {
        boardAutonomy = body.conventions.autonomyMode;
        boardRev += 1;
        return {
          body: {
            ok: true,
            data: { revision: boardRev, conventions: { autonomyMode: boardAutonomy } }
          }
        };
      }
      return undefined as any;
    });

    const renderWith = (roleId: string, dir: string, pulse = 0, invalidate = vi.fn()) => {
      const app = makeApp({
        pulse,
        invalidate,
        current: { chatId: 'c1', roleId, status: 'active', revision: 1, settings: {} },
        work: dir
          ? { c1: { workspaceDirectory: dir, git: { repoRoot: '/repo/root', branch: 'feat/x', isWorktree: true } } }
          : {}
      });
      flushSync(() => {
        root.render(
          <ctx.Provider value={app}>
            <Composer
              key={`${roleId}:${dir}`}
              data={{ inputs: [], records: [] }}
              draft=""
              write={vi.fn()}
              editDir={vi.fn()}
              attach={[]}
              setAttach={vi.fn()}
              dir={dir}
              reload={vi.fn()}
              bottom={false}
              jump={vi.fn()}
            />
          </ctx.Provider>
        );
      });
      return app;
    };

    // Non-manager -> hidden
    renderWith('role-coder', '/repo/root');
    expect(container.querySelector('.autonomyPick')).toBeNull();
    expect(calls.some((c) => c.url.includes('/task-space/board'))).toBe(false);

    // Manager without dir -> hidden
    renderWith('role-mgr', '');
    expect(container.querySelector('.autonomyPick')).toBeNull();

    // Manager with linked worktree dir -> shown, fetches using repoRoot, zero native <select>
    const invalidate = vi.fn();
    renderWith('role-mgr', '/wt/x', 0, invalidate);
    expect(container.querySelector('select')).toBeNull();
    const trigger = container.querySelector<HTMLButtonElement>('.autonomyPick')!;
    expect(trigger).not.toBeNull();
    expect(trigger.textContent).toContain('先报安排 · 合入前等我');
    await vi.waitFor(() => {
      expect(calls.some((c) => c.url === '/api/task-space/board?project=%2Frepo%2Froot')).toBe(true);
      expect(trigger.textContent).toContain('全自动合入本地主干');
    });

    // Open Pick popup and select `直接放手 · 合入前等我`
    flushSync(() => trigger.click());
    const options = [...document.body.querySelectorAll<HTMLButtonElement>('.popup [role="option"]')];
    expect(options).toHaveLength(3);
    expect(options.map((o) => o.textContent)).toEqual([
      expect.stringContaining('先报安排 · 合入前等我'),
      expect.stringContaining('直接放手 · 合入前等我'),
      expect.stringContaining('全自动合入本地主干')
    ]);
    flushSync(() => options[1]!.click());

    await vi.waitFor(() => {
      expect(calls.some((c) => c.url === '/api/task-space/board' && c.method === 'PATCH')).toBe(true);
    });
    const patch = calls.find((c) => c.url === '/api/task-space/board' && c.method === 'PATCH')!;
    expect(patch.body).toEqual({
      project: '/repo/root',
      expectedRevision: 4,
      conventions: { autonomyMode: 'auto_until_merge_gate' }
    });
    await vi.waitFor(() => {
      expect(invalidate).toHaveBeenCalled();
      expect(notices.some((n) => n.includes('直接放手 · 合入前等我'))).toBe(true);
    });

    // External SSE bump (pulse increments) refreshes autonomy mode
    boardAutonomy = 'plan_then_merge_gate';
    renderWith('role-mgr', '/wt/x', 1, invalidate);
    await vi.waitFor(() => {
      expect(container.querySelector('.autonomyPick')?.textContent).toContain('先报安排 · 合入前等我');
    });
  });
});

describe('C2 static web redlines, CSS responsive rules & manager preset', () => {
  it('enforces zero native select/confirm/alert/prompt, zero transition:all, zero personal paths, and mobile wrap rules', () => {
    const personalPath = new RegExp(`/${'Users'}/${'aitejiu'}`, 'i');
    for (const file of ['../panels/chats/Chat.tsx', '../panels/chats/Composer.tsx', '../shared/workspace.css', '../panels/roles/rolePresets.ts']) {
      const src = readFileSync(join(import.meta.dirname, file), 'utf8');
      expect(src, `${file} native select`).not.toMatch(/<select[\s>]/i);
      expect(src, `${file} native dialog`).not.toMatch(/\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/);
      expect(src, `${file} transition:all`).not.toMatch(/transition\s*:\s*[^;]*\ball\b/i);
      expect(src, `${file} personal path`).not.toMatch(personalPath);
    }

    const css = parse(readFileSync(join(import.meta.dirname, '..', 'shared', 'workspace.css'), 'utf8'));
    const declsFor = (scope: Container, selector: string) => {
      const norm = (s: string) => s.replace(/\s+/g, ' ').replace(/\s*>\s*/g, '>').trim();
      const target = norm(selector);
      const map = new Map<string, string>();
      scope.each((n) => {
        if (n.type !== 'rule' || !n.selectors.some((s) => norm(s) === target)) return;
        n.walkDecls((d) => {
          map.set(d.prop, d.value.trim());
        });
      });
      return map;
    };

    const declsAcross = (scopes: readonly Container[], selector: string) => {
      const merged = new Map<string, string>();
      for (const s of scopes) {
        for (const [k, v] of declsFor(s, selector)) merged.set(k, v);
      }
      return merged;
    };

    const container600: AtRule[] = [];
    const media600: AtRule[] = [];
    const media760: AtRule[] = [];
    css.walkAtRules('container', (r) => {
      if (r.params.replace(/\s+/g, '') === '(max-width:600px)') container600.push(r);
    });
    css.walkAtRules('media', (r) => {
      const compact = r.params.replace(/\s+/g, '');
      if (compact === '(max-width:600px)') media600.push(r);
      if (compact === '(max-width:760px),(pointer:coarse)') media760.push(r);
    });
    expect(container600.length).toBeGreaterThan(0);
    expect(media600.length).toBeGreaterThan(0);
    expect(media760.length).toBeGreaterThan(0);
    expect(
      declsAcross(container600, '.workspace .toolbar .composeSettings:has(.autonomyPick)').get('flex-wrap')
    ).toBe('wrap');
    expect(declsAcross(media600, '.peerRecallRow').get('flex-wrap')).toBe('wrap');
    expect(declsAcross(media600, '.peerRecallRow .peerPick').get('flex')).toBe('1 1 100%');
    expect(declsAcross(media600, '.peerRecallRow .peerPick').get('min-width')).toBe('0');
    expect(declsAcross(media600, '.peerRecallRow .peerDate').get('margin-left')).toBe('auto');

    // R2-03: verify mobile min-height overrides appear strictly AFTER base rules in CSS cascade
    const lastDeclOrder = (scope: Container, selector: string, prop: string) => {
      const norm = (s: string) => s.replace(/\s+/g, ' ').replace(/\s*>\s*/g, '>').trim();
      const target = norm(selector);
      let found: { offset: number; value: string } | undefined;
      scope.each((n) => {
        if (n.type !== 'rule' || !n.selectors.some((s) => norm(s) === target)) return;
        n.walkDecls(prop, (d) => {
          found = { offset: d.source!.start!.offset, value: d.value.trim() };
        });
      });
      return found;
    };
    const baseReview = lastDeclOrder(css, '.reviewToggle', 'min-height')!;
    const mobReview = media760.map((s) => lastDeclOrder(s, '.reviewToggle', 'min-height')).filter(Boolean).at(-1)!;
    expect(baseReview.value).toBe('30px');
    expect(mobReview.value).toBe('40px');
    expect(mobReview.offset).toBeGreaterThan(baseReview.offset);

    const basePeerBtn = lastDeclOrder(css, '.peerOneBtn', 'min-height')!;
    const mobPeerBtn = media600.map((s) => lastDeclOrder(s, '.peerOneBtn', 'min-height')).filter(Boolean).at(-1)!;
    expect(basePeerBtn.value).toBe('28px');
    expect(mobPeerBtn.value).toBe('36px');
    expect(mobPeerBtn.offset).toBeGreaterThan(basePeerBtn.offset);

    const baseAuto = lastDeclOrder(css, '.workspace .toolbar .autonomyPick', 'min-height')!;
    const mobAuto = container600
      .map((s) => lastDeclOrder(s, '.workspace .toolbar .autonomyPick', 'min-height'))
      .filter(Boolean)
      .at(-1)!;
    expect(baseAuto.value).toBe('28px');
    expect(mobAuto.value).toBe('36px');
    expect(mobAuto.offset).toBeGreaterThan(baseAuto.offset);
    expect(declsAcross(container600, '.workspace .toolbar .autonomyPick').get('padding')).toBe('4px 10px');

    // Reduced-motion block stays at the very end of workspace.css
    const lastNode = css.nodes.filter((n) => n.type !== 'comment').at(-1);
    expect(lastNode?.type).toBe('atrule');
    expect((lastNode as AtRule).name).toBe('media');
    expect((lastNode as AtRule).params.replace(/\s+/g, '')).toBe('(prefers-reduced-motion:reduce)');

    const manager = ROLE_PRESETS.find((p) => p.id === 'manager')!;
    expect(manager.instructions).toContain('1 个子话题 = 1 条 Git 分支');
    expect(manager.instructions).toContain('worktree recall');
    expect(manager.instructions).toContain('worktree archive-branch');
    expect(manager.instructions).toContain('plan_then_merge_gate');
    expect(manager.instructions).toContain('auto_until_merge_gate');
    expect(manager.instructions).toContain('full_local_auto');
    expect(manager.instructions).toContain('git push');
  });
});
