// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'postcss';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { ConfirmHost, ctx } from '../core';
import { TaskSpace } from './TaskSpace';

class MockIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const click = (el: HTMLElement) => flushSync(() => el.click());
const tick = () => new Promise((r) => setTimeout(r, 25));

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  flushSync(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const roles = [
  { roleId: 'role-mgr', name: '项目总管', avatar: 'pixel:manager', archived: false },
  { roleId: 'role-dev', name: '全栈开发', avatar: 'pixel:coder', archived: false },
  { roleId: 'role-rev', name: '代码审查', avatar: 'pixel:reviewer', archived: false, permissionMode: 'plan' }
];

function makeTask(overrides: Record<string, any> = {}) {
  return {
    taskId: 'tsk_1',
    projectKey: '/repo/sidera',
    title: '默认任务',
    category: 'feature',
    status: 'in_progress',
    effectiveStatus: 'in_progress',
    needsMeReason: null,
    effectiveNeedsMeReason: null,
    goalSummary: '目标内容',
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
    createdAt: '2026-12-15T08:00:00.000Z',
    updatedAt: '2026-12-15T10:00:00.000Z',
    pulse: null,
    sessionDetached: false,
    dependencyState: { total: 0, completed: 0, ready: true, blockingTitles: [] },
    ...overrides
  };
}

function makeBoard(overrides: Record<string, any> = {}) {
  const overview = overrides.projectOverview ?? { summary: '项目宪章摘要', milestones: [], notes: [], workstreams: [] };
  const conventions = {
    branchPolicy: 'verify_then_merge',
    baseBranch: 'main',
    branchPrefix: 'feat/',
    docPaths: [],
    protectedPaths: [],
    verificationCommands: [],
    reviewPolicy: 'none',
    autonomyMode: 'plan_then_merge_gate',
    ...(overrides.conventions ?? {})
  };
  return {
    space: {
      projectKey: '/repo/sidera',
      displayName: 'sidera',
      managerRoleId: 'role-mgr',
      managerChatId: 'chat-mgr',
      blackboardMarkdown: '',
      conventions,
      roster: { executorRoleId: null, designerRoleId: null, reviewerRoleId: null, verifierRoleId: null },
      projectOverview: overview,
      revision: overrides.revision ?? 5,
      createdAt: '2026-12-15T00:00:00.000Z',
      updatedAt: '2026-12-15T10:00:00.000Z'
    },
    projectOverview: overview,
    currentBranch: 'main',
    isWorktree: false,
    stats: overrides.stats ?? { total: 0, backlog: 0, inProgress: 0, needsMe: 0, done: 0 },
    tasks: overrides.tasks ?? [],
    blackboardShares: [],
    detectedDocPaths: [],
    managerChatPulse: { chatId: 'chat-mgr', exists: true, archived: false, title: 'Manager', runState: 'idle', sessionDetached: false },
    resolvedRoster: { manager: null, executor: null, designer: null, reviewer: null, verifier: null }
  };
}

beforeEach(() => {
  (globalThis as any).IntersectionObserver = MockIntersectionObserver;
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
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.render(null));
  container.remove();
  document.body.innerHTML = '';
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('PROJECT-HOME-AUTONOMY-V4 static redlines', () => {
  it('has zero native select, zero blocking dialogs, zero transition:all, zero personal paths, and compact done row styling', () => {
    const personalPathRe = new RegExp(`/${'Users'}/${'aitejiu'}`, 'i');
    for (const file of ['TaskSpace.tsx', 'Details.tsx', 'shared.tsx', 'space.css']) {
      const src = readFileSync(join(import.meta.dirname, file), 'utf8');
      expect(personalPathRe.test(src), `${file} contains hardcoded personal path`).toBe(false);
      if (!file.endsWith('.css')) {
        expect(src).not.toMatch(/<select[\s>]/);
        expect(src).not.toMatch(/\bwindow\.(confirm|alert|prompt)\b/);
      }
    }
    const cssText = readFileSync(join(import.meta.dirname, 'space.css'), 'utf8');
    const ast = parse(cssText);
    let doneHeight = '';
    let hasSpaceHeadAnchorAuto = false;
    let hasAutonomyPickAuto = false;
    ast.walkDecls('transition', (d) => {
      expect(/\ball\b/i.test(d.value)).toBe(false);
    });
    ast.walkRules((rule) => {
      const parent = rule.parent?.type === 'atrule' ? rule.parent.name : '';
      if (parent === '' && rule.selectors.includes('.doneCompactRow')) {
        rule.walkDecls('height', (d) => {
          doneHeight = d.value.trim();
        });
      }
      if (parent === '' && rule.selectors.includes('.spaceHead .anchor:has(.pick)')) {
        rule.walkDecls('width', (d) => {
          if (d.value.trim() === 'auto') hasSpaceHeadAnchorAuto = true;
        });
      }
      if (parent === '' && rule.selectors.includes('.spaceHead .autonomyPickBtn')) {
        rule.walkDecls('width', (d) => {
          if (d.value.trim() === 'auto') hasAutonomyPickAuto = true;
        });
      }
    });
    expect(doneHeight).toBe('32px');
    expect(hasSpaceHeadAnchorAuto).toBe(true);
    expect(hasAutonomyPickAuto).toBe(true);
    expect(cssText.lastIndexOf('prefers-reduced-motion:reduce')).toBeGreaterThan(
      cssText.indexOf('.peerDot.running{animation:')
    );
    expect(cssText.lastIndexOf('prefers-reduced-motion:reduce')).toBeGreaterThan(
      cssText.indexOf('.foldChevron{')
    );
  });
});

describe('PROJECT-HOME-AUTONOMY-V4 first-fold UX, gates, collapse & peer recall', () => {
  it('hides overviewCard and empty focusBand on first fold, switches autonomyMode, and lifts global isolation', async () => {
    const board = makeBoard({
      conventions: { branchPolicy: 'isolated_no_merge', autonomyMode: 'plan_then_merge_gate' },
      projectOverview: {
        summary: '持久宪章',
        milestones: [{ id: 'ms_1', title: 'M1', status: 'locked_pass', updatedAt: '2026-12-15T09:00:00.000Z' }],
        notes: [],
        workstreams: []
      }
    });
    const patches: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.includes('/api/task-space/board') && init?.method === 'PATCH') {
          patches.push(JSON.parse(String(init.body)));
          return { ok: true, json: async () => ({ ok: true, data: board.space }) };
        }
        return { ok: true, json: async () => ({ ok: true, data: board }) };
      })
    );
    const app = { sidebar: true, side: vi.fn(), openProject: vi.fn(), go: vi.fn(), invalidate: vi.fn(), pulse: 1, roles, chats: [], work: {}, summaries: [] };

    flushSync(() => {
      root.render(
        <ctx.Provider value={app}>
          <ConfirmHost />
          <TaskSpace project="/repo/sidera" />
        </ctx.Provider>
      );
    });
    await tick();

    // First fold keeps persistent assets behind Tab 2 and hides empty focusBand
    expect(container.querySelector('.overviewCard')).toBeNull();
    expect(container.querySelector('.ledgerSection')).toBeNull();
    expect(container.querySelector('.focusBand')).toBeNull();

    // Switch autonomy mode via custom <Pick>
    const pickBtn = container.querySelector<HTMLButtonElement>('button[aria-label="放权模式"]')!;
    expect(pickBtn.textContent).toContain('先报安排 · 合入前等我');
    click(pickBtn);
    const autoOpt = [...document.body.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((b) =>
      b.textContent?.includes('全自动合入本地主干')
    )!;
    click(autoOpt);
    await tick();
    expect(patches.at(-1)).toEqual({
      project: '/repo/sidera',
      expectedRevision: 5,
      conventions: { autonomyMode: 'full_local_auto' }
    });

    // Lift global isolation via 1-click button + ConfirmHost
    const liftBtn = container.querySelector<HTMLButtonElement>('.isolationLiftBtn')!;
    click(liftBtn);
    await tick();
    const confirmBtn = document.body.querySelector<HTMLButtonElement>('.confirmBox button.primary')!;
    click(confirmBtn);
    await tick();
    expect(patches.at(-1)).toEqual({
      project: '/repo/sidera',
      expectedRevision: 5,
      conventions: { branchPolicy: 'verify_then_merge' }
    });

    // Switch to Tab 2 (`项目宪章与演进账`) -> both OverviewDeck and MilestoneLedger render
    const charterTab = [...container.querySelectorAll<HTMLButtonElement>('.homeTabsBar .tabs button')].find((b) =>
      b.textContent?.includes('项目宪章与演进账')
    )!;
    click(charterTab);
    expect(container.querySelector('.overviewCard')).not.toBeNull();
    expect(container.querySelector('.ledgerSection')).not.toBeNull();
  });

  it('handles plan/merge gate actions, rework peer recall, 404 unarchive fallback, compact done collapse, archive fold, and memo dispatch', async () => {
    const activeTask = makeTask({
      taskId: 'tsk_open',
      title: '实现支付回调',
      status: 'in_progress',
      effectiveStatus: 'in_progress',
      branch: 'feat/pay',
      subtopic: '支付改造'
    });
    const doneInTrack = makeTask({
      taskId: 'tsk_done_1',
      title: '定义支付类型',
      status: 'done',
      effectiveStatus: 'done',
      verificationStatus: 'passed',
      branch: 'feat/pay',
      subtopic: '支付改造'
    });
    const standaloneDone = makeTask({
      taskId: 'tsk_standalone',
      title: '修复 README 错别字',
      status: 'done',
      effectiveStatus: 'done',
      branch: null,
      subtopic: null
    });
    const board = makeBoard({
      tasks: [activeTask, doneInTrack, standaloneDone],
      stats: { total: 3, backlog: 0, inProgress: 1, needsMe: 2, done: 2 },
      projectOverview: {
        summary: '',
        milestones: [],
        notes: [{ id: 'nt_open', text: '补充离线重试策略', resolved: false, createdAt: '2026-12-15T09:00:00.000Z' }],
        workstreams: [
          {
            key: 'branch:feat/pay',
            branch: 'feat/pay',
            subtopic: '支付改造',
            title: '支付改造',
            gateState: 'awaiting_plan_approval',
            isolatedExperiment: true,
            planSummary: '先搭接口再联调',
            mergeSummary: '',
            updatedAt: '2026-12-15T10:00:00.000Z',
            archivedAt: null
          },
          {
            key: 'branch:feat/auth',
            branch: 'feat/auth',
            subtopic: '登录升级',
            title: '登录升级',
            gateState: 'awaiting_merge_approval',
            isolatedExperiment: false,
            planSummary: '',
            mergeSummary: '全部测试通过',
            updatedAt: '2026-12-15T11:00:00.000Z',
            archivedAt: null
          },
          {
            key: 'branch:feat/old',
            branch: 'feat/old',
            subtopic: '历史归档',
            title: '历史归档',
            gateState: 'merged_archived',
            isolatedExperiment: false,
            planSummary: '',
            mergeSummary: '',
            updatedAt: '2026-12-14T10:00:00.000Z',
            archivedAt: '2026-12-14T12:00:00.000Z'
          }
        ]
      }
    });

    localStorage.setItem(
      'astra:archived-branch:chat-pay-rev',
      JSON.stringify({ branch: 'feat/pay', repoRoot: '/repo/sidera', isWorktree: true })
    );
    localStorage.setItem(
      'astra:archived-branch:chat-old-dev',
      JSON.stringify({ branch: 'feat/old', repoRoot: '/repo/sidera', isWorktree: true })
    );

    const requests: { url: string; method: string; body?: any }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ url: String(url), method, body });
        if (String(url).includes('/api/cli/worktrees/peers')) {
          return { ok: false, status: 404, statusText: 'Not Found', json: async () => ({ message: 'Not Found' }) };
        }
        if (String(url).includes('/api/cli/worktrees/recall-branch')) {
          if (body?.branch === 'feat/pay') {
            return { ok: false, status: 404, statusText: 'Not Found', json: async () => ({ message: 'Not Found' }) };
          }
          return { ok: true, json: async () => ({ ok: true, data: { branch: body.branch, worktreePath: '/wt/rehydrated', rehydrated: true, recalledChatIds: body.chatIds, primaryChatId: body.chatIds[0], peers: [] } }) };
        }
        if (String(url).includes('/api/task-space/workstreams/gate')) {
          return { ok: true, json: async () => ({ ok: true, data: { space: board.space, workstream: {} } }) };
        }
        if (String(url).includes('/api/task-space/tasks/tsk_done_1')) {
          return { ok: true, json: async () => ({ ok: true, data: { task: doneInTrack, space: board.space, handoffs: [], shares: [] } }) };
        }
        if (String(url).includes('/api/task-space/tasks') && method === 'POST') {
          return { ok: true, json: async () => ({ ok: true, data: { taskId: 'tsk_from_memo' } }) };
        }
        if (String(url).includes('/api/task-space/board') && method === 'PATCH') {
          return { ok: true, json: async () => ({ ok: true, data: board.space }) };
        }
        if (String(url).includes('/unarchive')) {
          return { ok: true, json: async () => ({ ok: true, data: {} }) };
        }
        return { ok: true, json: async () => ({ ok: true, data: board }) };
      })
    );

    const go = vi.fn();
    const refresh = vi.fn().mockResolvedValue(undefined);
    const app = {
      sidebar: true,
      side: vi.fn(),
      openProject: vi.fn(),
      go,
      refresh,
      invalidate: vi.fn(),
      pulse: 1,
      roles,
      chats: [
        { chatId: 'chat-mgr', roleId: 'role-mgr', title: 'Manager', directory: '/repo/sidera', status: 'active', updatedAt: '2026-12-15T10:00:00.000Z' },
        { chatId: 'chat-pay-dev', roleId: 'role-dev', title: 'Pay Dev', directory: '/wt/pay', status: 'active', revision: 2, updatedAt: '2026-12-15T10:05:00.000Z' },
        { chatId: 'chat-pay-rev', roleId: 'role-rev', title: 'Pay Rev', directory: '/wt/pay', status: 'archived', revision: 4, updatedAt: '2026-12-15T09:50:00.000Z' },
        { chatId: 'chat-auth-dev', roleId: 'role-dev', title: 'Auth Dev', directory: '/wt/auth', status: 'active', revision: 1, updatedAt: '2026-12-15T10:30:00.000Z' },
        { chatId: 'chat-old-dev', roleId: 'role-dev', title: 'Old Dev', directory: '/wt/old', status: 'archived', revision: 3, updatedAt: '2026-12-14T11:00:00.000Z' }
      ],
      work: {
        'chat-pay-dev': { git: { repoRoot: '/repo/sidera', branch: 'feat/pay', isWorktree: true } },
        'chat-auth-dev': { git: { repoRoot: '/repo/sidera', branch: 'feat/auth', isWorktree: true } }
      },
      summaries: []
    };

    flushSync(() => {
      root.render(
        <ctx.Provider value={app}>
          <ConfirmHost />
          <TaskSpace project="/repo/sidera" />
        </ctx.Provider>
      );
    });
    await tick();

    // Global isolation badge is NOT shown when branchPolicy is verify_then_merge
    expect(container.querySelector('.isolationBadge')).toBeNull();

    // Zone 1 (`需要我介入`) shows both pending gates
    const gates = [...container.querySelectorAll('.focusGate')];
    expect(gates).toHaveLength(2);
    const planGate = gates.find((g) => g.textContent?.includes('待确认简要安排'))!;
    const mergeGate = gates.find((g) => g.textContent?.includes('已验收 · 待确认合入'))!;

    click([...planGate.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('在 Manager 对话讨论'))!);
    expect(go).toHaveBeenCalledWith('chats/chat-mgr');

    click([...planGate.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('批准开干'))!);
    await tick();
    expect(requests.at(-1)?.body).toMatchObject({ branch: 'feat/pay', action: 'approve_plan' });

    click([...mergeGate.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('批准合入并归档'))!);
    await tick();
    expect(requests.at(-1)?.body).toMatchObject({ branch: 'feat/auth', action: 'approve_merge' });

    // Zone 2: per-branch isolated toggle on feat/pay
    const payCard = [...container.querySelectorAll('.workstreamCard')].find((c) => c.textContent?.includes('支付改造'))!;
    const isoBtn = payCard.querySelector<HTMLButtonElement>('.wsIsoBtn')!;
    expect(isoBtn.textContent).toContain('仅实验不合入');
    click(isoBtn);
    await tick();
    expect(requests.at(-1)?.body).toMatchObject({ branch: 'feat/pay', action: 'set_isolated', isolatedExperiment: false });

    // Equal peer pills: active jumps directly; archived triggers recall-branch and falls back to /unarchive on 404
    const activePeer = [...payCard.querySelectorAll<HTMLButtonElement>('.peerPill:not(.isArchived)')].find((b) => b.textContent?.includes('全栈开发'))!;
    click(activePeer);
    expect(go).toHaveBeenCalledWith('chats/chat-pay-dev');

    const archivedPeer = payCard.querySelector<HTMLButtonElement>('.peerPill.isArchived')!;
    click(archivedPeer);
    await tick();
    expect(requests.some((r) => r.url.includes('/api/cli/worktrees/recall-branch') && r.body?.branch === 'feat/pay')).toBe(true);
    expect(requests.some((r) => r.url.includes('/api/chats/chat-pay-rev/unarchive') && r.body?.expectedRevision === 4)).toBe(true);
    expect(go).toHaveBeenCalledWith('chats/chat-pay-rev');

    // Completed subtask inside track collapsed to compact single line `✓ 标题`; clicking opens Details with per-branch isolation chip
    const compactRow = payCard.querySelector<HTMLButtonElement>('.doneCompactRow')!;
    expect(compactRow.textContent).toContain('✓');
    expect(compactRow.textContent).toContain('定义支付类型');
    click(compactRow);
    await tick();
    const sheet = document.body.querySelector('.modal.sheet')!;
    expect(sheet.textContent).toContain('仅实验不合入');
    click(sheet.querySelector<HTMLButtonElement>('button[aria-label="关闭弹窗"]')!);

    // Zone 3 (`已完成与已归档折叠区`) closed by default, opens and recalls archived branch
    const fold = container.querySelector<HTMLDetailsElement>('details.doneArchiveFold')!;
    expect(fold.open).toBe(false);
    expect(fold.textContent).toContain('已完成与已归档折叠区');
    click(fold.querySelector('summary')!);
    expect(fold.textContent).toContain('修复 README 错别字');
    const recallBtn = fold.querySelector<HTMLButtonElement>('.recallBtn')!;
    click(recallBtn);
    await tick();
    const modal = document.body.querySelector('.modal')!;
    click(modal.querySelector<HTMLButtonElement>('.modalFoot button.primary')!);
    await tick();
    expect(requests.some((r) => r.url.includes('/api/task-space/workstreams/gate') && r.body?.branch === 'feat/old' && r.body?.action === 'unarchive')).toBe(true);
    expect(requests.some((r) => r.url.includes('/api/cli/worktrees/recall-branch') && r.body?.branch === 'feat/old')).toBe(true);
    expect(go).toHaveBeenCalledWith('chats/chat-old-dev');

    // Rework from mergeGate opens PeerRecallModal, sends gate rework + recall-branch with prompt
    const mergeInput = mergeGate.querySelector<HTMLInputElement>('input')!;
    setInputValue(mergeInput, '修正深色边框');
    click([...mergeGate.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('退回返工'))!);
    await tick();
    const reworkModal = document.body.querySelector('.modal')!;
    click(reworkModal.querySelector<HTMLButtonElement>('.modalFoot button.primary')!);
    await tick();
    expect(requests.some((r) => r.url.includes('/api/task-space/workstreams/gate') && r.body?.branch === 'feat/auth' && r.body?.action === 'rework' && r.body?.summary === '修正深色边框')).toBe(true);
    expect(requests.some((r) => r.url.includes('/api/cli/worktrees/recall-branch') && r.body?.branch === 'feat/auth' && r.body?.prompt === '修正深色边框')).toBe(true);

    // Quick 1-line memo bar on Tab 0
    const quickInput = container.querySelector<HTMLInputElement>('input[aria-label="快速记录备忘"]')!;
    setInputValue(quickInput, '压测并发门禁');
    click(container.querySelector<HTMLButtonElement>('.quickMemoBar button.border')!);
    await tick();
    expect(requests.some((r) => r.url.includes('/api/task-space/board') && r.method === 'PATCH' && r.body?.projectOverview?.notes?.[0]?.text === '压测并发门禁')).toBe(true);

    // Tab 1 (`问题与备忘池`) `[交给 Manager 推进]` creates task with dispatchToManager: true & resolves memo
    const memoTab = [...container.querySelectorAll<HTMLButtonElement>('.homeTabsBar .tabs button')].find((b) => b.textContent?.includes('问题与备忘池'))!;
    click(memoTab);
    const dispatchBtn = container.querySelector<HTMLButtonElement>('.memoDispatchBtn')!;
    click(dispatchBtn);
    await tick();
    expect(requests.some((r) => r.url.includes('/api/task-space/tasks') && r.method === 'POST' && r.body?.title === '补充离线重试策略' && r.body?.dispatchToManager === true)).toBe(true);
    expect(requests.some((r) => r.url.includes('/api/task-space/board') && r.method === 'PATCH' && r.body?.projectOverview?.notes?.some((n: any) => n.id === 'nt_open' && n.resolved === true))).toBe(true);
  });

  it('shows calm status on active workstream with no blockers and collapses >5 pure-done items in Kanban done lane', async () => {
    const doneTasks = Array.from({ length: 7 }, (_, i) =>
      makeTask({
        taskId: `tsk_d_${i}`,
        title: `已完成项 ${i + 1}`,
        status: 'done',
        effectiveStatus: 'done',
        branch: 'feat/calm',
        updatedAt: `2026-12-15T0${i}:00:00.000Z`
      })
    );
    const openCalm = makeTask({
      taskId: 'tsk_o_1',
      title: '进行中项',
      status: 'in_progress',
      effectiveStatus: 'in_progress',
      branch: 'feat/calm'
    });
    const board = makeBoard({
      tasks: [openCalm, ...doneTasks],
      stats: { total: 8, backlog: 0, inProgress: 1, needsMe: 0, done: 7 }
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, data: board }) }));
    const app = { sidebar: true, side: vi.fn(), openProject: vi.fn(), go: vi.fn(), invalidate: vi.fn(), pulse: 1, roles, chats: [], work: {}, summaries: [] };

    flushSync(() => {
      root.render(
        <ctx.Provider value={app}>
          <TaskSpace project="/repo/sidera" />
        </ctx.Provider>
      );
    });
    await tick();

    expect(container.querySelector('.wsStatusCalm')?.textContent).toContain('自动推进中 · 无需介入');
    expect(container.querySelectorAll('.doneCompactRow')).toHaveLength(5);
    expect(container.querySelector('.doneExpandBtn')?.textContent).toContain('展开其余 2 项已完成');

    // Switch to Kanban -> done column renders compact single-line rows (0 full .taskRow cards) with 展开其余 2 项已完成
    const kanbanBtn = [...container.querySelectorAll<HTMLButtonElement>('.homeTabsBar .seg button')].find((b) => b.textContent?.includes('看板'))!;
    click(kanbanBtn);
    const doneLane = container.querySelector('.lane.done')!;
    expect(doneLane.querySelectorAll('.taskRow')).toHaveLength(0);
    expect(doneLane.querySelectorAll('.doneCompactRow')).toHaveLength(5);
    click(doneLane.querySelector<HTMLButtonElement>('.doneExpandBtn')!);
    expect(doneLane.querySelectorAll('.doneCompactRow')).toHaveLength(7);
  });

  it('adapts empty-track wsQuietHint copy when track has no peer sessions (UX-C3-P3-01)', async () => {
    const board = makeBoard({
      projectOverview: {
        summary: '',
        milestones: [],
        notes: [],
        workstreams: [
          {
            key: 'branch:feat/planned-empty',
            branch: 'feat/planned-empty',
            subtopic: '待批准空战线',
            title: '待批准空战线',
            gateState: 'awaiting_plan_approval',
            isolatedExperiment: false,
            planSummary: '等待确认',
            mergeSummary: '',
            updatedAt: '2026-12-15T12:00:00.000Z',
            archivedAt: null
          },
          {
            key: 'branch:feat/active-with-peer',
            branch: 'feat/active-with-peer',
            subtopic: '有角色空战线',
            title: '有角色空战线',
            gateState: 'active',
            isolatedExperiment: false,
            planSummary: '',
            mergeSummary: '',
            updatedAt: '2026-12-15T11:00:00.000Z',
            archivedAt: null
          }
        ]
      }
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, data: board }) }));
    const app = {
      sidebar: true,
      side: vi.fn(),
      openProject: vi.fn(),
      go: vi.fn(),
      invalidate: vi.fn(),
      pulse: 1,
      roles,
      chats: [
        { chatId: 'chat-peer-1', roleId: 'role-dev', title: 'Dev', directory: '/wt/peer', status: 'active', updatedAt: '2026-12-15T11:05:00.000Z' }
      ],
      work: {
        'chat-peer-1': { git: { repoRoot: '/repo/sidera', branch: 'feat/active-with-peer', isWorktree: true } }
      },
      summaries: []
    };

    flushSync(() => {
      root.render(
        <ctx.Provider value={app}>
          <TaskSpace project="/repo/sidera" />
        </ctx.Provider>
      );
    });
    await tick();

    const cards = [...container.querySelectorAll('.workstreamCard')];
    const plannedCard = cards.find((c) => c.textContent?.includes('待批准空战线'))!;
    const peerCard = cards.find((c) => c.textContent?.includes('有角色空战线'))!;
    expect(plannedCard.querySelector('.wsQuietHint')?.textContent).not.toContain('点击上方角色头像');
    expect(plannedCard.querySelector('.wsQuietHint')?.textContent).toContain('批准安排后将自动派发');
    expect(peerCard.querySelector('.wsQuietHint')?.textContent).toContain('点击上方角色头像');
  });
});
