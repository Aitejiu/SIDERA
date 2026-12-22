// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'postcss';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { ConfirmHost, ctx } from '../shared/core';
import { TaskSpace } from '../panels/task-space/TaskSpace';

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
    demandId: null,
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

function makeDemand(overrides: Record<string, any> = {}) {
  return {
    demandId: 'dmd_default',
    projectKey: '/repo/sidera',
    title: '默认需求',
    status: 'active',
    effectiveStatus: 'active',
    nextStepText: '',
    nextStepOwner: 'agent',
    nextStepUpdatedAt: '2026-12-15T10:00:00.000Z',
    briefMarkdown: '',
    planSummary: '',
    mergeSummary: '',
    leadRoleId: 'role-dev',
    leadRoleName: '全栈开发',
    branches: [],
    worktreePaths: [],
    allowPaths: [],
    isolatedExperiment: false,
    autonomyModeOverride: null,
    proposedRoles: [],
    ephemeralRoleIds: [],
    mergeCommitSha: null,
    latestCommitSha: null,
    participants: [],
    taskStats: { total: 0, completed: 0, inProgress: 0, needsMe: 0, verified: 0 },
    taskIds: [],
    revision: 2,
    archivedAt: null,
    createdAt: '2026-12-15T08:00:00.000Z',
    updatedAt: '2026-12-15T10:00:00.000Z',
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
      updatedAt: '2026-12-15T00:00:00.000Z'
    },
    projectOverview: overview,
    currentBranch: 'main',
    isWorktree: false,
    stats: overrides.stats ?? { total: 0, backlog: 0, inProgress: 0, needsMe: 0, done: 0 },
    tasks: overrides.tasks ?? [],
    demands: overrides.demands ?? [],
    blackboardShares: [],
    detectedDocPaths: [],
    managerChatPulse: { chatId: 'chat-mgr', exists: true, archived: false, title: 'Manager', runState: 'idle', sessionDetached: false }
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
    const taskSpaceDir = join(import.meta.dirname, '..', 'panels', 'task-space');
    for (const file of ['TaskSpace.tsx', 'Details.tsx', 'shared.tsx', 'space.css']) {
      const src = readFileSync(join(taskSpaceDir, file), 'utf8');
      expect(personalPathRe.test(src), `${file} contains hardcoded personal path`).toBe(false);
      if (!file.endsWith('.css')) {
        expect(src).not.toMatch(/<select[\s>]/);
        expect(src).not.toMatch(/\bwindow\.(confirm|alert|prompt)\b/);
      }
    }
    const cssText = readFileSync(join(import.meta.dirname, '..', 'panels', 'task-space', 'space.css'), 'utf8');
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
  });
});

describe('PROJECT-HOME-AUTONOMY-V4 autonomy switch, isolation lift, demand gates & peer recall', () => {
  it('hides empty focusBand on first fold, switches autonomyMode, lifts global isolation, and opens ProjectCharterModal', async () => {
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

    expect(container.querySelector('.focusBand')).toBeNull();
    expect(container.querySelector('.ledgerSection')).toBeNull();
    expect(container.textContent).toContain('当前无进行中需求');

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

    // Open `项目资料与红线` modal -> shows durable summary and MilestoneLedger
    const charterBtn = [...container.querySelectorAll<HTMLButtonElement>('.headActionBtn')].find((b) =>
      b.textContent?.includes('项目资料与红线')
    )!;
    click(charterBtn);
    const modal = document.body.querySelector('.modal[aria-label="项目资料与红线"]')!;
    expect(modal.textContent).toContain('持久宪章');
    expect(modal.querySelector('.ledgerSection')).not.toBeNull();
  });

  it('handles plan/merge gate actions, isolated toggle, 404 unarchive fallback on active demand peer, rework peer recall, and inbox promotion', async () => {
    const activeTask = makeTask({
      taskId: 'tsk_open',
      demandId: 'dmd_pay',
      title: '实现支付回调',
      status: 'in_progress',
      effectiveStatus: 'in_progress',
      branch: 'feat/pay'
    });
    const doneInTrack = makeTask({
      taskId: 'tsk_done_1',
      demandId: 'dmd_pay',
      title: '定义支付类型',
      status: 'done',
      effectiveStatus: 'done',
      verificationStatus: 'passed',
      branch: 'feat/pay'
    });
    const dPay = makeDemand({
      demandId: 'dmd_pay',
      title: '支付改造',
      status: 'awaiting_plan',
      effectiveStatus: 'awaiting_plan',
      branches: ['feat/pay'],
      isolatedExperiment: true,
      planSummary: '先搭接口再联调',
      taskIds: ['tsk_open', 'tsk_done_1'],
      taskStats: { total: 2, completed: 1, inProgress: 1, needsMe: 0, verified: 1 },
      participants: [
        {
          roleId: 'role-dev',
          roleName: '全栈开发',
          isLead: true,
          duties: ['负责人'],
          activeState: 'idle',
          assignedTaskCount: 2,
          completedTaskCount: 1,
          sessions: [{ chatId: 'chat-pay-dev', title: 'Pay Dev', branch: 'feat/pay', archived: false, runState: 'idle', updatedAt: '2026-12-15T10:05:00.000Z' }]
        },
        {
          roleId: 'role-rev',
          roleName: '代码审查',
          permissionMode: 'plan',
          duties: ['代码审查'],
          activeState: 'archived',
          assignedTaskCount: 0,
          completedTaskCount: 0,
          sessions: [{ chatId: 'chat-pay-rev', title: 'Pay Rev', branch: 'feat/pay', archived: true, runState: 'idle', updatedAt: '2026-12-15T09:50:00.000Z' }]
        }
      ],
      revision: 3
    });
    const dAuth = makeDemand({
      demandId: 'dmd_auth',
      title: '登录升级',
      status: 'awaiting_merge',
      effectiveStatus: 'awaiting_merge',
      branches: ['feat/auth'],
      mergeSummary: '全部测试通过',
      participants: [
        {
          roleId: 'role-dev',
          roleName: '全栈开发',
          isLead: true,
          duties: ['负责人'],
          activeState: 'idle',
          assignedTaskCount: 1,
          completedTaskCount: 1,
          sessions: [{ chatId: 'chat-auth-dev', title: 'Auth Dev', branch: 'feat/auth', archived: false, runState: 'idle', updatedAt: '2026-12-15T10:30:00.000Z' }]
        }
      ],
      revision: 4
    });
    const dInbox = makeDemand({
      demandId: 'dmd_memo',
      title: '补充离线重试策略',
      status: 'inbox',
      effectiveStatus: 'inbox',
      revision: 1
    });
    const board = makeBoard({ tasks: [activeTask, doneInTrack], demands: [dPay, dAuth, dInbox] });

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
        if (String(url).includes('/api/task-space/tasks/tsk_done_1')) {
          return { ok: true, json: async () => ({ ok: true, data: { task: doneInTrack, space: board.space, handoffs: [], shares: [] } }) };
        }
        if (method !== 'GET') {
          return { ok: true, json: async () => ({ ok: true, data: {} }) };
        }
        return { ok: true, json: async () => ({ ok: true, data: board }) };
      })
    );

    const go = vi.fn();
    const app = {
      sidebar: true,
      side: vi.fn(),
      openProject: vi.fn(),
      go,
      refresh: vi.fn().mockResolvedValue(undefined),
      invalidate: vi.fn(),
      pulse: 1,
      roles,
      chats: [
        { chatId: 'chat-mgr', roleId: 'role-mgr', title: 'Manager', directory: '/repo/sidera', status: 'active', updatedAt: '2026-12-15T10:00:00.000Z' },
        { chatId: 'chat-pay-rev', roleId: 'role-rev', title: 'Pay Rev', directory: '/wt/pay', status: 'archived', revision: 4, updatedAt: '2026-12-15T09:50:00.000Z' }
      ],
      work: {},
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

    expect(container.querySelector('.isolationBadge')).toBeNull();
    const gates = [...container.querySelectorAll('.focusGate')];
    expect(gates).toHaveLength(2);
    const planGate = gates.find((g) => g.textContent?.includes('待确认安排'))!;
    const mergeGate = gates.find((g) => g.textContent?.includes('已验收 · 待确认合入'))!;

    click([...planGate.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('跳 Manager 对话讨论'))!);
    expect(go).toHaveBeenCalledWith('chats/chat-mgr');

    click([...planGate.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('批准开干'))!);
    await tick();
    expect(requests.at(-1)?.url).toBe('/api/task-space/demands/dmd_pay/gate');
    expect(requests.at(-1)?.body).toEqual({ action: 'approve_plan', expectedRevision: 3 });

    click([...mergeGate.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('批准合入并归档'))!);
    await tick();
    expect(requests.at(-1)?.url).toBe('/api/task-space/demands/dmd_auth/gate');
    expect(requests.at(-1)?.body).toEqual({ action: 'approve_merge', expectedRevision: 4 });

    // Rework from mergeGate opens PeerRecallModal, sends gate rework + recall-branch with prompt
    const mergeInput = mergeGate.querySelector<HTMLInputElement>('input')!;
    setInputValue(mergeInput, '修正深色边框');
    click([...mergeGate.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('退回返工'))!);
    await tick();
    const reworkModal = document.body.querySelector('.modal[aria-label="退回返工并唤醒角色"]')!;
    click(reworkModal.querySelector<HTMLButtonElement>('.modalFoot button.primary')!);
    await tick();
    expect(requests.some((r) => r.url === '/api/task-space/demands/dmd_auth/gate' && r.body?.action === 'rework' && r.body?.summary === '修正深色边框')).toBe(true);
    expect(requests.some((r) => r.url.includes('/api/cli/worktrees/recall-branch') && r.body?.branch === 'feat/auth' && r.body?.prompt === '修正深色边框')).toBe(true);

    // Enter `支付改造` Demand Workspace -> toggle isolated, jump active peer, recall archived peer with 404 unarchive fallback, inspect done subtask
    const payRow = [...container.querySelectorAll('.demandRow')].find((r) => r.textContent?.includes('支付改造'))!;
    click(payRow.querySelector<HTMLButtonElement>('.demandOpenBtn')!);
    await tick();

    const isoBtn = container.querySelector<HTMLButtonElement>('.wsIsoBtn')!;
    expect(isoBtn.textContent).toContain('仅实验不合入');
    click(isoBtn);
    await tick();
    expect(requests.at(-1)?.url).toBe('/api/task-space/demands/dmd_pay/gate');
    expect(requests.at(-1)?.body).toEqual({ action: 'set_isolated', isolatedExperiment: false, expectedRevision: 3 });

    const activePeer = container.querySelector<HTMLButtonElement>('.peerPill:not(.isArchived)')!;
    click(activePeer);
    expect(go).toHaveBeenCalledWith('chats/chat-pay-dev');

    const archivedPeer = container.querySelector<HTMLButtonElement>('.peerPill.isArchived')!;
    click(archivedPeer);
    await tick();
    expect(requests.some((r) => r.url.includes('/api/cli/worktrees/recall-branch') && r.body?.branch === 'feat/pay')).toBe(true);
    expect(requests.some((r) => r.url.includes('/api/chats/chat-pay-rev/unarchive') && r.body?.expectedRevision === 4)).toBe(true);
    expect(go).toHaveBeenCalledWith('chats/chat-pay-rev');

    const compactRow = container.querySelector<HTMLButtonElement>('.doneCompactRow')!;
    expect(compactRow.textContent).toContain('定义支付类型');
    click(compactRow);
    await tick();
    const sheet = document.body.querySelector('.modal.sheet')!;
    expect(sheet.textContent).toContain('仅实验不合入');
    click(sheet.querySelector<HTMLButtonElement>('button[aria-label="关闭弹窗"]')!);

    // Return to list -> Inbox tab 1-click promote
    click(container.querySelector<HTMLButtonElement>('.crumbBack')!);
    const inboxTab = [...container.querySelectorAll<HTMLButtonElement>('.homeTabsBar .tabs button')][1]!;
    click(inboxTab);
    const promoteBtn = [...container.querySelectorAll<HTMLButtonElement>('.demandInboxActions button')].find((b) =>
      b.textContent?.includes('交给 Manager 立项')
    )!;
    click(promoteBtn);
    await tick();
    expect(requests.some((r) => r.url === '/api/task-space/demands/dmd_memo' && r.method === 'PATCH' && r.body?.status === 'active')).toBe(true);
  });

  it('collapses >5 pure-done subtasks inside DemandWorkspace and expands on click', async () => {
    const doneTasks = Array.from({ length: 7 }, (_, i) =>
      makeTask({
        taskId: `tsk_d_${i}`,
        demandId: 'dmd_calm',
        title: `已完成项 ${i + 1}`,
        status: 'done',
        effectiveStatus: 'done',
        updatedAt: `2026-12-15T0${i}:00:00.000Z`
      })
    );
    const openCalm = makeTask({ taskId: 'tsk_o_1', demandId: 'dmd_calm', title: '进行中项', status: 'in_progress', effectiveStatus: 'in_progress' });
    const dCalm = makeDemand({
      demandId: 'dmd_calm',
      title: '平稳推进需求',
      branches: ['feat/calm'],
      taskIds: [openCalm.taskId, ...doneTasks.map((t) => t.taskId)],
      taskStats: { total: 8, completed: 7, inProgress: 1, needsMe: 0, verified: 0 }
    });
    const board = makeBoard({ tasks: [openCalm, ...doneTasks], demands: [dCalm] });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, data: board }) }));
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

    click(container.querySelector<HTMLButtonElement>('.demandOpenBtn')!);
    expect(container.querySelectorAll('.doneCompactRow')).toHaveLength(5);
    expect(container.querySelector('.doneExpandBtn')?.textContent).toContain('展开其余 2 项已完成');
    click(container.querySelector<HTMLButtonElement>('.doneExpandBtn')!);
    expect(container.querySelectorAll('.doneCompactRow')).toHaveLength(7);
  });
});
