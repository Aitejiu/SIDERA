// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, type AtRule } from 'postcss';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { ConfirmHost, ctx } from '../shared/core';
import { ROLE_PRESETS } from '../panels/roles/rolePresets';
import { Studio } from '../shell/StudioRouter';
import { TaskSpace } from '../panels/task-space/TaskSpace';
import { Details } from '../panels/task-space/Details';
import { dedupeDemandParticipants, normalizeBoardDemands, type DemandView } from '../panels/task-space/shared';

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

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  return [parseInt(full.slice(0, 2), 16), parseInt(full.slice(2, 4), 16), parseInt(full.slice(4, 6), 16)];
}
function luminance([r, g, b]: [number, number, number]): number {
  const toLin = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
}
function contrastRatio(fg: string, bg: string): number {
  const l1 = luminance(hexToRgb(fg));
  const l2 = luminance(hexToRgb(bg));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}
function mixHex(a: string, pctA: number, b: string): string {
  const ra = hexToRgb(a);
  const rb = hexToRgb(b);
  const w = pctA / 100;
  const m = [0, 1, 2].map((i) => Math.round(ra[i]! * w + rb[i]! * (1 - w)));
  return '#' + m.map((v) => v.toString(16).padStart(2, '0')).join('');
}

const roles = [
  { roleId: 'role-mgr', name: '项目总管', avatar: 'pixel:manager', archived: false, permissionMode: 'full-access', studioAuthority: true, runtimeConfigId: 'rc-1', resources: [], runnable: true },
  { roleId: 'role-dev', name: '全栈开发', avatar: 'pixel:coder', archived: false, permissionMode: 'full-access', studioAuthority: false, runtimeConfigId: 'rc-1', resources: [], runnable: true },
  { roleId: 'role-ui', name: 'UI 设计', avatar: 'pixel:designer', archived: false, permissionMode: 'full-access', studioAuthority: false, runtimeConfigId: 'rc-1', resources: [], runnable: true },
  { roleId: 'role-rev', name: '代码审查', avatar: 'pixel:reviewer', archived: false, permissionMode: 'plan', studioAuthority: false, runtimeConfigId: 'rc-1', resources: [], runnable: true },
  { roleId: 'role-qa', name: '测试验证', avatar: 'pixel:qa', archived: false, permissionMode: 'full-access', studioAuthority: false, runtimeConfigId: 'rc-1', resources: [], runnable: true },
  { roleId: 'role-eph', name: '临时性能专家', avatar: 'pixel:researcher', archived: false, permissionMode: 'full-access', studioAuthority: false, runtimeConfigId: 'rc-1', resources: [], runnable: true }
];

function makeDemand(overrides: Partial<DemandView> = {}): DemandView {
  return {
    demandId: 'dmd_0000000000000001',
    projectKey: '/repo/sidera',
    title: '默认需求',
    status: 'active',
    effectiveStatus: 'active',
    nextStepText: '继续推进实现',
    nextStepOwner: 'agent',
    nextStepUpdatedAt: '2026-12-15T10:00:00.000Z',
    briefMarkdown: '## 目标\n完成本需求。',
    planSummary: '',
    mergeSummary: '',
    leadRoleId: 'role-dev',
    leadRoleName: '全栈开发',
    branches: ['feat/default'],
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
    revision: 1,
    archivedAt: null,
    createdAt: '2026-12-15T09:00:00.000Z',
    updatedAt: '2026-12-15T10:00:00.000Z',
    ...overrides
  };
}

function makeTask(overrides: Record<string, any> = {}) {
  return {
    taskId: 'tsk_1',
    projectKey: '/repo/sidera',
    demandId: null,
    title: '子任务 1',
    category: 'feature',
    status: 'in_progress',
    effectiveStatus: 'in_progress',
    needsMeReason: null,
    effectiveNeedsMeReason: null,
    goalSummary: '目标',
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
    createdAt: '2026-12-15T09:00:00.000Z',
    updatedAt: '2026-12-15T10:00:00.000Z',
    pulse: null,
    sessionDetached: false,
    dependencyState: { total: 0, completed: 0, ready: true, blockingTitles: [] },
    ...overrides
  };
}

function makeBoard(overrides: Record<string, any> = {}) {
  const overview = overrides.projectOverview ?? {
    summary: '',
    milestones: [{ id: 'ms_1', title: 'v1.0 封板', status: 'locked_pass', branch: 'main', commitSha: '12345678', summary: '核心发布', updatedAt: '2026-12-10T00:00:00.000Z' }],
    notes: [],
    workstreams: []
  };
  return {
    space: {
      projectKey: '/repo/sidera',
      displayName: 'SIDERA',
      managerRoleId: 'role-mgr',
      managerChatId: 'chat-mgr',
      blackboardMarkdown: '# 旧手机端专项\n禁合入 main，仅改 ui-redesign/src',
      conventions: {
        branchPolicy: 'verify_then_merge',
        baseBranch: 'main',
        branchPrefix: 'feat/',
        docPaths: ['ARCHITECTURE.md'],
        protectedPaths: ['packages/**'],
        verificationCommands: ['npm run build'],
        reviewPolicy: 'code_review',
        autonomyMode: 'plan_then_merge_gate',
        ...(overrides.conventions ?? {})
      },
      roster: { executorRoleId: 'role-qa', designerRoleId: null, reviewerRoleId: null, verifierRoleId: null },
      projectOverview: overview,
      revision: overrides.revision ?? 10,
      createdAt: '2026-12-15T00:00:00.000Z',
      updatedAt: '2026-12-15T10:00:00.000Z'
    },
    projectOverview: overview,
    currentBranch: 'main',
    isWorktree: false,
    stats: overrides.stats ?? { total: 4, backlog: 0, inProgress: 0, needsMe: 0, done: 4 },
    tasks: overrides.tasks ?? [],
    demands: overrides.demands ?? [],
    agentPool: overrides.agentPool ?? {
      config: {
        mode: 'all_active',
        allowedRoleIds: [],
        recruitingPolicy: 'confirm_permanent_allow_ephemeral',
        defaultReviewerRoleId: 'role-rev',
        defaultVerifierRoleId: 'role-qa'
      },
      members: roles.filter((r) => r.roleId !== 'role-eph').map((r) => ({
        roleId: r.roleId,
        name: r.name,
        avatar: r.avatar,
        permissionMode: r.permissionMode,
        studioAuthority: r.studioAuthority,
        archived: false,
        isEphemeral: false,
        ephemeralDemandId: null,
        activeDemandCount: r.roleId === 'role-dev' ? 2 : 0
      })),
      ephemeralRoles: [
        { roleId: 'role-eph', name: '临时性能专家', avatar: 'pixel:researcher', demandId: 'dmd_b', demandTitle: '需求 B 共享分支', archived: false }
      ]
    },
    demandCounts: overrides.demandCounts,
    blackboardShares: [],
    detectedDocPaths: ['ARCHITECTURE.md', 'AGENTS.md', 'REVIEW.md'],
    managerChatPulse: { chatId: 'chat-mgr', exists: true, archived: false, title: 'Manager', runState: 'idle', sessionDetached: false }
  };
}

function makeApp(overrides: Record<string, any> = {}) {
  return {
    sidebar: true,
    side: vi.fn(),
    openProject: vi.fn(),
    go: vi.fn(),
    refresh: vi.fn().mockResolvedValue(undefined),
    invalidate: vi.fn(),
    fresh: vi.fn(),
    pop: vi.fn(),
    close: vi.fn(),
    pulse: 1,
    section: 'roles',
    key: 'role-mgr',
    seed: {},
    roles,
    configs: [{ runtimeConfigId: 'rc-1', runtimeId: 'rt-1', model: { providerId: 'google', modelId: 'gemini-4' } }],
    rt: [{ runtimeId: 'rt-1', kind: 'antigravity', version: '1.0', brand: { name: 'Antigravity' }, capabilities: { permissionModes: { status: 'supported', constraints: { supportedModes: ['full-access', 'plan'] } } } }],
    res: [],
    prefs: {},
    keys: [],
    chats: [
      { chatId: 'chat-mgr', roleId: 'role-mgr', title: 'Manager', directory: '/repo/sidera', status: 'active', revision: 1 }
    ],
    work: {},
    summaries: [],
    ...overrides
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

describe('DEMAND-SPACE-V2 helpers, participant deduplication & fallback projection', () => {
  it('strictly deduplicates participants by roleId and ignores archived/detached paused_error pulses', () => {
    const deduped = dedupeDemandParticipants(
      [
        {
          roleId: 'role-dev',
          roleName: '全栈开发',
          isLead: true,
          duties: ['负责人'],
          activeState: 'paused_error',
          assignedTaskCount: 1,
          completedTaskCount: 1,
          sessions: [
            { chatId: 'c1', title: '会话 1', branch: 'feat/a', archived: true, runState: 'paused_error', updatedAt: '2026-12-15T08:00:00Z' },
            { chatId: 'c2', title: '会话 2', branch: 'feat/b', archived: true, runState: 'paused_error', updatedAt: '2026-12-15T09:00:00Z' }
          ]
        },
        {
          roleId: 'role-dev',
          duties: ['执行子任务 (2)'],
          activeState: 'idle',
          assignedTaskCount: 2,
          completedTaskCount: 2,
          sessions: [
            { chatId: 'c2', title: '会话 2', branch: 'feat/b', archived: true, runState: 'paused_error', updatedAt: '2026-12-15T09:00:00Z' },
            { chatId: 'c3', title: '会话 3', branch: 'feat/c', archived: true, runState: 'idle', updatedAt: '2026-12-15T10:00:00Z' }
          ]
        }
      ],
      roles,
      { archived: false }
    );

    expect(deduped).toHaveLength(1);
    expect(deduped[0]!.roleId).toBe('role-dev');
    expect(deduped[0]!.isLead).toBe(true);
    expect(deduped[0]!.duties).toEqual(['负责人', '执行子任务 (2)']);
    expect(deduped[0]!.sessions).toHaveLength(3);
    expect(deduped[0]!.activeState).toBe('archived');
  });

  it('synthesizes demands when data.demands is absent without ever leaking blackboardMarkdown', () => {
    const board = makeBoard({
      demands: undefined,
      projectOverview: {
        summary: '',
        milestones: [],
        notes: [
          { id: 'n1', text: '调研离线缓存', resolved: false, createdAt: '2026-12-15T10:00:00Z' },
          { id: 'n2', text: '已处理备忘', resolved: true, createdAt: '2026-12-14T10:00:00Z' }
        ],
        workstreams: [
          { key: 'branch:feat/mobile', branch: 'feat/mobile', subtopic: '移动端适配', title: '移动端适配', gateState: 'merged_archived', archivedAt: '2026-12-14T12:00:00Z', updatedAt: '2026-12-14T12:00:00Z' }
        ]
      },
      tasks: [
        makeTask({ taskId: 't_err', title: '历史任务', branch: 'feat/mobile', status: 'done', effectiveStatus: 'done', sessionDetached: true, pulse: { runState: 'paused_error' } }),
        makeTask({ taskId: 't_free', title: '独立小需求', status: 'in_progress', effectiveStatus: 'in_progress' })
      ]
    });
    delete (board as any).demands;

    const { demands, counts } = normalizeBoardDemands(makeApp(), board);
    expect(counts).toEqual({ active: 1, inbox: 1, archived: 1, needsHuman: 0 });
    expect(demands.every((d) => !d.briefMarkdown.includes('旧手机端专项'))).toBe(true);
    const archived = demands.find((d) => d.status === 'archived')!;
    expect(archived.effectiveStatus).toBe('archived');
    const inbox = demands.find((d) => d.status === 'inbox')!;
    expect(inbox.title).toBe('调研离线缓存');
  });
});

describe('DEMAND-SPACE-V2 Home, Decision Band, Kanban, Workspace & Modals', () => {
  it('retires legacy clutter, shows calm empty active state, and enforces WCAG/static redlines', async () => {
    const board = makeBoard({ demands: [] });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, data: board }) }));

    flushSync(() => {
      root.render(
        <ctx.Provider value={makeApp()}>
          <ConfirmHost />
          <TaskSpace project="/repo/sidera" />
        </ctx.Provider>
      );
    });
    await tick();

    expect(container.querySelector('.toolsPanel')).toBeNull();
    expect(container.querySelector('button[aria-label*="班底"]')).toBeNull();
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
    expect(container.querySelector('.focusBand')).toBeNull();
    expect(container.querySelector('.managerJump')?.getAttribute('aria-label')).toBe('打开 Manager 对话');
    const text = container.textContent ?? '';
    expect(text).not.toContain('并行推进');
    expect(text).not.toContain('问题与备忘池');
    expect(text).not.toContain('项目宪章与演进账');
    expect(text).not.toContain('项目共享黑板');
    expect(text).not.toContain('项目协作班底');
    expect(text).not.toContain('旧手机端专项');
    expect(text).toContain('当前无进行中需求');
    expect(text).not.toContain('100%');
  });

  it('handles 3 parallel demands, Kanban 4 columns, decision band collapse + proposedRoles selection, and unified 3-way NewDemandModal', async () => {
    const dA = makeDemand({
      demandId: 'dmd_a',
      title: '需求 A 三分支改造',
      status: 'awaiting_plan',
      effectiveStatus: 'awaiting_plan',
      branches: ['feat/a1', 'feat/a2', 'feat/a3'],
      allowPaths: ['packages/runtime/**'],
      planSummary: '先升级接口，再补测试',
      proposedRoles: [
        { draftId: 'dr_1', name: '安全审计官', permissionMode: 'plan', description: '只读审计权限边界' },
        { draftId: 'dr_2', name: '压测工程师', permissionMode: 'full-access' }
      ],
      taskStats: { total: 5, completed: 2, inProgress: 2, needsMe: 0, verified: 2 },
      revision: 3
    });
    const dB = makeDemand({
      demandId: 'dmd_b',
      title: '需求 B 共享分支',
      status: 'awaiting_merge',
      effectiveStatus: 'awaiting_merge',
      branches: ['feat/a1'],
      mergeCommitSha: 'deadbeef1234',
      mergeSummary: '六道门禁全绿',
      ephemeralRoleIds: ['role-eph'],
      participants: [
        {
          roleId: 'role-dev',
          roleName: '全栈开发',
          roleAvatar: 'pixel:coder',
          permissionMode: 'full-access',
          isLead: true,
          isEphemeral: false,
          duties: ['负责人', '执行子任务 (1)'],
          activeState: 'idle',
          assignedTaskCount: 1,
          completedTaskCount: 0,
          sessions: [
            { chatId: 'c_b1', title: 'B 主会话', branch: 'feat/a1', archived: false, runState: 'idle', updatedAt: '2026-12-15T10:00:00Z' },
            { chatId: 'c_b2', title: 'B 辅会话', branch: 'feat/a1', archived: false, runState: 'idle', updatedAt: '2026-12-15T09:00:00Z' },
            { chatId: 'c_b3', title: 'B 历史会话', branch: 'feat/a1', archived: true, runState: 'paused_error', updatedAt: '2026-12-15T08:00:00Z' }
          ]
        },
        {
          roleId: 'role-eph',
          roleName: '临时性能专家',
          roleAvatar: 'pixel:researcher',
          permissionMode: 'full-access',
          isLead: false,
          isEphemeral: true,
          duties: ['性能分析'],
          activeState: 'idle',
          assignedTaskCount: 0,
          completedTaskCount: 0,
          sessions: []
        }
      ],
      taskIds: ['tsk_b1', 'tsk_b2'],
      taskStats: { total: 2, completed: 0, inProgress: 0, needsMe: 2, verified: 0 },
      revision: 4
    });
    const dC = makeDemand({
      demandId: 'dmd_c',
      title: '需求 C 无代码调研',
      status: 'active',
      effectiveStatus: 'active',
      branches: [],
      leadRoleId: null,
      leadRoleName: null,
      taskStats: { total: 0, completed: 0, inProgress: 0, needsMe: 0, verified: 0 }
    });
    const dInbox = makeDemand({ demandId: 'dmd_in', title: '零散想法：加暗色截图', status: 'inbox', effectiveStatus: 'inbox', branches: [], revision: 2 });
    const dArch = makeDemand({ demandId: 'dmd_old', title: '全站移动端适配', status: 'archived', effectiveStatus: 'archived', branches: ['feat/m1', 'feat/m2'], mergeCommitSha: 'cafebabe99', archivedAt: '2026-12-14T12:00:00Z', taskStats: { total: 4, completed: 4, inProgress: 0, needsMe: 0, verified: 4 } });

    const tB1 = makeTask({ taskId: 'tsk_b1', demandId: 'dmd_b', title: '确认缓存上限', status: 'in_progress', effectiveStatus: 'needs_me', effectiveNeedsMeReason: 'question' });
    const tB2 = makeTask({ taskId: 'tsk_b2', demandId: 'dmd_b', title: '确认超时阈值', status: 'in_progress', effectiveStatus: 'needs_me', effectiveNeedsMeReason: 'question' });

    const board = makeBoard({ demands: [dA, dB, dC, dInbox, dArch], tasks: [tB1, tB2] });
    const calls: { url: string; method: string; body?: any }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ url: String(url), method, body });
        return { ok: true, json: async () => ({ ok: true, data: method === 'GET' ? board : { ok: true } }) };
      })
    );

    const app = makeApp();
    flushSync(() => {
      root.render(
        <ctx.Provider value={app}>
          <ConfirmHost />
          <TaskSpace project="/repo/sidera" />
        </ctx.Provider>
      );
    });
    await tick();

    // Demand-unit counts on primary tabs
    const tabBtns = [...container.querySelectorAll<HTMLButtonElement>('.homeTabsBar .tabs button')];
    expect(tabBtns.map((b) => b.textContent)).toEqual(['进行中3', '待整理备忘1', '已完结历史1']);

    // 4 decision items total (1 merge + 1 plan + 2 blocked tasks) -> first fold shows 3 + expand toggle
    expect(container.querySelectorAll('.focusBand .focusTask')).toHaveLength(3);
    const expandDecisions = [...container.querySelectorAll<HTMLButtonElement>('.focusBand button')].find((b) =>
      b.textContent?.includes('展开其余 1 项待决定')
    )!;
    click(expandDecisions);
    expect(container.querySelectorAll('.focusBand .focusTask')).toHaveLength(4);

    // Blocked task shows parent demand badge
    const refChips = [...container.querySelectorAll('.demandRefChip')];
    expect(refChips.some((c) => c.textContent?.includes('需求 B 共享分支'))).toBe(true);

    // Plan gate proposedRoles checkboxes (both checked by default -> uncheck dr_2 -> approve)
    const planGate = [...container.querySelectorAll('.focusGate')].find((g) => g.textContent?.includes('需求 A 三分支改造'))!;
    const cbs = [...planGate.querySelectorAll<HTMLInputElement>('.proposedRoleRow input[type="checkbox"]')];
    expect(cbs).toHaveLength(2);
    expect(cbs.every((c) => c.checked)).toBe(true);
    click(cbs[1]!);
    click([...planGate.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('批准开干'))!);
    await tick();
    expect(calls.find((c) => c.url === '/api/task-space/demands/dmd_a/gate')?.body).toEqual({
      action: 'approve_plan',
      expectedRevision: 3,
      approvedRoleDraftIds: ['dr_1']
    });
    expect(app.refresh).toHaveBeenCalled();

    // Merge gate approve
    const mergeGate = [...container.querySelectorAll('.focusGate')].find((g) => g.textContent?.includes('需求 B 共享分支'))!;
    click([...mergeGate.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('批准合入并归档'))!);
    await tick();
    expect(calls.find((c) => c.url === '/api/task-space/demands/dmd_b/gate')?.body).toEqual({
      action: 'approve_merge',
      expectedRevision: 4
    });

    // List rows check: 3 active demands (3 分支, 1 分支, 无分支 / 直推)
    const rows = [...container.querySelectorAll('.demandRow')];
    expect(rows).toHaveLength(3);
    expect(rows.some((r) => r.textContent?.includes('3 分支') && r.textContent?.includes('2/5'))).toBe(true);
    expect(rows.some((r) => r.textContent?.includes('无分支') && r.textContent?.includes('直推') && r.textContent?.includes('待认领'))).toBe(true);

    // Switch to Kanban -> 4 Demand columns, 0 flat subtask rows (.taskRow)
    const kanbanBtn = [...container.querySelectorAll<HTMLButtonElement>('.demandFilterTools .seg button')].find((b) =>
      b.textContent?.includes('看板')
    )!;
    click(kanbanBtn);
    const lanes = [...container.querySelectorAll('.demandLane')];
    expect(lanes).toHaveLength(4);
    expect(lanes.map((l) => l.querySelector('.demandLaneHead b')?.textContent)).toEqual([
      '待整理',
      '进行中',
      '待我决定 / 受阻',
      '已完结'
    ]);
    expect(container.querySelectorAll('.demandCard')).toHaveLength(5);
    expect(container.querySelectorAll('.demandLanes .taskRow')).toHaveLength(0);

    // Inbox tab: 1-click promote & convert to subtask
    click(tabBtns[1]!);
    expect(container.querySelectorAll('.demandRow')).toHaveLength(1);
    const promoteBtn = [...container.querySelectorAll<HTMLButtonElement>('.demandInboxActions button')].find((b) =>
      b.textContent?.includes('交给 Manager 立项')
    )!;
    click(promoteBtn);
    await tick();
    expect(calls.find((c) => c.url === '/api/task-space/demands/dmd_in' && c.method === 'PATCH')?.body).toEqual({
      expectedRevision: 2,
      status: 'active',
      nextStepOwner: 'manager'
    });

    const convertBtn = [...container.querySelectorAll<HTMLButtonElement>('.demandInboxActions button')].find((b) =>
      b.textContent?.includes('转为在途需求子任务')
    )!;
    click(convertBtn);
    const convertModal = document.body.querySelector('.modal[aria-label="转为在途需求子任务"]')!;
    click(convertModal.querySelector<HTMLButtonElement>('.modalFoot button.primary')!);
    await tick();
    expect(calls.some((c) => c.url === '/api/task-space/tasks' && c.method === 'POST' && c.body?.title === '零散想法：加暗色截图' && Boolean(c.body?.demandId))).toBe(true);
    expect(calls.some((c) => c.url === '/api/task-space/demands/dmd_in/gate' && c.body?.action === 'archive')).toBe(true);

    // Unified 3-way NewDemandModal: 1) active, 2) inbox, 3) subtask
    const openNew = () => click(container.querySelector<HTMLButtonElement>('.headPrimaryBtn')!);
    openNew();
    let newModal = document.body.querySelector('.modal[aria-label="新建录入"]')!;
    setInputValue(newModal.querySelector<HTMLInputElement>('input')!, '新需求一');
    click(newModal.querySelector<HTMLButtonElement>('.modalFoot button.primary')!);
    await tick();
    expect(calls.at(-1)?.url).toBe('/api/task-space/demands');
    expect(calls.at(-1)?.body).toMatchObject({ title: '新需求一', status: 'active', dispatchToManager: true });

    openNew();
    newModal = document.body.querySelector('.modal[aria-label="新建录入"]')!;
    click([...newModal.querySelectorAll<HTMLButtonElement>('.destOption')][1]!);
    setInputValue(newModal.querySelector<HTMLInputElement>('input')!, '备忘一条');
    click(newModal.querySelector<HTMLButtonElement>('.modalFoot button.primary')!);
    await tick();
    expect(calls.at(-1)?.body).toMatchObject({ title: '备忘一条', status: 'inbox', dispatchToManager: false });

    openNew();
    newModal = document.body.querySelector('.modal[aria-label="新建录入"]')!;
    click([...newModal.querySelectorAll<HTMLButtonElement>('.destOption')][2]!);
    setInputValue(newModal.querySelector<HTMLInputElement>('input[placeholder]')!, '补充子任务');
    click(newModal.querySelector<HTMLButtonElement>('.modalFoot button.primary')!);
    await tick();
    expect(calls.at(-1)?.url).toBe('/api/task-space/tasks');
    expect(calls.at(-1)?.body).toMatchObject({ title: '补充子任务', demandId: 'dmd_b' });
  });

  it('keeps homeTabsBar toolbar horizontal: removes grow spacer/wrap class, orders search/branch/seg, and eliminates cyclic percentage CSS', async () => {
    const board = makeBoard({
      demands: [
        makeDemand({ demandId: 'dmd_f1', title: '筛选需求 A', branches: ['feat/a', 'feat/b'] }),
        makeDemand({ demandId: 'dmd_f2', title: '筛选需求 B', branches: [] })
      ]
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, data: board }) }));
    flushSync(() => {
      root.render(
        <ctx.Provider value={makeApp()}>
          <ConfirmHost />
          <TaskSpace project="/repo/sidera" />
        </ctx.Provider>
      );
    });
    await tick();

    const bar = container.querySelector('.homeTabsBar') as HTMLElement;
    expect(bar).not.toBeNull();
    expect(bar.querySelector('span.grow')).toBeNull();
    expect([...bar.children].some((el) => el.tagName === 'SPAN' && el.classList.contains('grow'))).toBe(false);
    const tools = container.querySelector('.demandFilterTools') as HTMLElement;
    expect(tools).not.toBeNull();
    expect(tools.classList.contains('wrap')).toBe(false);
    const ordered = [...tools.children].map((el) =>
      el.classList.contains('search') ? 'search' : el.classList.contains('anchor') ? 'branch' : el.classList.contains('seg') ? 'seg' : el.tagName
    );
    expect(ordered).toEqual(['search', 'branch', 'seg']);
    expect(tools.querySelector('.search input[aria-label="筛选需求或分支"]')).not.toBeNull();
    expect(tools.querySelector('.anchor .pick.branchFilterBtn')).not.toBeNull();
    expect([...tools.querySelectorAll('.seg button')].map((b) => b.textContent)).toEqual(['列表', '看板']);

    const cssText = readFileSync(join(import.meta.dirname, '..', 'panels', 'task-space', 'space.css'), 'utf8');
    const ast = parse(cssText);
    let baseToolsDisplay = '';
    let baseToolsDirection = '';
    let baseToolsWrap = '';
    let baseSearchWidth = '';
    let baseSearchInputWidth = '';
    let baseSegFlex = '';
    let tabletSearchWidth = '';
    let mobile600ToolsSelectors: string[] = [];
    let container720ToolsFlex = '';
    let container720SearchFlex = '';
    let container330Wrap = false;
    ast.walkRules((rule) => {
      const parent = rule.parent?.type === 'atrule' ? `${rule.parent.name}${rule.parent.params}`.replace(/\s/g, '') : '';
      if (parent === '' && rule.selectors.includes('.demandFilterTools')) {
        rule.walkDecls('display', (d) => {
          baseToolsDisplay = d.value.trim();
        });
        rule.walkDecls('flex-direction', (d) => {
          baseToolsDirection = d.value.trim();
        });
        rule.walkDecls('flex-wrap', (d) => {
          baseToolsWrap = d.value.trim();
        });
      }
      if (parent === '' && rule.selectors.includes('.demandFilterTools .search')) {
        rule.walkDecls('width', (d) => {
          baseSearchWidth = d.value.trim();
        });
      }
      if (parent === '' && rule.selectors.includes('.demandFilterTools .search input:not([type=checkbox])')) {
        rule.walkDecls('width', (d) => {
          baseSearchInputWidth = d.value.trim();
        });
      }
      if (parent === '' && rule.selectors.includes('.demandFilterTools .seg')) {
        rule.walkDecls('flex', (d) => {
          baseSegFlex = d.value.trim();
        });
      }
      if (parent === 'media(max-width:800px)' && rule.selectors.includes('.demandFilterTools .search')) {
        rule.walkDecls('width', (d) => {
          tabletSearchWidth = d.value.trim();
        });
      }
      if (
        parent === 'media(max-width:600px)' &&
        rule.selectors.some((s) => s.includes('.demandFilterTools') || s.includes('.branchFilterBtn'))
      ) {
        mobile600ToolsSelectors = [...mobile600ToolsSelectors, ...rule.selectors];
      }
      if (parent === 'container(max-width:720px)' && rule.selectors.includes('.demandFilterTools')) {
        rule.walkDecls('flex', (d) => {
          container720ToolsFlex = d.value.trim();
        });
      }
      if (parent === 'container(max-width:720px)' && rule.selectors.includes('.demandFilterTools .search')) {
        rule.walkDecls('flex', (d) => {
          container720SearchFlex = d.value.trim();
        });
      }
      if (parent === 'container(max-width:330px)' && rule.selectors.includes('.demandFilterTools')) {
        rule.walkDecls('flex-wrap', (d) => {
          if (d.value.trim() === 'wrap') container330Wrap = true;
        });
      }
    });
    expect(baseToolsDisplay).toBe('flex');
    expect(baseToolsDirection).toBe('row');
    expect(baseToolsWrap).toBe('nowrap');
    expect(baseSearchWidth).toBe('200px');
    expect(baseSearchWidth).not.toContain('min(');
    expect(baseSearchWidth).not.toContain('%');
    expect(baseSearchInputWidth).toBe('0');
    expect(baseSegFlex).toBe('0 0 auto');
    expect(tabletSearchWidth).toBe('auto');
    expect(mobile600ToolsSelectors).toEqual([]);
    expect(container720ToolsFlex).toBe('1 1 100%');
    expect(container720SearchFlex).toBe('1 1 120px');
    expect(container330Wrap).toBe(true);
  });

  it('R2 CSS contracts: explicit placeholder contrast and inset 2px keyboard focus ring on demand toolbar search', () => {
    const cssText = readFileSync(join(import.meta.dirname, '..', 'panels', 'task-space', 'space.css'), 'utf8');
    const ast = parse(cssText);
    let placeholderColor = '';
    let placeholderOpacity = '';
    let searchFocusOutline = '';
    let searchFocusOutlineOffset = '';
    ast.walkRules((rule) => {
      if (rule.selectors.includes('.demandFilterTools .search input::placeholder')) {
        rule.walkDecls('color', (d) => {
          placeholderColor = d.value.trim();
        });
        rule.walkDecls('opacity', (d) => {
          placeholderOpacity = d.value.trim();
        });
      }
      if (rule.selectors.includes('.demandFilterTools .search:has(input:focus-visible)')) {
        rule.walkDecls('outline', (d) => {
          searchFocusOutline = d.value.trim();
        });
        rule.walkDecls('outline-offset', (d) => {
          searchFocusOutlineOffset = d.value.trim();
        });
      }
    });
    expect(placeholderColor).toBe('var(--sub)');
    expect(placeholderOpacity).toBe('1');
    expect(searchFocusOutline).toBe('2px solid var(--accent)');
    expect(searchFocusOutlineOffset).toBe('-2px');
  });

  it('preserves filter/scroll on DemandWorkspace breadcrumb back, supports next-step/brief/promote, and separates read-only archived inspection from reopen', async () => {
    const dActive = makeDemand({
      demandId: 'dmd_work',
      title: '支付链路升级',
      branches: ['feat/pay'],
      allowPaths: ['apps/server/**'],
      ephemeralRoleIds: ['role-eph'],
      participants: [
        {
          roleId: 'role-dev',
          roleName: '全栈开发',
          roleAvatar: 'pixel:coder',
          permissionMode: 'full-access',
          isLead: true,
          isEphemeral: false,
          duties: ['负责人', '编码'],
          activeState: 'idle',
          assignedTaskCount: 1,
          completedTaskCount: 0,
          sessions: [
            { chatId: 's1', title: '主会话', branch: 'feat/pay', archived: false, runState: 'idle', updatedAt: '2026-12-15T10:00:00Z' },
            { chatId: 's2', title: '归档会话', branch: 'feat/pay', archived: true, runState: 'paused_error', updatedAt: '2026-12-15T09:00:00Z' }
          ]
        },
        {
          roleId: 'role-eph',
          roleName: '临时性能专家',
          roleAvatar: 'pixel:researcher',
          permissionMode: 'full-access',
          isLead: false,
          isEphemeral: true,
          duties: ['压测'],
          activeState: 'idle',
          assignedTaskCount: 0,
          completedTaskCount: 0,
          sessions: []
        }
      ],
      revision: 6
    });
    const dArchived = makeDemand({
      demandId: 'dmd_arch',
      title: '全站移动端适配',
      status: 'archived',
      effectiveStatus: 'archived',
      branches: ['feat/mobile'],
      mergeCommitSha: 'abcdef01',
      archivedAt: '2026-12-14T12:00:00Z',
      participants: [
        {
          roleId: 'role-ui',
          roleName: 'UI 设计',
          roleAvatar: 'pixel:designer',
          permissionMode: 'full-access',
          isLead: true,
          isEphemeral: false,
          duties: ['设计'],
          activeState: 'archived',
          assignedTaskCount: 1,
          completedTaskCount: 1,
          sessions: [
            { chatId: 'c_arch_1', title: '移动端历史会话', branch: 'feat/mobile', archived: true, runState: 'paused_error', updatedAt: '2026-12-14T10:00:00Z' }
          ]
        }
      ],
      revision: 9
    });
    const tSibling = makeTask({ taskId: 'tsk_sib', demandId: 'dmd_arch', title: '归档需求的无关子任务' });
    const board = makeBoard({ demands: [dActive, dArchived], tasks: [tSibling] });
    const calls: { url: string; method: string; body?: any }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ url: String(url), method, body });
        if (String(url).includes('/api/cli/worktrees/peers')) {
          return { ok: false, status: 404, json: async () => ({ message: 'Not Found' }) };
        }
        return { ok: true, json: async () => ({ ok: true, data: method === 'GET' ? board : { ok: true } }) };
      })
    );

    const app = makeApp();
    flushSync(() => {
      root.render(
        <ctx.Provider value={app}>
          <ConfirmHost />
          <TaskSpace project="/repo/sidera" />
        </ctx.Provider>
      );
    });
    await tick();

    // Set search filter and scrollTop before entering DemandWorkspace
    const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="筛选需求或分支"]')!;
    setInputValue(searchInput, '支付');
    const scroller = container.querySelector<HTMLDivElement>('.boardScroll')!;
    scroller.scrollTop = 240;

    click(container.querySelector<HTMLButtonElement>('.demandOpenBtn')!);
    await tick();
    expect(container.querySelector('.dwTitle')?.textContent).toBe('支付链路升级');
    // Unmatched GET /demands/:id response (returning board.tasks without detail.demand) must NOT leak sibling demand tasks
    expect(container.querySelector('.demandTasksSection')?.textContent).not.toContain('归档需求的无关子任务');

    // Breadcrumb must NOT use bare <nav> (which global style.css hides on mobile & forces 58px sidebar width)
    expect(container.querySelector('nav.dwCrumb')).toBeNull();
    expect(container.querySelector('[role="navigation"].dwCrumb')).not.toBeNull();

    // 2 deduplicated participant cards (1 dev with 2 sessions collapsed, 1 ephemeral)
    expect(container.querySelectorAll('.participantCard')).toHaveLength(2);
    const toggleSessions = container.querySelector<HTMLButtonElement>('.sessionToggleBtn')!;
    expect(toggleSessions.textContent).toContain('展开 2 段会话');
    click(toggleSessions);
    expect(container.querySelectorAll('.sessionPills .peerPill')).toHaveLength(2);

    // Promote ephemeral participant
    click(container.querySelector<HTMLButtonElement>('.participantCard .promoteRoleBtn')!);
    await tick();
    expect(calls.find((c) => c.url === '/api/task-space/agent-pool/promote-role')?.body).toEqual({
      roleId: 'role-eph',
      project: '/repo/sidera'
    });

    // Inline next-step update
    click([...container.querySelectorAll<HTMLButtonElement>('.nextStepStrip button')].find((b) => b.textContent?.includes('更新下一步'))!);
    setInputValue(container.querySelector<HTMLInputElement>('.nextStepStrip input')!, '完成网关压测');
    click(container.querySelector<HTMLButtonElement>('.nextStepStrip button.primary')!);
    await tick();
    expect(calls.find((c) => c.url === '/api/task-space/demands/dmd_work' && c.method === 'PATCH')?.body).toEqual({
      expectedRevision: 6,
      nextStepText: '完成网关压测',
      nextStepOwner: 'agent'
    });

    // Brief editor
    click([...container.querySelectorAll<HTMLButtonElement>('.demandBriefCard button')].find((b) => b.textContent?.includes('编辑'))!);
    const briefAreas = container.querySelectorAll<HTMLTextAreaElement>('.demandBriefCard textarea');
    setInputValue(briefAreas[0]!, '## 新方案\n仅限支付需求');
    click(container.querySelector<HTMLButtonElement>('.demandBriefCard button.primary')!);
    await tick();
    expect(calls.filter((c) => c.url === '/api/task-space/demands/dmd_work' && c.method === 'PATCH').at(-1)?.body).toEqual({
      expectedRevision: 6,
      briefMarkdown: '## 新方案\n仅限支付需求',
      branches: ['feat/pay'],
      allowPaths: ['apps/server/**']
    });

    // Back to list restores search filter and scrollTop
    click(container.querySelector<HTMLButtonElement>('.crumbBack')!);
    expect(container.querySelector<HTMLInputElement>('input[aria-label="筛选需求或分支"]')?.value).toBe('支付');
    expect(scroller.scrollTop).toBe(240);

    // Clear filter -> switch to Archived tab -> inspect read-only
    setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="筛选需求或分支"]')!, '');
    const archTab = [...container.querySelectorAll<HTMLButtonElement>('.homeTabsBar .tabs button')][2]!;
    click(archTab);
    click(container.querySelector<HTMLButtonElement>('.demandOpenBtn')!);
    await tick();

    expect(container.querySelector('.archiveReadOnlyBanner')?.textContent).toContain('已完结历史归档 · 当前为只读查阅，不会唤醒后台进程');
    expect([...container.querySelectorAll('.demandBriefCard button')]).toHaveLength(0);

    // Clicking read-only session navigates without any unarchive/recall/gate mutation
    const mutBefore = calls.filter((c) => c.method !== 'GET').length;
    click(container.querySelector<HTMLButtonElement>('.sessionPills .peerPill')!);
    expect(app.go).toHaveBeenCalledWith('chats/c_arch_1');
    expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(mutBefore);

    // Explicit reopen button opens confirmation modal and sends reopen gate + recall-branch
    click([...container.querySelectorAll<HTMLButtonElement>('.archiveReadOnlyBanner button')].find((b) => b.textContent?.includes('重开需求并捞回角色返工'))!);
    await tick();
    const modal = document.body.querySelector('.modal[aria-label="重开需求并捞回角色返工"]')!;
    click(modal.querySelector<HTMLButtonElement>('.modalFoot button.primary')!);
    await tick();
    expect(calls.some((c) => c.url === '/api/task-space/demands/dmd_arch/gate' && c.body?.action === 'reopen')).toBe(true);
    expect(calls.some((c) => c.url === '/api/cli/worktrees/recall-branch' && c.body?.branch === 'feat/mobile')).toBe(true);
  });

  it('opens ProjectCharterModal without blackboard fallback or task-promote spam, and AgentPoolModal saving Strategy A config', async () => {
    const doneTask = makeTask({ taskId: 'tsk_done', title: '已完成子任务', status: 'done', effectiveStatus: 'done', verificationStatus: 'passed' });
    const board = makeBoard({ demands: [], tasks: [doneTask] });
    const patches: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (init?.method === 'PATCH') patches.push(JSON.parse(String(init.body)));
        return { ok: true, json: async () => ({ ok: true, data: init?.method === 'PATCH' ? board.space : board }) };
      })
    );

    flushSync(() => {
      root.render(
        <ctx.Provider value={makeApp()}>
          <ConfirmHost />
          <TaskSpace project="/repo/sidera" />
        </ctx.Provider>
      );
    });
    await tick();

    // ProjectCharterModal
    const charterBtn = [...container.querySelectorAll<HTMLButtonElement>('.headActionBtn')].find((b) => b.textContent?.includes('项目资料与红线'))!;
    click(charterBtn);
    const charterModal = document.body.querySelector('.modal[aria-label="项目资料与红线"]')!;
    expect(charterModal.textContent).not.toContain('旧手机端专项');
    expect(charterModal.textContent).not.toContain('摘自共享黑板');
    expect(charterModal.textContent).not.toContain('收入账本');
    expect(charterModal.textContent).toContain('v1.0 封板');
    click(charterModal.querySelector<HTMLButtonElement>('button[aria-label="关闭弹窗"]')!);

    // AgentPoolModal
    const poolBtn = [...container.querySelectorAll<HTMLButtonElement>('.headActionBtn')].find((b) => b.textContent?.includes('智能体池与总管'))!;
    click(poolBtn);
    const poolModal = document.body.querySelector('.modal[aria-label="智能体池与总管"]')!;
    expect(poolModal.textContent).toContain('忙于 2 项需求');
    expect(poolModal.textContent).toContain('临时性能专家');

    // Switch recruiting policy to pool_only and pool mode to selected
    const poolOnlyRadio = [...poolModal.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((b) => b.textContent?.includes('仅限池内现有角色'))!;
    click(poolOnlyRadio);
    const selectedTab = [...poolModal.querySelectorAll<HTMLButtonElement>('.seg button')].find((b) => b.textContent?.includes('仅限勾选'))!;
    click(selectedTab);
    const devCheckbox = [...poolModal.querySelectorAll<HTMLInputElement>('.poolMemberRow input[type="checkbox"]')].find((cb) =>
      cb.closest('label')?.textContent?.includes('全栈开发')
    )!;
    click(devCheckbox);
    click(poolModal.querySelector<HTMLButtonElement>('.modalFoot button.primary')!);
    await tick();

    expect(patches.at(-1)).toMatchObject({
      project: '/repo/sidera',
      expectedRevision: 10,
      agentPool: {
        mode: 'selected',
        allowedRoleIds: ['role-dev'],
        recruitingPolicy: 'pool_only'
      }
    });
  });

  it('preserves demandId in Details TaskEditor and filters Relay roles by agentPool without roster executor bias', async () => {
    const t = makeTask({ taskId: 'tsk_d', demandId: 'dmd_x', title: '子任务', ownerRoleId: null, revision: 3 });
    const d = makeDemand({ demandId: 'dmd_x', title: '需求 X', leadRoleId: null, ephemeralRoleIds: ['role-eph'] });
    const board = makeBoard({ demands: [d], tasks: [t] });
    const patches: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (init?.method === 'PATCH') {
          patches.push(JSON.parse(String(init.body)));
          return { ok: true, json: async () => ({ ok: true, data: t }) };
        }
        return { ok: true, json: async () => ({ ok: true, data: { task: t, space: board.space, handoffs: [], shares: [] } }) };
      })
    );

    flushSync(() => {
      root.render(
        <ctx.Provider value={makeApp()}>
          <Details
            task={t}
            tasks={[t]}
            demand={d}
            pool={{ mode: 'selected', allowedRoleIds: ['role-dev'], recruitingPolicy: 'confirm_permanent_allow_ephemeral', defaultReviewerRoleId: null, defaultVerifierRoleId: null }}
            close={vi.fn()}
          />
        </ctx.Provider>
      );
    });
    await tick();

    const sheet = document.body.querySelector('.modal.sheet')!;
    click(sheet.querySelector<HTMLButtonElement>('.editToggleBtn')!);
    click(sheet.querySelector<HTMLButtonElement>('.modalFoot button.primary')!);
    await tick();
    expect(patches.at(-1).demandId).toBe('dmd_x');

    // Relay tab: no hardcoded roster.executorRoleId ('role-qa') default bias, and only pool + manager + demand ephemeral appear
    click([...sheet.querySelectorAll<HTMLButtonElement>('.tabs button')].find((b) => b.textContent?.includes('角色交手'))!);
    const rolePick = sheet.querySelector<HTMLButtonElement>('button[aria-label="接收角色"]')!;
    expect(rolePick.textContent).not.toContain('测试验证');
    click(rolePick);
    const optLabels = [...document.body.querySelectorAll('[role="option"]')].map((o) => o.textContent || '');
    expect(optLabels.some((s) => s.includes('全栈开发'))).toBe(true);
    expect(optLabels.some((s) => s.includes('项目总管'))).toBe(true);
    expect(optLabels.some((s) => s.includes('临时性能专家'))).toBe(true);
    expect(optLabels.some((s) => s.includes('UI 设计'))).toBe(false);
  });
});

describe('DEMAND-SPACE-V2 Studio ephemeral role hygiene, rolePresets & static/contrast checks', () => {
  it('hides ephemeral roles by default on /roles, reveals via toggle, promotes to permanent, and silently degrades on 404', async () => {
    const notices: string[] = [];
    const onNotice = (e: Event) => notices.push(String((e as CustomEvent).detail ?? ''));
    window.addEventListener('notice', onNotice);
    try {
      // 404 silent degradation
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(async (url: string) => {
          if (String(url).includes('/api/task-space/ephemeral-roles')) {
            return { ok: false, status: 404, statusText: 'Not Found', json: async () => ({ message: 'Not Found' }) };
          }
          return { ok: true, json: async () => ({ data: { models: [] } }) };
        })
      );
      flushSync(() => {
        root.render(
          <ctx.Provider value={makeApp()}>
            <Studio />
          </ctx.Provider>
        );
      });
      await tick();
      expect(container.querySelector('.ephemeralToggleBtn')).toBeNull();
      expect(notices).toEqual([]);

      // Ephemeral role hidden by default, revealed by toggle, preserved across route remount without duplicate fetch, promoted on click
      const posts: any[] = [];
      let ephemeralFetchCount = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
          if (String(url).includes('/api/task-space/ephemeral-roles')) {
            ephemeralFetchCount += 1;
            return {
              ok: true,
              json: async () => ({
                ok: true,
                data: {
                  items: [{ roleId: 'role-eph', projectKey: '/repo/sidera', demandId: 'dmd_b', demandTitle: '需求 B', demandStatus: 'active', archived: false }]
                }
              })
            };
          }
          if (String(url).includes('/api/task-space/agent-pool/promote-role')) {
            posts.push(JSON.parse(String(init?.body)));
            return { ok: true, json: async () => ({ ok: true, data: {} }) };
          }
          return { ok: true, json: async () => ({ data: { models: [] } }) };
        })
      );
      const app = makeApp({ pulse: 2, key: '' });
      flushSync(() => {
        root.render(
          <ctx.Provider value={app}>
            <Studio key="roles" />
          </ctx.Provider>
        );
      });
      await tick();
      expect(ephemeralFetchCount).toBe(1);

      const shelf = container.querySelector('.shelf')!;
      expect(shelf.textContent).not.toContain('临时性能专家');
      const toggle = shelf.querySelector<HTMLButtonElement>('.ephemeralToggleBtn')!;
      expect(toggle.textContent).toContain('显示临时补位角色 (1)');
      expect(toggle.getAttribute('aria-pressed')).toBe('false');
      click(toggle);
      expect(shelf.textContent).toContain('临时性能专家');
      expect(shelf.textContent).toContain('临时补位 · 需求 B');
      // UX-E2-P3-02: left shelf row omits duplicate inline .ephemeralChip badge (subtitle + header chip remain)
      expect(shelf.querySelector('.shelfItem .ephemeralChip')).toBeNull();

      // R2-02: Simulate `<Studio key={path} />` remount navigating to `/roles/role-eph` (synchronous frame-0 check, 0 extra GET)
      flushSync(() => {
        root.render(
          <ctx.Provider value={makeApp({ pulse: 2, key: 'role-eph', refresh: app.refresh })}>
            <Studio key="roles/role-eph" />
          </ctx.Provider>
        );
      });
      const remountedHeading = container.querySelector('.heading')!;
      expect(remountedHeading.querySelector('.ephemeralChip')?.textContent).toBe('临时补位');
      expect(remountedHeading.textContent).toContain('转为常驻智能体');
      expect(remountedHeading.querySelector('small')?.textContent).not.toBe('就绪');
      const remountedToggle = container.querySelector<HTMLButtonElement>('.ephemeralToggleBtn')!;
      expect(remountedToggle.getAttribute('aria-pressed')).toBe('true');
      expect(container.querySelector('.shelfList')?.textContent).toContain('临时性能专家');
      expect(ephemeralFetchCount).toBe(1);

      // Toggle still collapses and re-expands while viewing the selected ephemeral role
      click(remountedToggle);
      expect(remountedToggle.getAttribute('aria-pressed')).toBe('false');
      expect(container.querySelector('.shelfList')?.textContent).not.toContain('临时性能专家');
      click(remountedToggle);
      expect(remountedToggle.getAttribute('aria-pressed')).toBe('true');
      expect(container.querySelector('.shelfList')?.textContent).toContain('临时性能专家');

      const promoteBtn = container.querySelector<HTMLButtonElement>('.shelf .promoteRoleBtn')!;
      click(promoteBtn);
      await tick();
      expect(posts[0]).toEqual({ roleId: 'role-eph', project: '/repo/sidera' });
      expect(app.refresh).toHaveBeenCalled();
      expect(container.querySelector('.ephemeralToggleBtn')).toBeNull();
      // Remount after promote keeps module cache synchronized (0 stale ephemeral toggle)
      flushSync(() => {
        root.render(
          <ctx.Provider value={makeApp({ pulse: 2, key: 'role-eph', refresh: app.refresh })}>
            <Studio key="roles/role-eph-post-promote" />
          </ctx.Provider>
        );
      });
      expect(container.querySelector('.ephemeralToggleBtn')).toBeNull();
      expect(container.querySelector('.heading .ephemeralChip')).toBeNull();
    } finally {
      window.removeEventListener('notice', onNotice);
    }
  });

  it('aligns manager preset with Parallel Demand Space V2 & Strategy A while keeping static redlines & WCAG AA contrast >= 4.5:1', () => {
    const manager = ROLE_PRESETS.find((p) => p.id === 'manager')!;
    for (const phrase of [
      '--demand <demandId>',
      'task blackboard --demand <demandId>',
      '--ephemeral-demand <demandId>',
      '--propose-role',
      'agentPool',
      'confirm_permanent_allow_ephemeral',
      'dispatch start --task'
    ]) {
      expect(manager.instructions).toContain(phrase);
    }

    const personalPath = new RegExp(`/${'Users'}/${'aitejiu'}`, 'i');
    const dir = join(import.meta.dirname, '..', 'panels', 'task-space');
    for (const rel of ['TaskSpace.tsx', 'Details.tsx', 'shared.tsx', 'space.css', '../../panels/roles/RoleEditor.tsx', '../../panels/roles/RolesPanel.tsx', '../../panels/roles/rolePresets.ts']) {
      const src = readFileSync(join(dir, rel), 'utf8');
      expect(personalPath.test(src), `${rel} personal path`).toBe(false);
      expect(src, `${rel} transition:all`).not.toMatch(/transition\s*:\s*[^;]*\ball\b/i);
      if (!rel.endsWith('.css')) {
        expect(src, `${rel} native select`).not.toMatch(/<select[\s>]/i);
        expect(src, `${rel} blocking dialog`).not.toMatch(/\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/);
      }
    }

    // Verify space.css cascade: .ephemeralChip after .chip, R2 mobile rules, and prefers-reduced-motion last
    const cssText = readFileSync(join(import.meta.dirname, '..', 'panels', 'task-space', 'space.css'), 'utf8');
    const ast = parse(cssText);
    const lastNode = ast.nodes.filter((n) => n.type !== 'comment').at(-1);
    expect(lastNode?.type).toBe('atrule');
    expect((lastNode as AtRule).name).toBe('media');
    expect((lastNode as AtRule).params.replace(/\s+/g, '')).toBe('(prefers-reduced-motion:reduce)');
    expect(cssText).toContain('min-height:36px');

    let chipOffset = -1;
    let ephemeralChipOffset = -1;
    let focusTitleBaseFlex = '';
    let focusTitleMobileFlex = '';
    let focusTitleCutMobileWhiteSpace = '';
    let nextStepMobileFlex = '';
    let spaceHeadTabletPadding = '';
    let backBtnTabletMarginLeft = '';
    ast.walkRules((rule) => {
      const parent = rule.parent?.type === 'atrule' ? `${rule.parent.name}${rule.parent.params}`.replace(/\s/g, '') : '';
      const offset = rule.source?.start?.offset ?? -1;
      if (parent === '' && rule.selectors.includes('.chip')) chipOffset = Math.max(chipOffset, offset);
      if (parent === '' && rule.selectors.includes('.ephemeralChip')) ephemeralChipOffset = Math.max(ephemeralChipOffset, offset);
      if (parent === '' && rule.selectors.includes('.focusTitleBtn')) {
        rule.walkDecls('flex', (d) => { focusTitleBaseFlex = d.value.trim(); });
      }
      if (parent === 'media(max-width:600px)' && rule.selectors.includes('.focusTitleBtn')) {
        rule.walkDecls('flex', (d) => { focusTitleMobileFlex = d.value.trim(); });
      }
      if (parent === 'media(max-width:600px)' && rule.selectors.includes('.focusTitleBtn>.cut')) {
        rule.walkDecls('white-space', (d) => { focusTitleCutMobileWhiteSpace = d.value.trim(); });
      }
      if (parent === 'media(max-width:600px)' && rule.selectors.includes('.nextStepValue')) {
        rule.walkDecls('flex', (d) => { nextStepMobileFlex = d.value.trim(); });
      }
      if (parent === 'media(max-width:820px)' && rule.selectors.includes('.spaceHead')) {
        rule.walkDecls('padding', (d) => { spaceHeadTabletPadding = d.value.trim(); });
      }
      if (parent === 'media(max-width:820px)' && rule.selectors.includes('.spaceHead>button[aria-label="返回对话"]')) {
        rule.walkDecls('margin-left', (d) => { backBtnTabletMarginLeft = d.value.trim(); });
      }
    });
    expect(chipOffset).toBeGreaterThanOrEqual(0);
    expect(ephemeralChipOffset).toBeGreaterThan(chipOffset);
    expect(focusTitleBaseFlex).toContain('200px');
    expect(focusTitleMobileFlex).toContain('100%');
    expect(focusTitleCutMobileWhiteSpace).toBe('normal');
    expect(nextStepMobileFlex).toBe('1 1 180px');
    expect(spaceHeadTabletPadding).toBe('8px 12px');
    expect(backBtnTabletMarginLeft).toBe('38px');

    // Verify WCAG AA >= 4.5:1 for light & dark semantic token pairs defined in space.css
    const lightPaper = '#fdfcfb';
    const darkPaper = '#16171b';
    const pairs: [string, string, string][] = [
      ['light warn', '#7d4908', mixHex('#c97f17', 11, lightPaper)],
      ['light ok', '#1e5e39', mixHex('#287549', 12, lightPaper)],
      ['light bad', '#9e2a33', mixHex('#be4049', 12, lightPaper)],
      ['light eph', '#552f9c', mixHex('#6d44b8', 11, lightPaper)],
      ['light accent/wash', '#465bb3', '#e9edfa'],
      ['light sub/soft', '#64646c', '#f5f5f6'],
      ['dark warn', '#f3c873', mixHex('#e5a93c', 16, darkPaper)],
      ['dark ok', '#8ce0aa', mixHex('#83d6a1', 15, darkPaper)],
      ['dark bad', '#ffa3a6', mixHex('#fe999c', 15, darkPaper)],
      ['dark eph', '#d4bfff', mixHex('#b695f8', 16, darkPaper)],
      ['dark accent/wash', '#a7b7ff', '#2b324a'],
      ['dark sub/soft', '#aaaab2', '#212328']
    ];
    for (const [label, fg, bg] of pairs) {
      expect(contrastRatio(fg, bg), `${label} (${fg} on ${bg})`).toBeGreaterThanOrEqual(4.5);
    }
  });
});
