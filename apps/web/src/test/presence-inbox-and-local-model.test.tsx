// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, type AtRule, type Container } from 'postcss';
import { act } from 'react';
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

vi.mock('../panels/task-space/TaskSpace', () => ({
  ProjectNav: () => null,
  TaskSpace: () => null
}));

import { Composer } from '../panels/chats/Composer';
import { ctx } from '../shared/core';
import { ROLE_PRESETS } from '../panels/roles/rolePresets';

interface FetchCall {
  readonly url: string;
  readonly method: string;
  readonly body: any;
}

const MANAGER_ROLE = {
  roleId: 'role-mgr',
  name: '项目总管',
  studioAuthority: true,
  permissionMode: 'full-access',
  runtimeConfigId: 'rc1',
  resources: []
};

const CODER_ROLE = {
  roleId: 'role-coder',
  name: '全栈开发',
  studioAuthority: false,
  permissionMode: 'full-access',
  runtimeConfigId: 'rc1',
  resources: []
};

const MODELS = [
  { providerId: 'openai', modelId: 'gpt-5', displayName: 'GPT-5 (OpenAI)', efforts: ['low', 'high'] },
  { providerId: 'azure', modelId: 'gpt-5', displayName: 'GPT-5 (Azure)', efforts: ['minimal', 'medium', 'max'] },
  { providerId: 'google', modelId: 'gemini-4', displayName: 'Gemini 4', efforts: ['medium', 'xhigh'] }
];

let container: HTMLDivElement;
let root: Root;
let calls: FetchCall[];
let notices: string[];
let noticeHandler: (event: Event) => void;

function makeApp(overrides: Record<string, any> = {}) {
  const hasCurrent = 'current' in overrides;
  const { current, ...rest } = overrides;
  return {
    chats: [],
    roles: [MANAGER_ROLE, CODER_ROLE],
    configs: [
      {
        runtimeConfigId: 'rc1',
        runtimeId: 'rt1',
        model: { providerId: 'openai', modelId: 'gpt-5' }
      }
    ],
    rt: [{ runtimeId: 'rt1', capabilities: { permissionModes: { constraints: { defaultMode: 'full-access', supportedModes: ['full-access', 'plan'] } } } }],
    res: [],
    work: {},
    seed: {},
    unread: [],
    running: '',
    pulse: 0,
    refresh: vi.fn(async () => undefined),
    go: vi.fn(),
    fresh: vi.fn(),
    invalidate: vi.fn(),
    pop: vi.fn(),
    close: vi.fn(),
    setUnread: vi.fn(),
    ...rest,
    current: hasCurrent
      ? current
      : {
          chatId: 'c1',
          title: 'Manager Chat',
          roleId: 'role-mgr',
          revision: 1,
          status: 'active',
          queuePaused: false,
          settings: {}
        }
  };
}

function stubFetch(
  handler?: (url: string, method: string, body: any) => Response | Promise<Response> | { status?: number; body: any } | undefined
) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, body });
      const result = await handler?.(url, method, body);
      if (result instanceof Response) return result;
      if (result) {
        return new Response(JSON.stringify(result.body), {
          status: result.status ?? 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (url.includes('/auth-status')) {
        return new Response(JSON.stringify({ data: { models: MODELS } }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    })
  );
}

function renderComposer(options: {
  app?: any;
  draft?: string;
  write?: (next: string) => void;
  reload?: () => void;
  dir?: string;
  key?: string;
} = {}) {
  const app = options.app ?? makeApp();
  const write = options.write ?? vi.fn();
  const reload = options.reload ?? vi.fn();
  act(() => {
    flushSync(() => {
      root.render(
        <ctx.Provider value={app}>
          <Composer
            key={options.key}
            data={{ inputs: [], records: [] }}
            draft={options.draft ?? ''}
            write={write}
            editDir={vi.fn()}
            attach={[]}
            setAttach={vi.fn()}
            dir={options.dir ?? '/repo/project'}
            reload={reload}
            bottom={false}
            jump={vi.fn()}
          />
        </ctx.Provider>
      );
    });
  });
  return { app, write, reload };
}

async function flushMicrotasks(turns = 8) {
  await act(async () => {
    for (let i = 0; i < turns; i += 1) {
      await Promise.resolve();
    }
  });
}

function clickEl(el: HTMLElement) {
  act(() => {
    flushSync(() => el.click());
  });
}

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  sessionStorage.clear();
  localStorage.clear();
  calls = [];
  notices = [];
  noticeHandler = (event: Event) => notices.push(String((event as CustomEvent).detail));
  window.addEventListener('notice', noticeHandler);
  Element.prototype.scrollIntoView = vi.fn();
  stubFetch();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  window.removeEventListener('notice', noticeHandler);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  act(() => {
    flushSync(() => root.unmount());
  });
  delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  container.remove();
});

describe('D2 human presence heartbeat & draft hold', () => {
  it('stays inactive for non-manager chats, sub-chats, and unsaved new chats', async () => {
    renderComposer({
      key: 'coder',
      draft: 'hello',
      app: makeApp({ current: { chatId: 'c-coder', roleId: 'role-coder', revision: 1, status: 'active', settings: {} } })
    });
    renderComposer({
      key: 'sub',
      draft: 'hello',
      app: makeApp({ current: { chatId: 'c-sub', parentChatId: 'c-parent', roleId: 'role-mgr', revision: 1, status: 'active', settings: {} } })
    });
    renderComposer({
      key: 'new',
      draft: 'hello',
      app: makeApp({ current: null, seed: { roleId: 'role-mgr' } })
    });
    await flushMicrotasks();

    expect(calls.filter((c) => c.url.includes('/api/cli/orchestration/'))).toHaveLength(0);
    expect(notices).toHaveLength(0);
  });

  it('sends typing heartbeat every 8s on non-empty draft, sends idle once when cleared, and cleans up timers', async () => {
    vi.useFakeTimers();
    const presenceCalls = () => calls.filter((c) => c.url === '/api/cli/orchestration/presence');
    const app = makeApp();

    // Empty / whitespace-only -> no presence call
    renderComposer({ app, draft: '' });
    renderComposer({ app, draft: '   ' });
    expect(presenceCalls()).toHaveLength(0);

    // Transition to non-empty -> immediate typing POST
    renderComposer({ app, draft: 'h' });
    expect(presenceCalls()).toEqual([
      { url: '/api/cli/orchestration/presence', method: 'POST', body: { chatId: 'c1', active: true, reason: 'typing' } }
    ]);

    // Continued editing while non-empty -> no duplicate immediate POST
    renderComposer({ app, draft: 'hello manager' });
    expect(presenceCalls()).toHaveLength(1);

    // Heartbeat cadence is 8_000ms
    vi.advanceTimersByTime(7_999);
    expect(presenceCalls()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(presenceCalls()).toHaveLength(2);
    vi.advanceTimersByTime(8_000);
    expect(presenceCalls()).toHaveLength(3);

    // Clear back to whitespace-only -> single idle POST and timer stopped
    renderComposer({ app, draft: '  ' });
    expect(presenceCalls()).toHaveLength(4);
    expect(presenceCalls().at(-1)?.body).toEqual({ chatId: 'c1', active: false, reason: 'idle' });
    renderComposer({ app, draft: '' });
    vi.advanceTimersByTime(24_000);
    expect(presenceCalls()).toHaveLength(4);

    // Chat switch cleans up timer without emitting spurious idle for new chat
    renderComposer({ app, draft: 'draft on c1' });
    expect(presenceCalls()).toHaveLength(5);
    const appC2 = makeApp({
      current: { chatId: 'c2', roleId: 'role-mgr', revision: 1, status: 'active', settings: {} }
    });
    renderComposer({ app: appC2, draft: '' });
    vi.advanceTimersByTime(16_000);
    expect(presenceCalls()).toHaveLength(5);

    // Unmount cleans up timer
    renderComposer({ app: appC2, draft: 'draft on c2' });
    expect(presenceCalls()).toHaveLength(6);
    act(() => {
      flushSync(() => root.unmount());
    });
    vi.advanceTimersByTime(16_000);
    expect(presenceCalls()).toHaveLength(6);
    root = createRoot(container);
  });

  it('skips idle when draft is cleared via successful send(), and still sends idle on later manual clear', async () => {
    vi.useFakeTimers();
    const presenceCalls = () => calls.filter((c) => c.url === '/api/cli/orchestration/presence');
    let failInput = false;
    stubFetch((url, method) => {
      if (url === '/api/chats/c1/inputs' && method === 'POST') {
        if (failInput) return { status: 500, body: { message: 'boom' } };
        return { status: 200, body: { data: { inputId: 'in-1' } } };
      }
      return undefined;
    });

    const app = makeApp();
    let currentDraft = 'ship it';
    const rerender = () =>
      renderComposer({
        app,
        draft: currentDraft,
        write: (next) => {
          currentDraft = next;
          rerender();
        }
      });

    rerender();
    expect(presenceCalls()).toHaveLength(1);
    expect(presenceCalls()[0].body).toEqual({ chatId: 'c1', active: true, reason: 'typing' });

    const sendBtn = container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!;
    clickEl(sendBtn);
    await flushMicrotasks(12);

    expect(currentDraft).toBe('');
    expect(presenceCalls()).toHaveLength(1);
    vi.advanceTimersByTime(16_000);
    expect(presenceCalls()).toHaveLength(1);

    // Next failed send keeps draft; clearing manually afterward emits idle once
    failInput = true;
    currentDraft = 'will fail';
    rerender();
    expect(presenceCalls()).toHaveLength(2);
    clickEl(container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!);
    await flushMicrotasks(12);
    expect(currentDraft).toBe('will fail');
    expect(presenceCalls()).toHaveLength(2);

    currentDraft = '';
    rerender();
    expect(presenceCalls()).toHaveLength(3);
    expect(presenceCalls().at(-1)?.body).toEqual({ chatId: 'c1', active: false, reason: 'idle' });
  });

  it('silently ignores 404 and network errors on background presence and inbox calls', async () => {
    stubFetch((url) => {
      if (url.includes('/api/cli/orchestration/presence')) {
        return Promise.reject(new Error('offline'));
      }
      if (url.includes('/api/cli/orchestration/inbox')) {
        return { status: 404, body: { error: 'not_found' } };
      }
      return undefined;
    });

    renderComposer({ draft: 'typing offline' });
    await flushMicrotasks(10);

    expect(container.querySelector('.inboxHoldBar')).toBeNull();
    expect(notices).toHaveLength(0);
  });
});

describe('D2 calm parked inbox banner & flush', () => {
  it('supports wrapped/unwrapped DTOs, reloads on pulse, polls every 4s while active, and flushes on click', async () => {
    vi.useFakeTimers();
    let inboxPayload: any = {
      ok: true,
      data: {
        chatId: 'c/1?a=b',
        parkedCount: 2,
        pendingItems: [],
        humanHoldActive: true,
        holdExpiresAt: null,
        runningDispatchesCount: 0
      }
    };
    let resolveFlush: (() => void) | undefined;
    stubFetch((url, method) => {
      if (url.startsWith('/api/cli/orchestration/inbox?')) {
        return { status: 200, body: inboxPayload };
      }
      if (url === '/api/cli/orchestration/inbox/flush' && method === 'POST') {
        return new Promise<Response>((resolve) => {
          resolveFlush = () => {
            inboxPayload = {
              chatId: 'c/1?a=b',
              parkedCount: 0,
              pendingItems: [],
              humanHoldActive: false,
              holdExpiresAt: null,
              runningDispatchesCount: 0
            };
            resolve(new Response(JSON.stringify({ ok: true, data: { flushed: true } }), { status: 200 }));
          };
        });
      }
      return undefined;
    });

    const inboxCalls = () => calls.filter((c) => c.url.startsWith('/api/cli/orchestration/inbox?'));
    const reload = vi.fn();
    const app = makeApp({
      pulse: 0,
      current: { chatId: 'c/1?a=b', roleId: 'role-mgr', revision: 1, status: 'active', settings: {} }
    });
    renderComposer({ app, reload });
    await flushMicrotasks(10);

    expect(inboxCalls()[0].url).toBe('/api/cli/orchestration/inbox?chatId=c%2F1%3Fa%3Db');
    const bar = container.querySelector('.inboxHoldBar');
    expect(bar).not.toBeNull();
    expect(bar!.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    expect(bar!.textContent).toContain('后台信箱有 2 条子任务回执待处理');
    expect(bar!.textContent).toContain('对话保护中，暂未打断当前输入');

    // Pulse update triggers immediate reload; unwrapped DTO with runningDispatchesCount=1 stays polling
    inboxPayload = {
      chatId: 'c/1?a=b',
      parkedCount: 3,
      pendingItems: [],
      humanHoldActive: true,
      holdExpiresAt: null,
      runningDispatchesCount: 1
    };
    renderComposer({ app: { ...app, pulse: 1 }, reload });
    await flushMicrotasks(10);
    expect(inboxCalls()).toHaveLength(2);
    expect(container.querySelector('.inboxHoldBar')?.textContent).toContain('后台信箱有 3 条子任务回执待处理');

    // Quiet 4s refresh while parkedCount > 0 or runningDispatchesCount > 0
    vi.advanceTimersByTime(3_999);
    expect(inboxCalls()).toHaveLength(2);
    vi.advanceTimersByTime(1);
    await flushMicrotasks(10);
    expect(inboxCalls()).toHaveLength(3);

    // Click flush button -> POST flush, refresh inbox, refresh(), reload(), hide banner, stop polling
    const flushBtn = container.querySelector<HTMLButtonElement>('.inboxFlushBtn')!;
    expect(flushBtn.textContent).toBe('立即让总管处理');
    expect(flushBtn.classList.contains('bannerBtn')).toBe(true);
    expect(flushBtn.classList.contains('primaryAction')).toBe(true);
    clickEl(flushBtn);
    expect(flushBtn.disabled).toBe(true);
    expect(calls.find((c) => c.url === '/api/cli/orchestration/inbox/flush' && c.method === 'POST')?.body).toEqual({
      chatId: 'c/1?a=b'
    });

    resolveFlush!();
    await flushMicrotasks(14);
    expect(container.querySelector('.inboxHoldBar')).toBeNull();
    expect(app.refresh).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);

    const callsAfterFlush = inboxCalls().length;
    vi.advanceTimersByTime(12_000);
    expect(inboxCalls()).toHaveLength(callsAfterFlush);
  });

  it('clears stale inbox banner immediately when switching to another chat', async () => {
    stubFetch((url) => {
      if (url === '/api/cli/orchestration/inbox?chatId=c1') {
        return {
          status: 200,
          body: { ok: true, data: { chatId: 'c1', parkedCount: 1, pendingItems: [], humanHoldActive: true, holdExpiresAt: null, runningDispatchesCount: 0 } }
        };
      }
      if (url === '/api/cli/orchestration/inbox?chatId=c2') {
        return new Promise<Response>(() => undefined);
      }
      return undefined;
    });

    renderComposer({ app: makeApp() });
    await flushMicrotasks(10);
    expect(container.querySelector('.inboxHoldBar')).not.toBeNull();

    renderComposer({
      app: makeApp({ current: { chatId: 'c2', roleId: 'role-mgr', revision: 1, status: 'active', settings: {} } })
    });
    expect(container.querySelector('.inboxHoldBar')).toBeNull();
  });

  it('keeps polling quietly while runningDispatchesCount > 0 even when parkedCount is 0', async () => {
    vi.useFakeTimers();
    let payload = { parkedCount: 0, runningDispatchesCount: 1 };
    stubFetch((url) => {
      if (url.startsWith('/api/cli/orchestration/inbox?')) return { status: 200, body: payload };
      return undefined;
    });
    renderComposer({ app: makeApp() });
    await flushMicrotasks(10);
    expect(container.querySelector('.inboxHoldBar')).toBeNull();

    payload = { parkedCount: 1, runningDispatchesCount: 0 };
    vi.advanceTimersByTime(4_000);
    await flushMicrotasks(10);
    expect(container.querySelector('.inboxHoldBar')?.textContent).toContain('后台信箱有 1 条子任务回执待处理');
  });
});

describe('D2 per-chat isolated model & thinking effort switcher', () => {
  it('matches dual-key (providerId, modelId), shows scope header, resets cleanly without null keys, and syncs remote c.settings', async () => {
    const app = makeApp({
      current: {
        chatId: 'c1',
        roleId: 'role-mgr',
        revision: 3,
        status: 'active',
        settings: {
          permissionMode: 'plan',
          model: { providerId: 'azure', modelId: 'gpt-5' },
          thinking: { variant: 'medium' }
        }
      }
    });
    renderComposer({ app });
    await flushMicrotasks(10);

    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="选择模型"]')!;
    expect(trigger.querySelector('.modelOverrideDot')).not.toBeNull();
    expect(trigger.title).toBe('gpt-5 · medium（仅当前对话覆盖，不影响智能体默认设置）');

    // Open model popup -> scope header, reset button, thinking label, and Azure-specific efforts
    clickEl(trigger);
    const popup = document.body.querySelector('.popup')!;
    expect(popup.querySelector('.modelScopeHead')?.textContent).toContain('仅当前对话生效 · 不影响该智能体的其它对话');
    expect(popup.querySelector('.modelEffortLabel')?.textContent).toContain('思考强度');
    expect(popup.querySelector('.modelEffortLabel svg')?.getAttribute('aria-hidden')).toBe('true');

    const buttons = [...popup.querySelectorAll<HTMLButtonElement>('button')];
    const buttonTexts = buttons.map((b) => b.textContent);
    expect(buttonTexts).toEqual(expect.arrayContaining(['默认', 'minimal', 'medium', 'max']));
    expect(buttonTexts).not.toContain('high');
    expect(buttons.find((b) => b.textContent === 'medium')?.getAttribute('aria-pressed')).toBe('true');
    expect(buttons.find((b) => b.textContent === 'GPT-5 (Azure)')?.getAttribute('aria-pressed')).toBe('true');
    expect(buttons.find((b) => b.textContent === 'GPT-5 (OpenAI)')?.getAttribute('aria-pressed')).toBe('false');

    // Reset to agent default -> PUT null, clear override indicator, preserve permissionMode
    const resetBtn = popup.querySelector<HTMLButtonElement>('.modelResetBtn')!;
    expect(resetBtn.textContent).toBe('恢复智能体默认');
    clickEl(resetBtn);
    await flushMicrotasks(10);

    const putCall = calls.find((c) => c.url === '/api/chats/c1/settings' && c.method === 'PUT')!;
    expect(putCall.body).toEqual({ expectedRevision: 3, model: null, thinking: null });
    expect(container.querySelector('.modelOverrideDot')).toBeNull();
    expect(trigger.title).toBe('gpt-5');
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="权限模式"]')?.textContent).toContain('只读规划');

    // Reopen popup -> reset button is hidden and OpenAI efforts now show
    clickEl(trigger);
    const popupAfterReset = document.body.querySelector('.popup')!;
    expect(popupAfterReset.querySelector('.modelResetBtn')).toBeNull();
    expect([...popupAfterReset.querySelectorAll('button')].map((b) => b.textContent)).toContain('high');

    // Remote c.settings live sync (e.g. CLI chat update-settings) updates toolbar immediately
    renderComposer({
      app: makeApp({
        current: {
          chatId: 'c1',
          roleId: 'role-mgr',
          revision: 4,
          status: 'active',
          settings: { model: { providerId: 'google', modelId: 'gemini-4' }, thinking: { variant: 'xhigh' } }
        }
      })
    });
    expect(trigger.querySelector('.modelOverrideDot')).not.toBeNull();
    expect(trigger.textContent).toContain('gemini-4 · xhigh');
    expect(trigger.title).toBe('gemini-4 · xhigh（仅当前对话覆盖，不影响智能体默认设置）');

    // Remote reset to {} clears override cleanly
    renderComposer({
      app: makeApp({
        current: { chatId: 'c1', roleId: 'role-mgr', revision: 5, status: 'active', settings: {} }
      })
    });
    expect(trigger.querySelector('.modelOverrideDot')).toBeNull();
    expect(trigger.textContent).toContain('gpt-5');
  });

  it('preserves local draft model settings on new chat and skips settings PUT after resetting to default', async () => {
    stubFetch((url, method) => {
      if (url === '/api/chats' && method === 'POST') {
        return { status: 200, body: { data: { chatId: 'c-new', revision: 1 } } };
      }
      if (url === '/api/chats/c-new/inputs' && method === 'POST') {
        return { status: 200, body: { data: { inputId: 'in-new' } } };
      }
      return undefined;
    });

    const newApp = makeApp({ current: null, seed: { roleId: 'role-mgr' } });
    renderComposer({ app: newApp, draft: 'hello' });
    await flushMicrotasks(10);

    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="选择模型"]')!;
    clickEl(trigger);
    const geminiBtn = [...document.body.querySelectorAll<HTMLButtonElement>('.popup button')].find(
      (b) => b.textContent === 'Gemini 4'
    )!;
    clickEl(geminiBtn);
    await flushMicrotasks(6);

    // Rerendering unsaved chat with updated draft preserves local override
    renderComposer({ app: makeApp({ current: null, seed: { roleId: 'role-mgr' } }), draft: 'hello world' });
    expect(trigger.querySelector('.modelOverrideDot')).not.toBeNull();
    expect(trigger.textContent).toContain('gemini-4');

    // Reset deletes model/thinking keys so send() does not emit PUT /settings
    clickEl(trigger);
    clickEl(document.body.querySelector<HTMLButtonElement>('.modelResetBtn')!);
    await flushMicrotasks(6);
    expect(trigger.querySelector('.modelOverrideDot')).toBeNull();

    clickEl(container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!);
    await flushMicrotasks(12);
    expect(calls.some((c) => c.url === '/api/chats/c-new/settings')).toBe(false);
  });

  it('shows override dot for thinking-only override and falls back to modelId when providerId is omitted or unmatched', async () => {
    renderComposer({
      app: makeApp({
        configs: [{ runtimeConfigId: 'rc1', runtimeId: 'rt1', model: { providerId: 'unknown', modelId: 'gpt-5' } }],
        current: {
          chatId: 'c1',
          roleId: 'role-mgr',
          revision: 1,
          status: 'active',
          settings: { thinking: { variant: 'high' } }
        }
      })
    });
    await flushMicrotasks(10);

    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="选择模型"]')!;
    expect(trigger.querySelector('.modelOverrideDot')).not.toBeNull();
    expect(trigger.title).toBe('gpt-5 · high（仅当前对话覆盖，不影响智能体默认设置）');
    clickEl(trigger);
    const popup = document.body.querySelector('.popup')!;
    expect(popup.querySelector('.modelResetBtn')).not.toBeNull();
    // Fallback to first matching modelId (OpenAI) when providerId is unknown
    expect(
      [...popup.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'GPT-5 (OpenAI)')?.getAttribute('aria-pressed')
    ).toBe('true');
  });
});

describe('D2 manager preset, CSS cascade safety & web static redlines', () => {
  it('documents Option A Main-Branch Coordinator mode while preserving all existing manager preset phrases', () => {
    expect(ROLE_PRESETS).toHaveLength(6);
    const manager = ROLE_PRESETS.find((p) => p.id === 'manager')!;
    expect(manager.studioAuthority).toBe(true);
    for (const phrase of [
      'main',
      'docs/**',
      '$SIDERA_CLI',
      'sidera dispatch start --branch feat/<subtopic> --allow-paths "<globs>" --auto-review code',
      'scope_exceeded',
      'dispatch reply --add-allow-paths',
      '1 个子话题 = 1 条 Git 分支',
      'worktree recall',
      'worktree archive-branch',
      'plan_then_merge_gate',
      'auto_until_merge_gate',
      'full_local_auto',
      'git push',
      'isolated_no_merge',
      '<sidera_dispatch_wakeup>'
    ]) {
      expect(manager.instructions).toContain(phrase);
    }
  });

  it('places base CSS rules before 600px mobile blocks, keeps reduced-motion last, and passes static redlines', () => {
    const personalPath = new RegExp(`/${'Users'}/${'aitejiu'}`, 'i');
    for (const file of ['../panels/chats/Composer.tsx', '../panels/roles/rolePresets.ts', '../shared/workspace.css', 'presence-inbox-and-local-model.test.tsx']) {
      const src = readFileSync(join(import.meta.dirname, file), 'utf8');
      expect(src, `${file} forbidden tag`).not.toMatch(/<select[\s>]/i);
      expect(src, `${file} forbidden dialog`).not.toMatch(/\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/);
      expect(src, `${file} forbidden transition`).not.toMatch(/transition\s*:\s*[^;]*\ball\b/i);
      expect(src, `${file} personal path`).not.toMatch(personalPath);
    }

    const css = parse(readFileSync(join(import.meta.dirname, '..', 'shared', 'workspace.css'), 'utf8'));
    const norm = (s: string) => s.replace(/\s+/g, ' ').replace(/\s*>\s*/g, '>').trim();
    const ruleOffset = (scope: Container, selector: string) => {
      const target = norm(selector);
      let offset = -1;
      scope.each((node) => {
        if (node.type === 'rule' && node.selectors.some((s) => norm(s) === target)) {
          offset = Math.max(offset, node.source!.start!.offset);
        }
      });
      return offset;
    };
    const declsFor = (scope: Container, selector: string) => {
      const target = norm(selector);
      const map = new Map<string, string>();
      scope.each((node) => {
        if (node.type !== 'rule' || !node.selectors.some((s) => norm(s) === target)) return;
        node.walkDecls((d) => {
          map.set(d.prop, d.value.trim());
        });
      });
      return map;
    };

    const container600: AtRule[] = [];
    const media600: AtRule[] = [];
    css.walkAtRules('container', (r) => {
      if (r.params.replace(/\s+/g, '') === '(max-width:600px)') container600.push(r);
    });
    css.walkAtRules('media', (r) => {
      if (r.params.replace(/\s+/g, '') === '(max-width:600px)') media600.push(r);
    });
    const firstMobileOffset = Math.min(
      ...container600.map((r) => r.source!.start!.offset),
      ...media600.map((r) => r.source!.start!.offset)
    );

    for (const selector of ['.inboxHoldBar', '.inboxFlushBtn', '.modelScopeHead', '.modelResetBtn', '.modelOverrideDot']) {
      const offset = ruleOffset(css, selector);
      expect(offset, `${selector} exists`).toBeGreaterThanOrEqual(0);
      expect(offset, `${selector} before 600px mobile rules`).toBeLessThan(firstMobileOffset);
    }

    expect(declsFor(css, '.inboxFlushBtn:focus-visible').get('outline-offset')).toBe('2px');
    expect(declsFor(css, '.modelResetBtn:focus-visible').get('outline-offset')).toBe('2px');
    expect(declsFor(css, '.dark .bannerBtn.primaryAction').get('color')).toBe('var(--paper)');
    expect(declsFor(container600[0], '.workspace .inboxFlushBtn').get('min-height')).toBe('36px');
    expect(declsFor(media600[0], '.modelScopeHead').get('flex-wrap')).toBe('wrap');
    expect(declsFor(media600[0], '.modelResetBtn').get('min-height')).toBe('36px');

    const lastNode = css.nodes.filter((n) => n.type !== 'comment').at(-1);
    expect(lastNode?.type).toBe('atrule');
    expect((lastNode as AtRule).name).toBe('media');
    expect((lastNode as AtRule).params.replace(/\s+/g, '')).toBe('(prefers-reduced-motion:reduce)');
  });
});
