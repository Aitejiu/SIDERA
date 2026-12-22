// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, type AtRule, type Container } from 'postcss';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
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

vi.mock('../panels/task-space/TaskSpace', () => ({
  ProjectNav: () => null,
  TaskSpace: () => null
}));

import { ctx } from '../shared/core';
import { Composer } from '../panels/chats/Composer';
import { actions, syncDirGit, topics } from '../panels/chats/Chat';

interface FetchCall {
  readonly url: string;
  readonly method: string;
  readonly body: any;
}

let container: HTMLDivElement;
let root: Root;
let calls: FetchCall[];

function makeApp(overrides: Record<string, any> = {}) {
  const { current: currentOverrides, ...restOverrides } = overrides;
  const role = { roleId: 'r1', name: 'Antigravity', runtimeConfigId: 'rc1', resources: [] };
  const cfg = {
    runtimeConfigId: 'rc1',
    runtimeId: 'rt1',
    model: { providerId: 'google', modelId: 'gemini-4-carbon', variant: 'high' }
  };
  const rt = { runtimeId: 'rt1', capabilities: { permissionModes: { constraints: {} } } };
  return {
    chats: [],
    work: {},
    roles: [role],
    rt: [rt],
    res: [],
    configs: [cfg],
    seed: {},
    unread: [],
    running: '',
    refresh: vi.fn(async () => undefined),
    go: vi.fn(),
    fresh: vi.fn(),
    pop: vi.fn(),
    close: vi.fn(),
    setUnread: vi.fn(),
    ...restOverrides,
    current: {
      chatId: 'c1',
      title: 'Test Chat',
      roleId: 'r1',
      revision: 1,
      status: 'active',
      queuePaused: false,
      settings: {},
      ...currentOverrides
    }
  };
}

function renderComposer(appValue: any, data: { inputs: any[]; records: any[] }, reload = vi.fn()) {
  flushSync(() => {
    root.render(
      <ctx.Provider value={appValue}>
        <Composer
          data={data}
          draft=""
          write={vi.fn()}
          editDir={vi.fn()}
          attach={[]}
          setAttach={vi.fn()}
          dir="/repo/project"
          reload={reload}
          bottom={false}
          jump={vi.fn()}
        />
      </ctx.Provider>
    );
  });
  return { reload };
}

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, body });
      return new Response(JSON.stringify({ data: { models: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    })
  );
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  flushSync(() => root.unmount());
  container.remove();
});

describe('Composer preparing stop, stall banner & recovery bar', () => {
  it('shows Stop button and preparing phase label and posts /stop when preparing', async () => {
    vi.useFakeTimers();
    const baseTime = Date.parse('2026-12-15T00:00:00.000Z');
    vi.setSystemTime(baseTime + 3_000);
    const appValue = makeApp();
    renderComposer(appValue, {
      inputs: [
        {
          inputId: 'i1',
          kind: 'message',
          status: 'preparing',
          text: 'hello',
          queueOrder: 1,
          createdAt: new Date(baseTime).toISOString(),
          updatedAt: new Date(baseTime).toISOString()
        }
      ],
      records: []
    });

    const banner = container.querySelector('[role="status"]');
    expect(banner?.textContent).toContain('正在启动运行环境…');
    expect(banner?.textContent).toContain('3s');

    const stopBtn = container.querySelector<HTMLButtonElement>('button[aria-label="停止执行"]');
    expect(stopBtn).not.toBeNull();
    flushSync(() => stopBtn!.click());
    await vi.waitFor(() => {
      expect(calls.some((c) => c.url === '/api/chats/c1/stop' && c.method === 'POST')).toBe(true);
    });
    const stopCall = calls.find((c) => c.url === '/api/chats/c1/stop')!;
    expect(typeof stopCall.body.operationId).toBe('string');
  });

  it('shows stall warning banner and inline stop button after 20s without activity', () => {
    vi.useFakeTimers();
    const baseTime = Date.parse('2026-12-15T00:00:00.000Z');
    vi.setSystemTime(baseTime);
    const appValue = makeApp();
    renderComposer(appValue, {
      inputs: [
        {
          inputId: 'i1',
          kind: 'message',
          status: 'preparing',
          text: 'hello',
          queueOrder: 1,
          createdAt: new Date(baseTime).toISOString(),
          updatedAt: new Date(baseTime).toISOString()
        }
      ],
      records: []
    });

    expect(container.querySelector('.runBanner.stalled')).toBeNull();
    flushSync(() => {
      vi.advanceTimersByTime(22_000);
    });
    const stalled = container.querySelector('.runBanner.stalled');
    expect(stalled).not.toBeNull();
    expect(stalled?.textContent).toContain('已等待 22s 无新响应，可能连接缓慢或卡住');
    const inlineStop = Array.from(stalled!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('立即停止')
    );
    expect(inlineStop).toBeDefined();
    expect(inlineStop!.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('shows recovery alert bar with reasonCode, errorMessage, resume and conditional retry buttons', async () => {
    const appValue = makeApp({ current: { queuePaused: true } });
    renderComposer(appValue, {
      inputs: [
        {
          inputId: 'i1',
          kind: 'message',
          status: 'rejected',
          text: 'retry this prompt',
          reasonCode: 'oar_session_open_failed',
          queueOrder: 1
        }
      ],
      records: [
        {
          sequence: 2,
          kind: 'input.rejected',
          data: {
            inputId: 'i1',
            reasonCode: 'oar_session_open_failed',
            errorMessage: 'ACP session/new timed out after 60s.'
          }
        }
      ]
    });

    const alert = container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain('oar_session_open_failed');
    expect(alert?.textContent).toContain('ACP session/new timed out after 60s.');

    const buttons = Array.from(alert!.querySelectorAll('button'));
    const resumeBtn = buttons.find((b) => b.textContent?.includes('恢复队列继续'));
    const retryBtn = buttons.find((b) => b.textContent?.includes('重试上一条'));
    expect(resumeBtn).toBeDefined();
    expect(retryBtn).toBeDefined();
    expect(resumeBtn!.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    expect(retryBtn!.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');

    flushSync(() => resumeBtn!.click());
    await vi.waitFor(() => {
      expect(calls.some((c) => c.url === '/api/chats/c1/resume' && c.method === 'POST')).toBe(true);
      expect(appValue.refresh).toHaveBeenCalled();
      expect(retryBtn!.disabled).toBe(false);
    });

    // When retry is clicked, it resumes (since queuePaused=true in props) and reposts original text
    calls = [];
    flushSync(() => retryBtn!.click());
    await vi.waitFor(() => {
      expect(calls.some((c) => c.url === '/api/chats/c1/inputs' && c.method === 'POST')).toBe(true);
    });
    const inputCall = calls.find((c) => c.url === '/api/chats/c1/inputs')!;
    expect(inputCall.body.text).toBe('retry this prompt');

    // When queue is non-empty, retry button is hidden while resume remains visible
    renderComposer(appValue, {
      inputs: [
        { inputId: 'i1', kind: 'message', status: 'rejected', text: 'first', queueOrder: 1 },
        { inputId: 'i2', kind: 'message', status: 'queued', text: 'second', queueOrder: 2 }
      ],
      records: []
    });
    const alertQueued = container.querySelector('[role="alert"]');
    const queuedButtons = Array.from(alertQueued!.querySelectorAll('button'));
    expect(queuedButtons.some((b) => b.textContent?.includes('恢复队列继续'))).toBe(true);
    expect(queuedButtons.some((b) => b.textContent?.includes('重试上一条'))).toBe(false);
  });

  it('shows 停止运行 context action when chat runState is preparing', () => {
    const appValue = makeApp({
      current: { chatId: 'c1', runState: 'preparing', status: 'active' }
    });
    const menuItems = actions(appValue, appValue.current, vi.fn()).filter(Boolean) as any[];
    expect(menuItems.some((item) => item[1] === '停止运行')).toBe(true);
  });

  it('runs /btw side-question concurrently while a main turn is running, renders answer, copies and dismisses without posting inputs', async () => {
    const appValue = makeApp();
    const data = {
      inputs: [
        {
          inputId: 'i-main',
          kind: 'message',
          status: 'running',
          text: 'main turn in progress',
          queueOrder: 1,
          executionId: 'exec_main',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      records: []
    };
    const sideCalls: Array<{ url: string; method: string; body: any; headers: Record<string, string> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        const headers = Object.fromEntries(
          Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])
        );
        sideCalls.push({ url, method, body, headers });
        if (url === '/api/chats/c1/side-question' && method === 'POST') {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                ok: true,
                question: body?.question,
                answer: '已修改 Composer.tsx 与 Chat.tsx',
                mechanism: 'ephemeral_readonly',
                runtimeId: 'rt1',
                answeredAt: new Date().toISOString()
              }
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ data: { models: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      })
    );
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    });
    function Harness() {
      const [draft, setDraft] = useState('/btw 当前改动了哪些文件？');
      return (
        <ctx.Provider value={appValue}>
          <Composer
            data={data}
            draft={draft}
            write={setDraft}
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
    }
    flushSync(() => root.render(<Harness />));
    expect(container.querySelector('.runBanner')).not.toBeNull();
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(textarea.value).toBe('/btw 当前改动了哪些文件？');
    flushSync(() =>
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      )
    );
    await vi.waitFor(() => {
      expect(container.querySelector('.btwBar')?.textContent).toContain(
        '已修改 Composer.tsx 与 Chat.tsx'
      );
    });
    const btwBar = container.querySelector('.btwBar')!;
    expect(btwBar.textContent).toContain('当前改动了哪些文件？');
    expect(textarea.value).toBe('');
    const sideCall = sideCalls.find((call) => call.url === '/api/chats/c1/side-question');
    expect(sideCall).toMatchObject({
      method: 'POST',
      body: { question: '当前改动了哪些文件？' }
    });
    expect(sideCall?.headers['x-sidera-client']).toBe('ui');
    expect(sideCalls.some((call) => call.url === '/api/chats/c1/inputs')).toBe(false);

    const copyBtn = Array.from(btwBar.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('复制')
    )!;
    flushSync(() => copyBtn.click());
    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('已修改 Composer.tsx 与 Chat.tsx');
    });
    const closeBtn = btwBar.querySelector<HTMLButtonElement>('button[aria-label="关闭旁路快问"]')!;
    flushSync(() => closeBtn.click());
    expect(container.querySelector('.btwBar')).toBeNull();
  });

  it('enforces dark primary contrast, hover specificity, outer focus ring, tabular-nums, AA elapsed color, and mobile wrap/touch styles via PostCSS AST', () => {
    const normalizeSelector = (sel: string) =>
      sel.replace(/\s+/g, ' ').replace(/\s*>\s*/g, '>').trim();
    const declsFor = (scope: Container, targetSelector: string) => {
      const target = normalizeSelector(targetSelector);
      const decls = new Map<string, string>();
      scope.each((node) => {
        if (node.type !== 'rule') return;
        if (!node.selectors.some((sel) => normalizeSelector(sel) === target)) return;
        node.walkDecls((decl) => {
          decls.set(decl.prop, decl.value.trim());
        });
      });
      return decls;
    };

    const rootAst = parse(readFileSync(join(import.meta.dirname, '..', 'shared', 'workspace.css'), 'utf8'));
    expect(declsFor(rootAst, '.dark .bannerBtn.primaryAction').get('color')).toBe('var(--paper)');
    expect(declsFor(rootAst, '.bannerBtn.primaryAction:focus-visible').get('outline-offset')).toBe(
      '2px'
    );
    expect(declsFor(rootAst, '.runBanner').get('font-variant-numeric')).toBe('tabular-nums');
    expect(declsFor(rootAst, '.runBanner .elapsed').get('color')).toBe('var(--sub)');

    const primaryHover = declsFor(rootAst, '.bannerBtn.primaryAction:hover:not(:disabled)');
    expect(primaryHover.get('background')).toBe('var(--accent)');
    expect(primaryHover.get('border-color')).toBe('var(--accent)');
    expect(primaryHover.get('color')).toBe('#fff');
    expect(primaryHover.get('filter')).toBe('brightness(.94)');

    expect(
      declsFor(rootAst, '.dark .bannerBtn.primaryAction:hover:not(:disabled)').get('color')
    ).toBe('var(--paper)');
    expect(declsFor(rootAst, '.bannerBtn.stopNow:hover:not(:disabled)').get('color')).toBe(
      'var(--bad)'
    );

    let mobileContainer: AtRule | undefined;
    rootAst.walkAtRules('container', (atRule) => {
      if (atRule.params.replace(/\s+/g, '') === '(max-width:600px)') {
        mobileContainer = atRule;
      }
    });
    expect(mobileContainer).toBeDefined();
    expect(declsFor(mobileContainer!, '.workspace .runBanner.stalled>.cut').get('white-space')).toBe(
      'normal'
    );
    const mobileBtn = declsFor(mobileContainer!, '.workspace .bannerBtn');
    expect(mobileBtn.get('min-height')).toBe('32px');
    expect(mobileBtn.get('padding')).toBe('4px 10px');
  });
});

describe('Chat linked worktree git grouping cache', () => {
  it('resolves repoRoot and branch synchronously on frame 0 from sessionStorage before /workspace finishes', () => {
    const wtDir = '/workspace/wt/feat-cache';
    const chat = { chatId: 'c-wt', directory: wtDir, status: 'active' };

    // Before cache is populated and before /workspace loads
    const cold = topics({ work: {} }, chat);
    expect(cold.main).toBe('feat-cache');
    expect(cold.path).toBe(wtDir);

    // Sync from resolved /workspace payload
    syncDirGit(wtDir, {
      workspaceDirectory: wtDir,
      git: { branch: 'feat/cache', repoRoot: '/workspace/sidera', isWorktree: true }
    });
    expect(sessionStorage.getItem('astra:dir-git:' + wtDir)).not.toBeNull();

    // After reload: app.work is empty again, yet topics() resolves repoRoot synchronously
    const warm = topics({ work: {} }, chat);
    expect(warm.main).toBe('sidera');
    expect(warm.path).toBe('/workspace/sidera');
    expect(warm.branch).toBe('feat/cache');
    expect(warm.linked).toBe(true);

    // Once /workspace loads with git: null (non-git dir), stale cache is ignored and cleared
    const nonGit = topics({ work: { 'c-wt': { workspaceDirectory: wtDir, git: null } } }, chat);
    expect(nonGit.path).toBe(wtDir);
    syncDirGit(wtDir, { workspaceDirectory: wtDir, git: null });
    expect(sessionStorage.getItem('astra:dir-git:' + wtDir)).toBeNull();
  });
});
