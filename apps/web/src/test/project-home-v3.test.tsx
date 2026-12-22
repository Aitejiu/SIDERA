// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'postcss';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { ConfirmHost, ctx } from '../shared/core';
import { TaskSpace } from '../panels/task-space/TaskSpace';
import { Details } from '../panels/task-space/Details';
import { lifecycleLaneOf, needsMeLaneBadge, normalizeBoardDemands } from '../panels/task-space/shared';

class MockIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const click = (el: HTMLElement) => flushSync(() => el.click());
const tick = () => new Promise((r) => setTimeout(r, 20));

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

const roles = [
  { roleId: 'role-dev', name: '全栈开发', avatar: 'pixel:coder', archived: false },
  { roleId: 'role-rev', name: '代码审查', avatar: 'pixel:reviewer', archived: false, permissionMode: 'plan' }
];

function makeTask(overrides: Record<string, any> = {}) {
  return {
    taskId: 'tsk_default',
    projectKey: '/repo/sidera',
    title: '默认任务',
    category: 'feature',
    status: 'backlog',
    effectiveStatus: 'backlog',
    needsMeReason: null,
    effectiveNeedsMeReason: null,
    goalSummary: '',
    progressSummary: '',
    ownerRoleId: null,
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

describe('PROJECT-HOME-V3 helpers & static guardrails', () => {
  it('maps needs_me tasks into their lifecycle lanes with accurate badges', () => {
    const signoff = makeTask({
      status: 'needs_me',
      effectiveStatus: 'needs_me',
      effectiveNeedsMeReason: 'review',
      verificationStatus: 'passed'
    });
    expect(lifecycleLaneOf(signoff)).toBe('done');
    expect(needsMeLaneBadge(signoff)).toBe('待你确认');

    const asking = makeTask({
      status: 'in_progress',
      effectiveStatus: 'needs_me',
      effectiveNeedsMeReason: 'question'
    });
    expect(lifecycleLaneOf(asking)).toBe('in_progress');
    expect(needsMeLaneBadge(asking)).toBe('待答复');

    const blocked = makeTask({
      status: 'in_progress',
      effectiveStatus: 'needs_me',
      effectiveNeedsMeReason: 'blocked'
    });
    expect(lifecycleLaneOf(blocked)).toBe('in_progress');
    expect(needsMeLaneBadge(blocked)).toBe('阻塞');

    const manualUnassigned = makeTask({
      status: 'needs_me',
      effectiveStatus: 'needs_me',
      effectiveNeedsMeReason: 'manual'
    });
    expect(lifecycleLaneOf(manualUnassigned)).toBe('backlog');
    expect(needsMeLaneBadge(manualUnassigned)).toBe('待处理');
  });

  it('never leaks blackboardMarkdown when synthesizing fallback demands', () => {
    const { demands, counts } = normalizeBoardDemands(
      { roles, chats: [], work: {} },
      {
        space: {
          projectKey: '/repo/sidera',
          blackboardMarkdown: '# 旧专项\n\n禁合入 main',
          conventions: { baseBranch: 'main' },
          projectOverview: { summary: '', milestones: [], notes: [], workstreams: [] },
          revision: 1
        },
        tasks: [makeTask({ taskId: 'tsk_1', title: '唯一任务', status: 'in_progress', effectiveStatus: 'in_progress' })]
      }
    );
    expect(counts.active).toBe(1);
    expect(demands[0]!.briefMarkdown).toBe('');
  });

  it('keeps zero transition:all, zero native select, zero window.confirm, and responsive layout rules', () => {
    const cssText = readFileSync(join(import.meta.dirname, '..', 'panels', 'task-space', 'space.css'), 'utf8');
    const ast = parse(cssText);
    const transitions: string[] = [];
    let hasFactGridSingleCol = false;
    let hasDemandRowCollapse = false;
    let hasDemandLanesFourCol = false;
    let hasReducedMotion = false;
    let projectNavWarnInk: string | undefined;
    let darkProjectNavWarnInk: string | undefined;

    ast.walkDecls('transition', (d) => {
      transitions.push(d.value.trim());
    });
    ast.walkRules((rule) => {
      const parent = rule.parent?.type === 'atrule' ? `${rule.parent.name}${rule.parent.params}`.replace(/\s/g, '') : '';
      if (parent === '' && rule.selectors.includes('.projectNav')) {
        rule.walkDecls('--warn-ink', (d) => {
          projectNavWarnInk = d.value.trim().toLowerCase();
        });
      }
      if (parent === '' && rule.selectors.includes('.dark .projectNav')) {
        rule.walkDecls('--warn-ink', (d) => {
          darkProjectNavWarnInk = d.value.trim().toLowerCase();
        });
      }
      if (rule.selectors.includes('.factGrid') && parent === 'media(max-width:600px)') {
        rule.walkDecls('grid-template-columns', (d) => {
          if (d.value.replace(/\s/g, '') === 'minmax(0,1fr)') hasFactGridSingleCol = true;
        });
      }
      if (rule.selectors.includes('.demandRow') && parent === 'container(max-width:680px)') {
        rule.walkDecls('grid-template-columns', (d) => {
          if (d.value.replace(/\s/g, '') === 'minmax(0,1fr)auto') hasDemandRowCollapse = true;
        });
      }
      if (rule.selectors.includes('.demandLanes') && parent === '') {
        rule.walkDecls('grid-template-columns', (d) => {
          if (d.value.replace(/\s/g, '') === 'repeat(4,minmax(0,1fr))') hasDemandLanesFourCol = true;
        });
      }
      if (rule.selectors.includes('.peerDot.running') && parent === 'media(prefers-reduced-motion:reduce)') {
        hasReducedMotion = true;
      }
    });

    expect(transitions.some((v) => /\ball\b/i.test(v))).toBe(false);
    expect(hasFactGridSingleCol).toBe(true);
    expect(hasDemandRowCollapse).toBe(true);
    expect(hasDemandLanesFourCol).toBe(true);
    expect(hasReducedMotion).toBe(true);
    expect(projectNavWarnInk).toBe('#7d4908');
    expect(darkProjectNavWarnInk).toBe('#f3c873');

    for (const file of ['TaskSpace.tsx', 'Details.tsx', 'shared.tsx']) {
      const src = readFileSync(join(import.meta.dirname, '..', 'panels', 'task-space', file), 'utf8');
      expect(src, `${file} must not use native <select>`).not.toMatch(/<select[\s>]/);
      expect(src, `${file} must not use window.confirm`).not.toContain('window.confirm');
    }
  });
});

describe('PROJECT-HOME-V3 TaskSpace Demand List & Project Charter Modal', () => {
  it('collapses >3 verified needs_me tasks in DecisionBand, displays Demand List without blackboard fallback, and saves project positioning via modal', async () => {
    const fourTasks = [1, 2, 3, 4].map((n) =>
      makeTask({
        taskId: `tsk_${n}`,
        title: `核验任务 ${n}`,
        status: 'needs_me',
        effectiveStatus: 'needs_me',
        needsMeReason: 'review',
        effectiveNeedsMeReason: 'review',
        verificationStatus: 'passed',
        ownerRoleId: 'role-dev',
        branch: n <= 2 ? 'feat/mobile-adaptation' : 'feat/runtime-cache',
        commitSha: `abc0000${n}`,
        activeChatId: n === 1 ? 'chat-m1' : null
      })
    );

    const board = {
      space: {
        projectKey: '/repo/sidera',
        displayName: 'sidera',
        managerRoleId: null,
        managerChatId: null,
        blackboardMarkdown: '## 旧黑板\n\n这是来自黑板的旧专项摘录。',
        conventions: {
          branchPolicy: 'isolated_no_merge',
          baseBranch: 'main',
          branchPrefix: 'feat/',
          docPaths: [],
          protectedPaths: [],
          verificationCommands: [],
          reviewPolicy: 'code_review'
        },
        roster: { executorRoleId: null, designerRoleId: null, reviewerRoleId: null, verifierRoleId: null },
        projectOverview: { summary: '', milestones: [], notes: [] },
        revision: 4,
        createdAt: '2026-12-15T00:00:00.000Z',
        updatedAt: '2026-12-15T00:00:00.000Z'
      },
      projectOverview: { summary: '', milestones: [], notes: [] },
      currentBranch: 'main',
      isWorktree: false,
      stats: { total: 4, backlog: 0, inProgress: 0, needsMe: 4, done: 0 },
      tasks: fourTasks,
      blackboardShares: [],
      detectedDocPaths: [],
      managerChatPulse: null
    };

    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/api/task-space/board') && init?.method === 'PATCH') {
        return { ok: true, json: async () => ({ ok: true, data: board.space }) };
      }
      if (url.includes('/api/task-space/board')) {
        return { ok: true, json: async () => ({ ok: true, data: board }) };
      }
      return { ok: true, json: async () => ({ ok: true, data: { task: fourTasks[0], space: board.space, handoffs: [], shares: [] } }) };
    });
    vi.stubGlobal('fetch', fetchMock);

    const app = {
      sidebar: true,
      side: vi.fn(),
      openProject: vi.fn(),
      go: vi.fn(),
      invalidate: vi.fn(),
      pulse: 1,
      roles,
      chats: [
        { chatId: 'chat-m1', roleId: 'role-dev', title: 'Mobile Chat', directory: '/wt/mobile', status: 'active', updatedAt: '2026-12-15T10:05:00.000Z' }
      ],
      work: {
        'chat-m1': { git: { repoRoot: '/repo/sidera', branch: 'feat/mobile-adaptation', isWorktree: true } }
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

    // First fold collapses 4 decision items to 3 + expand toggle; expands to 4 on click
    expect(container.querySelectorAll('.focusTask')).toHaveLength(3);
    const expandBtn = [...container.querySelectorAll<HTMLButtonElement>('.focusBand button')].find((b) =>
      b.textContent?.includes('展开其余 1 项待决定')
    )!;
    click(expandBtn);
    expect(container.querySelectorAll('.focusTask')).toHaveLength(4);

    // Demand List displays 2 synthesized branch demands (never 100% progress bar, never blackboard)
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
    expect(container.querySelectorAll('.demandRow')).toHaveLength(2);
    expect(container.textContent).not.toContain('旧专项摘录');

    // Open `项目资料与红线` modal -> zero blackboard fallback; edit & save durable project summary
    const charterBtn = [...container.querySelectorAll<HTMLButtonElement>('.headActionBtn')].find((b) =>
      b.textContent?.includes('项目资料与红线')
    )!;
    click(charterBtn);
    const modal = document.body.querySelector('.modal[aria-label="项目资料与红线"]')!;
    expect(modal.textContent).not.toContain('摘自共享黑板');
    expect(modal.textContent).not.toContain('旧专项摘录');

    const editBtn = [...modal.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('编辑项目定位')
    )!;
    click(editBtn);
    const textarea = modal.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(textarea.value).toBe('');
    flushSync(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(textarea, '新的项目全局定位');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const saveBtn = [...modal.querySelectorAll<HTMLButtonElement>('button.primary')].find((b) =>
      b.textContent?.includes('保存定位')
    )!;
    click(saveBtn);
    await tick();
    const patchCall = fetchMock.mock.calls.find(
      ([u, init]) => String(u).includes('/api/task-space/board') && init?.method === 'PATCH'
    );
    expect(JSON.parse(String(patchCall![1].body))).toEqual({
      project: '/repo/sidera',
      expectedRevision: 4,
      projectOverview: { summary: '新的项目全局定位' }
    });
  });

  it('supports milestones ledger creation/deletion inside ProjectCharterModal without single-task auto-promote spam, and lists inbox demands', async () => {
    const verifiedTask = makeTask({
      taskId: 'tsk_done',
      title: '完成项目主页',
      status: 'done',
      effectiveStatus: 'done',
      verificationStatus: 'passed',
      branch: 'feat/project-home',
      commitSha: '99887766',
      verificationSummary: '六道门禁通过'
    });
    const board = {
      space: {
        projectKey: '/repo/sidera',
        displayName: 'sidera',
        managerRoleId: null,
        managerChatId: null,
        blackboardMarkdown: '',
        conventions: { branchPolicy: 'verify_then_merge', baseBranch: 'main', branchPrefix: 'feat/', docPaths: [], protectedPaths: [], verificationCommands: [], reviewPolicy: 'none' },
        roster: { executorRoleId: null, designerRoleId: null, reviewerRoleId: null, verifierRoleId: null },
        projectOverview: {
          summary: '已填写总览',
          milestones: [
            { id: 'ms_1', title: 'M1 封板', status: 'locked_pass', branch: 'main', commitSha: '12345678', summary: '全部通过', updatedAt: '2026-12-14T10:00:00.000Z' }
          ],
          notes: [
            { id: 'nt_1', text: '旧备忘', resolved: false, createdAt: '2026-12-14T09:00:00.000Z' }
          ]
        },
        revision: 2,
        createdAt: '2026-12-15T00:00:00.000Z',
        updatedAt: '2026-12-15T00:00:00.000Z'
      },
      projectOverview: {
        summary: '已填写总览',
        milestones: [
          { id: 'ms_1', title: 'M1 封板', status: 'locked_pass', branch: 'main', commitSha: '12345678', summary: '全部通过', updatedAt: '2026-12-14T10:00:00.000Z' }
        ],
        notes: [
          { id: 'nt_1', text: '旧备忘', resolved: false, createdAt: '2026-12-14T09:00:00.000Z' }
        ]
      },
      currentBranch: 'main',
      isWorktree: false,
      stats: { total: 1, backlog: 0, inProgress: 0, needsMe: 0, done: 1 },
      tasks: [verifiedTask],
      blackboardShares: [],
      detectedDocPaths: [],
      managerChatPulse: null
    };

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

    const app = {
      sidebar: true,
      side: vi.fn(),
      openProject: vi.fn(),
      go: vi.fn(),
      invalidate: vi.fn(),
      pulse: 1,
      roles,
      chats: [],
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

    // Open `项目资料与红线` modal -> MilestoneLedger renders without single-task promote spam
    const charterBtn = [...container.querySelectorAll<HTMLButtonElement>('.headActionBtn')].find((b) =>
      b.textContent?.includes('项目资料与红线')
    )!;
    click(charterBtn);
    const modal = document.body.querySelector('.modal[aria-label="项目资料与红线"]')!;
    expect(modal.textContent).toContain('M1 封板');
    expect(modal.textContent).toContain('LOCKED_PASS');
    expect(modal.textContent).not.toContain('收入账本');

    // Add a major milestone
    const addMsBtn = [...modal.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('新增里程碑')
    )!;
    click(addMsBtn);
    const titleInput = modal.querySelector<HTMLInputElement>('input[placeholder*="M3"]')!;
    flushSync(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(titleInput, 'M2 封板');
      titleInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const submitMsBtn = [...modal.querySelectorAll<HTMLButtonElement>('.inlineEditorCard button.primary')][0]!;
    click(submitMsBtn);
    await tick();
    expect(patches.at(-1).projectOverview.milestones[0]).toMatchObject({ title: 'M2 封板', status: 'planned' });

    // Delete milestone via ConfirmHost
    const delBtn = modal.querySelector<HTMLButtonElement>('button[aria-label="删除里程碑：M1 封板"]')!;
    click(delBtn);
    await tick();
    const confirmBtn = document.body.querySelector<HTMLButtonElement>('.confirmBox button.primary')!;
    click(confirmBtn);
    await tick();
    expect(patches.at(-1).projectOverview.milestones).toEqual([]);
    click(modal.querySelector<HTMLButtonElement>('button[aria-label="关闭弹窗"]')!);

    // Switch to `待整理备忘` tab -> displays synthesized unresolved legacy note
    const inboxTab = [...container.querySelectorAll<HTMLButtonElement>('.homeTabsBar .tabs button')].find((b) =>
      b.textContent?.includes('待整理备忘')
    )!;
    click(inboxTab);
    expect(container.textContent).toContain('旧备忘');
  });
});

describe('PROJECT-HOME-V3 Details Read-First Editorial Sheet', () => {
  it('opens in read-first inspection mode with rendered markdown, copyable SHA, clickable dep pill, edit toggle, quick transition, and timeline cards', async () => {
    const depTask = makeTask({
      taskId: 'tsk_dep',
      title: '已完成前置',
      status: 'done',
      effectiveStatus: 'done'
    });
    const mainTask = makeTask({
      taskId: 'tsk_main',
      title: '重设计任务详情抽屉',
      category: 'feature',
      status: 'in_progress',
      effectiveStatus: 'in_progress',
      ownerRoleId: 'role-dev',
      activeChatId: 'chat-dev-1',
      branch: 'feat/project-home',
      worktreePath: '/wt/feat-project-home',
      subtopic: '项目主页',
      commitSha: 'abcdef1234567890',
      dependsOnTaskIds: ['tsk_dep'],
      goalSummary: '实现 **阅读优先** 的详情页',
      progressSummary: '- 已完成 Metadata 网格',
      verificationStatus: 'passed',
      verificationSummary: '通过 `npm run build` 验证',
      revision: 5,
      pulse: { chatId: 'chat-dev-1', exists: true, archived: false, title: 'Dev', runState: 'running', sessionDetached: false }
    });
    const space = { projectKey: '/repo/sidera', displayName: 'sidera', roster: {}, conventions: {} };
    const handoffs = [
      {
        handoffId: 'hof_1',
        taskId: 'tsk_main',
        projectKey: '/repo/sidera',
        kind: 'role_relay',
        fromActor: 'Manager',
        toRoleId: 'role-rev',
        fromChatId: null,
        toChatId: 'chat-rev-1',
        worktreePath: '/wt/feat-project-home',
        branch: 'feat/project-home',
        note: '请重点审查 **边界条件**',
        shareId: 'shr_1',
        createdAt: '2026-12-15T09:30:00.000Z'
      }
    ];

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { writable: true, value: { writeText } });

    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') {
        return { ok: true, json: async () => ({ ok: true, data: { ...mainTask, status: 'done', effectiveStatus: 'done' } }) };
      }
      if (url.includes('tsk_dep')) {
        return { ok: true, json: async () => ({ ok: true, data: { task: depTask, space, handoffs: [], shares: [] } }) };
      }
      return { ok: true, json: async () => ({ ok: true, data: { task: mainTask, space, handoffs, shares: [] } }) };
    });
    vi.stubGlobal('fetch', fetchMock);

    const go = vi.fn();
    const onSelectTask = vi.fn();
    const app = { go, invalidate: vi.fn(), pulse: 1, roles, chats: [], work: {} };

    flushSync(() => {
      root.render(
        <ctx.Provider value={app}>
          <Details task={mainTask} tasks={[depTask, mainTask]} close={vi.fn()} onSelectTask={onSelectTask} />
        </ctx.Provider>
      );
    });
    await tick();

    const sheet = document.body.querySelector('.modal.sheet')!;
    // Read-first: zero stacked form inputs/textareas/selects on open!
    expect(sheet.querySelectorAll('input,textarea,select')).toHaveLength(0);
    expect(sheet.querySelector('.detailTitle')?.textContent).toBe('重设计任务详情抽屉');
    expect(sheet.querySelector('.factGrid')?.textContent).toContain('全栈开发');
    expect(sheet.querySelector('.factGrid')?.textContent).toContain('运行中');
    expect(sheet.querySelector('.factGrid')?.textContent).toContain('feat/project-home');
    expect(sheet.querySelector('.factGrid')?.textContent).toContain('核验状态');
    expect(sheet.querySelector('.factGrid')?.textContent).toContain('前置依赖任务');
    // Rendered markdown (<strong>, <code>)
    expect(sheet.querySelector('.proseBody strong')?.textContent).toBe('阅读优先');
    expect(sheet.querySelector('.verifyLedger.is-passed code')?.textContent).toBe('npm run build');

    // Copy commit SHA
    const copyBtn = sheet.querySelector<HTMLButtonElement>('.commitCopyBtn')!;
    click(copyBtn);
    await tick();
    expect(writeText).toHaveBeenCalledWith('abcdef1234567890');

    // Open role chat
    const openChatBtn = [...sheet.querySelectorAll<HTMLButtonElement>('.factAction')].find((b) =>
      b.textContent?.includes('打开对话')
    )!;
    click(openChatBtn);
    expect(go).toHaveBeenCalledWith('chats/chat-dev-1');

    // Click dependency pill
    const depPill = sheet.querySelector<HTMLButtonElement>('.depPill.depReady')!;
    click(depPill);
    expect(onSelectTask).toHaveBeenCalledWith(depTask);

    // Quick status transition button -> 标记完成
    const doneBtn = [...sheet.querySelectorAll<HTMLButtonElement>('.inspectFoot button.primary')].find((b) =>
      b.textContent?.includes('标记完成')
    )!;
    click(doneBtn);
    await tick();
    const patchCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(JSON.parse(String(patchCall![1].body))).toEqual({
      expectedRevision: 5,
      status: 'done',
      needsMeReason: null
    });

    // Toggle into Edit mode & back to Inspection mode
    const editBtn = sheet.querySelector<HTMLButtonElement>('.editToggleBtn')!;
    click(editBtn);
    expect(sheet.querySelectorAll('input,textarea').length).toBeGreaterThan(3);
    click(editBtn);
    expect(sheet.querySelectorAll('input,textarea')).toHaveLength(0);

    // Handoff timeline cards
    const historyTab = [...sheet.querySelectorAll<HTMLButtonElement>('.tabs button')].find((b) =>
      b.textContent?.includes('交手记录')
    )!;
    click(historyTab);
    const card = sheet.querySelector('.timelineCard')!;
    expect(card.textContent).toContain('角色接力');
    expect(card.textContent).toContain('Manager');
    expect(card.textContent).toContain('代码审查');
    expect(card.querySelector('.timelineNote strong')?.textContent).toBe('边界条件');
    expect(card.textContent).toContain('feat/project-home');
    const shareJump = [...card.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('查看共享对话')
    )!;
    click(shareJump);
    expect(sheet.textContent).toContain('暂无共享对话');
  });
});
