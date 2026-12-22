// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { ctx } from '../shared/core';
import { ROLE_PRESETS } from '../panels/roles/rolePresets';
import { Editor } from '../panels/roles/RoleEditor';
import { Studio } from '../shell/StudioRouter';
import { roleBody } from '../shared/studio-primitives';
import { DispatchWakeupCard, parseDispatchWakeup } from '../panels/chats/DispatchWakeupCard';
import { ContextHost } from '../shared/ContextMenu';
import { Stream } from '../panels/chats/Stream';

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation(() => ({
      matches: true,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn()
    }))
  });
  Object.defineProperty(window, 'innerWidth', { writable: true, value: 1440 });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const sampleWakeupXml = [
  '<sidera_dispatch_wakeup parent_chat_id="11111111-1111-4111-8111-111111111111" event_count="3" still_running="1">',
  '[1] [DONE · auto_readonly_turn] · dsp_0123456789abcdef — 代码审查 B3 (branch: feat/b3)',
  '    Summary: 全部契约检查通过，未发现阻断问题。',
  '    补充：已核对权限与并发锁边界，' + 'x'.repeat(180),
  '    Worktree: /tmp/wt-review-b3',
  '    Inspect: "$SIDERA_CLI" dispatch read dsp_0123456789abcdef --json',
  '',
  '[2] WAITING_ANSWER · dsp_abcdef0123456789 (questionId: q_1234567890abcdef) — 导出报表 (branch: feat/export)',
  '    Question: 空结果集是否保留 CSV 表头？',
  '    Reply: "$SIDERA_CLI" dispatch reply --id q_1234567890abcdef --body "<your answer>" --json',
  '',
  '[3] ESCALATED · dsp_fedcba9876543210 — 性能压测 (branch: feat/perf)',
  '    Escalation: worker_exited_without_callback',
  '    Worktree: /tmp/wt-perf',
  '</sidera_dispatch_wakeup>'
].join('\n');

describe('B3 Manager authority UI & rolePresets', () => {
  it('enables studioAuthority only on manager preset and documents Studio CLI commands', () => {
    const manager = ROLE_PRESETS.find((p) => p.id === 'manager')!;
    expect(manager.studioAuthority).toBe(true);
    expect(manager.instructions).toContain('studio role list');
    expect(manager.instructions).toContain('studio runtimes list');
    expect(manager.instructions).toContain('studio runtimes models');
    expect(manager.instructions).toContain('studio skill list');
    expect(manager.instructions).toContain('studio mcp list');

    for (const preset of ROLE_PRESETS.filter((p) => p.id !== 'manager')) {
      expect(preset.studioAuthority, preset.id).toBe(false);
    }
  });

  it('includes studioAuthority in roleBody, toggles via preset/checkbox, shows badge in header, and renders isolation hint in Skills/MCP tabs', async () => {
    expect(roleBody({ name: 'Mgr', studioAuthority: true, extra: 1 })).toEqual({
      name: 'Mgr',
      studioAuthority: true
    });

    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('auth-status')) {
        return { ok: true, json: async () => ({ data: { models: [{ providerId: 'codex', modelId: 'm1', isDefault: true }] } }) };
      }
      if (url.endsWith('/api/roles') && init?.method === 'POST') {
        return { ok: true, json: async () => ({ data: { roleId: 'role-new', ...JSON.parse(String(init.body)) } }) };
      }
      return { ok: true, json: async () => ({ data: {} }) };
    });
    vi.stubGlobal('fetch', fetchMock);

    const baseApp = {
      section: 'roles',
      key: 'role-mgr',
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
          runtimeId: 'rt-1',
          kind: 'codex',
          version: '1.0',
          brand: { name: 'Codex' },
          capabilities: {
            permissionModes: {
              status: 'supported',
              constraints: { supportedModes: ['full-access', 'plan'] }
            }
          }
        }
      ],
      configs: [
        { runtimeConfigId: 'rc-1', runtimeId: 'rt-1', authSource: 'native_current', credentialIds: [], model: { providerId: 'codex', modelId: 'm1' } }
      ],
      roles: [
        {
          roleId: 'role-mgr',
          name: '项目总管',
          description: '',
          instructions: '',
          revision: 1,
          archived: false,
          runtimeConfigId: 'rc-1',
          studioAuthority: true,
          resources: [],
          runnable: true,
          missing: []
        }
      ],
      res: [
        { resourceId: 'sk-1', kind: 'skill', name: 'lint-check', description: 'Run lint', revision: 1, archived: false, configuration: {} },
        { resourceId: 'mcp-1', kind: 'mcp', name: 'github-mcp', description: 'GitHub', revision: 1, archived: false, configuration: {} }
      ]
    };

    // 1. Existing Manager role detail shows `总管权限` badge & isolation hints
    flushSync(() => {
      root.render(
        <ctx.Provider value={baseApp}>
          <Studio />
        </ctx.Provider>
      );
    });
    expect(container.textContent).toContain('总管权限');
    const shieldSvg = container.querySelector<SVGElement>('.heading h1 .subtopicChip svg');
    expect(shieldSvg).not.toBeNull();
    expect(shieldSvg!.style.width).toBe('13px');
    expect(shieldSvg!.style.height).toBe('13px');

    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox.checked).toBe(true);
    expect(container.textContent).toContain('允许管理工作台与编排角色（Manager 全权限）');

    const tabButtons = [...container.querySelectorAll<HTMLButtonElement>('.tabs button')];
    const skillTab = tabButtons.find((b) => b.textContent?.startsWith('技能'))!;
    flushSync(() => skillTab.click());
    expect(container.textContent).toContain('按需隔离挂载：智能体运行时仅可见已启用项');
    expect(container.textContent).toContain('lint-check');

    const mcpTab = tabButtons.find((b) => b.textContent?.startsWith('MCP'))!;
    flushSync(() => mcpTab.click());
    expect(container.textContent).toContain('按需隔离挂载：智能体运行时仅可见已启用项');
    expect(container.textContent).toContain('github-mcp');

    // 2. New role modal: clicking Manager preset enables toggle; saving sends studioAuthority: true
    flushSync(() => {
      root.render(
        <ctx.Provider value={baseApp}>
          <Editor />
        </ctx.Provider>
      );
    });
    const modal = document.body.querySelector('.modal')!;
    const mgrPresetBtn = [...modal.querySelectorAll<HTMLButtonElement>('.rolePresetBtn')].find((b) =>
      b.textContent?.includes('项目总管')
    )!;
    const coderPresetBtn = [...modal.querySelectorAll<HTMLButtonElement>('.rolePresetBtn')].find((b) =>
      b.textContent?.includes('全栈开发')
    )!;
    const modalCheckbox = modal.querySelector<HTMLInputElement>('input[type="checkbox"]')!;

    expect(modalCheckbox.checked).toBe(false);
    flushSync(() => mgrPresetBtn.click());
    expect(modalCheckbox.checked).toBe(true);
    flushSync(() => coderPresetBtn.click());
    expect(modalCheckbox.checked).toBe(false);
    flushSync(() => modalCheckbox.click());
    expect(modalCheckbox.checked).toBe(true);

    const saveBtn = [...modal.querySelectorAll<HTMLButtonElement>('button.primary')][0]!;
    flushSync(() => saveBtn.click());
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/roles',
        expect.objectContaining({ method: 'POST' })
      );
    });
    const rolePost = fetchMock.mock.calls.find(
      ([url, init]) => url === '/api/roles' && (init as RequestInit)?.method === 'POST'
    )!;
    expect(JSON.parse(String((rolePost[1] as RequestInit).body)).studioAuthority).toBe(true);
  });
});

describe('B3 DispatchWakeupCard & Stream rejected visibility', () => {
  it('parses <sidera_dispatch_wakeup> envelopes cleanly including auto_readonly_turn and multiline summaries', () => {
    const parsed = parseDispatchWakeup(sampleWakeupXml)!;
    expect(parsed).not.toBeNull();
    expect(parsed.parentChatId).toBe('11111111-1111-4111-8111-111111111111');
    expect(parsed.eventCount).toBe(3);
    expect(parsed.stillRunning).toBe(1);
    expect(parsed.items).toHaveLength(3);
    expect(parsed.items[0]).toMatchObject({
      status: 'done',
      autoReadonly: true,
      dispatchId: 'dsp_0123456789abcdef',
      title: '代码审查 B3',
      branch: 'feat/b3',
      worktree: '/tmp/wt-review-b3'
    });
    expect(parsed.items[0]!.summary).toContain('全部契约检查通过');
    expect(parsed.items[0]!.summary).toContain('补充：已核对权限');
    expect(parsed.items[1]).toMatchObject({
      status: 'ask',
      questionId: 'q_1234567890abcdef',
      title: '导出报表',
      question: '空结果集是否保留 CSV 表头？'
    });
    expect(parsed.items[2]).toMatchObject({
      status: 'escalated',
      title: '性能压测',
      escalation: 'worker_exited_without_callback'
    });
    expect(parseDispatchWakeup('普通消息')).toBeNull();
  });

  it('parses and renders V2 JSON <sidera_dispatch_wakeup> receipts and jumps directly to the exact child chatId', () => {
    const v2WakeupXml = [
      '<sidera_dispatch_wakeup>',
      JSON.stringify({
        kind: 'sidera_dispatch_wakeup',
        managerChatId: 'manager-chat-v2',
        count: 1,
        receipts: [
          {
            receiptId: 'rcp_v2_1',
            chatId: 'sess-peer-v2',
            profileId: 'sol-3',
            role: 'sol-3',
            roleKind: 'worker',
            branch: 'feat/v2-lane',
            status: 'completed',
            summary: '实现了 V2 解析与直达跳转',
            commit: 'abcdef1234567890',
            diff: { files: 3, additions: 120, deletions: 0 }
          }
        ]
      }),
      '</sidera_dispatch_wakeup>'
    ].join('\n');

    const parsed = parseDispatchWakeup(v2WakeupXml)!;
    expect(parsed).not.toBeNull();
    expect(parsed.parentChatId).toBe('manager-chat-v2');
    expect(parsed.eventCount).toBe(1);
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0]).toMatchObject({
      index: 1,
      status: 'done',
      autoReadonly: false,
      dispatchId: 'sess-peer-v2',
      title: 'sol-3',
      branch: 'feat/v2-lane'
    });
    expect(parsed.items[0]!.summary).toContain('实现了 V2 解析与直达跳转');
    expect(parsed.items[0]!.summary).toContain('commit abcdef12');
    expect(parsed.items[0]!.summary).toContain('+120 -0');
    expect(parsed.plain).toContain('子任务回调 · 1 项更新');
    expect(parsed.plain).toContain('sol-3');

    const go = vi.fn();
    flushSync(() => {
      root.render(
        <ctx.Provider
          value={{
            go,
            chats: [
              {
                chatId: 'sess-peer-v2',
                parentChatId: 'manager-chat-v2',
                directory: '/tmp/archived-v2-worktree',
                title: '全栈开发 · V2 子会话'
              }
            ],
            work: {}
          }}
        >
          <DispatchWakeupCard wakeup={parsed} />
        </ctx.Provider>
      );
    });
    const text = container.textContent ?? '';
    expect(text).toContain('子任务回调 · 1 项更新');
    expect(text).toContain('已完成');
    expect(text).toContain('全栈开发 · V2 子会话');
    expect(text).toContain('feat/v2-lane');
    expect(text).toContain('实现了 V2 解析与直达跳转');
    expect(text).not.toContain('<sidera_dispatch_wakeup');
    const jumpBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('查看子对话')
    )!;
    expect(jumpBtn).toBeDefined();
    flushSync(() => jumpBtn.click());
    expect(go).toHaveBeenCalledWith('chats/sess-peer-v2');
  });

  it('renders DispatchWakeupCard without raw XML/UUID noise, expands summary, and jumps to matching child chat', () => {
    const go = vi.fn();
    const wakeup = parseDispatchWakeup(sampleWakeupXml)!;
    flushSync(() => {
      root.render(
        <ctx.Provider
          value={{
            go,
            chats: [
              {
                chatId: 'child-review-1',
                parentChatId: '11111111-1111-4111-8111-111111111111',
                directory: '/tmp/wt-review-b3',
                title: '代码审查 B3'
              }
            ],
            work: {}
          }}
        >
          <DispatchWakeupCard wakeup={wakeup} />
        </ctx.Provider>
      );
    });

    const text = container.textContent ?? '';
    expect(text).toContain('子任务回调 · 3 项更新');
    expect(text).toContain('仍在并行运行 1 项');
    expect(text).toContain('已完成');
    expect(text).toContain('只读自动收口');
    expect(text).toContain('待答复');
    expect(text).toContain('需关注');
    expect(text).toContain('feat/b3');
    expect(text).toContain('空结果集是否保留 CSV 表头？');
    expect(text).not.toContain('<sidera_dispatch_wakeup');
    expect(text).not.toContain('11111111-1111-4111-8111-111111111111');
    expect(text).not.toContain('dsp_0123456789abcdef');

    const expandBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('展开摘要')
    )!;
    expect(expandBtn).toBeDefined();
    flushSync(() => expandBtn.click());
    expect(expandBtn.textContent).toContain('收起摘要');

    const jumpBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('查看子对话')
    )!;
    flushSync(() => jumpBtn.click());
    expect(go).toHaveBeenCalledWith('chats/child-review-1');
  });

  it('mounts DispatchWakeupCard in Stream and renders rejected inputs with oar_session_open_failed copy', () => {
    const now = '2026-12-15T12:00:00.000Z';
    const appValue = {
      go: vi.fn(),
      fresh: vi.fn(),
      pop: vi.fn(),
      chats: [],
      work: {},
      configs: [],
      roles: [{ roleId: 'r1', name: '项目总管' }],
      current: { chatId: '11111111-1111-4111-8111-111111111111', roleId: 'r1', status: 'active' }
    };

    flushSync(() => {
      root.render(
        <ctx.Provider value={appValue}>
          <Stream
            inputs={[
              {
                inputId: 'inp-wakeup',
                kind: 'message',
                text: sampleWakeupXml,
                status: 'succeeded',
                queueOrder: 1,
                createdAt: now,
                updatedAt: now
              },
              {
                inputId: 'inp-rejected',
                kind: 'message',
                text: '帮我启动执行',
                status: 'rejected',
                reasonCode: 'oar_session_open_failed',
                queueOrder: 2,
                createdAt: '2026-12-15T12:01:00.000Z',
                updatedAt: '2026-12-15T12:01:01.000Z'
              }
            ]}
            records={[]}
            trace={vi.fn()}
            diff={vi.fn()}
            preview={vi.fn()}
            write={vi.fn()}
            reload={vi.fn()}
          />
        </ctx.Provider>
      );
    });

    expect(container.querySelector('.dispatchWakeupCard')).not.toBeNull();
    expect(container.textContent).not.toContain('<sidera_dispatch_wakeup');
    const alert = container.querySelector('.turnFailure[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert!.textContent).toBe(
      '运行环境会话启动超时或失败，请检查该运行环境状态或点击下方恢复重试。'
    );
    expect(container.querySelectorAll('.phase')).toHaveLength(0);
  });

  it('preserves multi-paragraph summaries, unescapes inner </sidera_dispatch_wakeup> without spilling into note, and toggles aria-expanded', () => {
    const escapedWakeup = [
      '<sidera_dispatch_wakeup parent_chat_id="11111111-1111-4111-8111-111111111111" event_count="2" still_running="0">',
      '[1] [DONE · auto_readonly_turn] · dsp_0123456789abcdef — 审查报告 (branch: feat/r2)',
      '    Summary: 第一段：正文引用了 &lt;/sidera_dispatch_wakeup&gt; 标签。',
      '    ',
      '    第二段：空行后内容必须完整保留，且不应泄漏到 note。',
      '    ',
      '    Worktree: /tmp/wt-r2-1',
      '    Inspect: "$SIDERA_CLI" dispatch read dsp_0123456789abcdef --json',
      '',
      '[2] WAITING_ANSWER · dsp_abcdef0123456789 (questionId: q_r2) — 确认 &lt;/sidera_dispatch_wakeup&gt; (branch: feat/r2b)',
      '    Question: 段落 A',
      '    ',
      '    段落 B 含 &lt;/sidera_dispatch_wakeup&gt;',
      '    Reply: "$SIDERA_CLI" dispatch reply --id q_r2 --body "<your answer>" --json',
      '</sidera_dispatch_wakeup>'
    ].join('\n');

    const parsed = parseDispatchWakeup(escapedWakeup)!;
    expect(parsed).not.toBeNull();
    expect(parsed.note).toBe('');
    expect(parsed.items).toHaveLength(2);
    expect(parsed.items[0]!.summary).toBe(
      '第一段：正文引用了 </sidera_dispatch_wakeup> 标签。\n\n第二段：空行后内容必须完整保留，且不应泄漏到 note。'
    );
    expect(parsed.items[0]!.worktree).toBe('/tmp/wt-r2-1');
    expect(parsed.items[1]!.title).toBe('确认 </sidera_dispatch_wakeup>');
    expect(parsed.items[1]!.question).toBe('段落 A\n\n段落 B 含 </sidera_dispatch_wakeup>');

    flushSync(() => {
      root.render(
        <ctx.Provider value={{ go: vi.fn(), chats: [], work: {} }}>
          <DispatchWakeupCard wakeup={parsed} />
        </ctx.Provider>
      );
    });

    const toggleButtons = [...container.querySelectorAll<HTMLButtonElement>('button')].filter((b) =>
      b.textContent?.includes('展开摘要')
    );
    expect(toggleButtons.length).toBeGreaterThanOrEqual(1);
    const firstToggle = toggleButtons[0]!;
    expect(firstToggle.getAttribute('aria-expanded')).toBe('false');
    flushSync(() => firstToggle.click());
    expect(firstToggle.getAttribute('aria-expanded')).toBe('true');
    expect(firstToggle.textContent).toContain('收起摘要');
    expect(container.textContent).toContain('第一段：正文引用了 </sidera_dispatch_wakeup> 标签。');
    expect(container.textContent).toContain('第二段：空行后内容必须完整保留，且不应泄漏到 note。');
    expect(container.textContent).toContain(
      '第一段：正文引用了 </sidera_dispatch_wakeup> 标签。\n\n第二段：空行后内容必须完整保留，且不应泄漏到 note。'
    );
  });

  it('keeps share turnIndex aligned with settled backend turns when a rejected input sits between Turn 1 and Turn 3', () => {
    const pop = vi.fn();
    const appValue = {
      go: vi.fn(),
      fresh: vi.fn(),
      pop,
      close: vi.fn(),
      chats: [],
      work: {},
      configs: [],
      roles: [{ roleId: 'r1', name: '项目总管' }],
      current: { chatId: '11111111-1111-4111-8111-111111111111', roleId: 'r1', status: 'active' }
    };

    flushSync(() => {
      root.render(
        <ctx.Provider value={appValue}>
          <ContextHost />
          <Stream
            inputs={[
              {
                inputId: 'inp-1',
                kind: 'message',
                text: '第一轮问题',
                status: 'succeeded',
                executionId: 'exec-1',
                queueOrder: 1,
                createdAt: '2026-12-15T12:00:00.000Z',
                updatedAt: '2026-12-15T12:00:05.000Z'
              },
              {
                inputId: 'inp-2',
                kind: 'message',
                text: '第二轮被拒绝',
                status: 'rejected',
                reasonCode: 'oar_session_open_failed',
                queueOrder: 2,
                createdAt: '2026-12-15T12:01:00.000Z',
                updatedAt: '2026-12-15T12:01:01.000Z'
              },
              {
                inputId: 'inp-3',
                kind: 'message',
                text: '第三轮恢复成功',
                status: 'succeeded',
                executionId: 'exec-3',
                queueOrder: 3,
                createdAt: '2026-12-15T12:02:00.000Z',
                updatedAt: '2026-12-15T12:02:05.000Z'
              }
            ]}
            records={[]}
            trace={vi.fn()}
            diff={vi.fn()}
            preview={vi.fn()}
            write={vi.fn()}
            reload={vi.fn()}
          />
        </ctx.Provider>
      );
    });

    const articles = [...container.querySelectorAll('article')];
    expect(articles).toHaveLength(3);
    expect(articles[1]!.querySelector('.turnFailure[role="alert"]')?.textContent).toBe(
      '运行环境会话启动超时或失败，请检查该运行环境状态或点击下方恢复重试。'
    );

    // Rejected turn (Turn 2) has no single-turn share menu entry, while other menu items still open.
    const turn2Bubble = articles[1]!.querySelector<HTMLElement>('.bubble')!;
    flushSync(() => {
      turn2Bubble.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    const turn2MenuItems = [...document.body.querySelectorAll('[role="menuitem"], .menu button')];
    expect(turn2MenuItems.some((el) => el.textContent?.includes('多选几轮分享'))).toBe(true);
    expect(turn2MenuItems.some((el) => el.textContent?.includes('分享此轮到其他对话'))).toBe(false);

    // Turn 1 gets turnIndex = 1.
    const turn1Bubble = articles[0]!.querySelector<HTMLElement>('.bubble')!;
    flushSync(() => {
      turn1Bubble.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    const shareTurn1Btn = [...document.body.querySelectorAll('button')].find((el) =>
      el.textContent?.includes('分享此轮到其他对话')
    )!;
    expect(shareTurn1Btn).toBeDefined();
    flushSync(() => shareTurn1Btn.click());
    expect(pop.mock.calls[0]![0]?.props?.turnIndex).toBe(1);

    // Turn 3 must receive turnIndex = 2 (skipping rejected Turn 2), not 3.
    const turn3Bubble = articles[2]!.querySelector<HTMLElement>('.bubble')!;
    flushSync(() => {
      turn3Bubble.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    const shareTurnBtn = [...document.body.querySelectorAll('button')].find((el) =>
      el.textContent?.includes('分享此轮到其他对话')
    )!;
    expect(shareTurnBtn).toBeDefined();
    flushSync(() => shareTurnBtn.click());
    expect(pop).toHaveBeenCalledTimes(2);
    expect(pop.mock.calls[1]![0]?.props?.turnIndex).toBe(2);
  });
});
