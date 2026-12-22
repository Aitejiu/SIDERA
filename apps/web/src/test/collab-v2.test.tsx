// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { ctx } from '../shared/core';
import { ROLE_PRESETS } from '../panels/roles/rolePresets';
import { Editor } from '../panels/roles/RoleEditor';
import { TaskSpace } from '../panels/task-space/TaskSpace';
import { Details } from '../panels/task-space/Details';

class MockIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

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

const baseRoles = [
  { roleId: 'role-mgr', name: '项目总管', archived: false, permissionMode: 'full-access' },
  { roleId: 'role-dev', name: '全栈开发', archived: false, permissionMode: 'full-access' },
  { roleId: 'role-ui', name: 'UI 设计', archived: false, permissionMode: 'full-access' },
  { roleId: 'role-rev', name: '代码审查', archived: false, permissionMode: 'plan' },
  { roleId: 'role-qa', name: '测试验证', archived: false, permissionMode: 'full-access' }
];

const mockBoard = {
  space: {
    projectKey: '/repo/sidera',
    displayName: 'sidera',
    managerRoleId: 'role-mgr',
    managerChatId: 'chat-mgr-1',
    blackboardMarkdown: '核心红线：保持零侵入',
    conventions: {
      branchPolicy: 'isolated_no_merge',
      baseBranch: 'main',
      branchPrefix: 'feat/',
      docPaths: ['ARCHITECTURE.md'],
      protectedPaths: ['packages/**'],
      verificationCommands: ['npm run build'],
      reviewPolicy: 'code_and_ux_review'
    },
    roster: {
      executorRoleId: 'role-dev',
      designerRoleId: 'role-ui',
      reviewerRoleId: 'role-rev',
      verifierRoleId: 'role-qa'
    },
    revision: 3,
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z'
  },
  currentBranch: 'feat/collab-v2',
  isWorktree: true,
  stats: { total: 2, backlog: 1, inProgress: 1, needsMe: 0, done: 0 },
  detectedDocPaths: ['ARCHITECTURE.md', 'AGENTS.md', 'REVIEW.md'],
  managerChatPulse: {
    chatId: 'chat-mgr-1',
    exists: true,
    archived: false,
    title: 'Manager 主对话',
    runState: 'running',
    sessionDetached: false
  },
  resolvedRoster: {
    manager: { roleId: 'role-mgr', name: '项目总管', archived: false, permissionMode: 'full-access' },
    executor: { roleId: 'role-dev', name: '全栈开发', archived: false, permissionMode: 'full-access' },
    designer: { roleId: 'role-ui', name: 'UI 设计', archived: false, permissionMode: 'full-access' },
    reviewer: { roleId: 'role-rev', name: '代码审查', archived: false, permissionMode: 'plan' },
    verifier: { roleId: 'role-qa', name: '测试验证', archived: false, permissionMode: 'full-access' }
  },
  blackboardShares: [],
  tasks: [
    {
      taskId: 'tsk_base',
      projectKey: '/repo/sidera',
      title: '基础壳层适配',
      category: 'feature',
      status: 'in_progress',
      effectiveStatus: 'in_progress',
      needsMeReason: null,
      effectiveNeedsMeReason: null,
      goalSummary: '完成顶部安全区与抽屉折叠',
      progressSummary: '已完成初版',
      ownerRoleId: 'role-dev',
      activeChatId: 'chat-dev-1',
      activeDispatchId: null,
      worktreePath: '/wt/base',
      branch: 'feat/base-shell',
      subtopic: '移动端壳层',
      dependsOnTaskIds: [],
      commitSha: 'abcdef123456',
      verificationStatus: 'passed',
      verificationSummary: '6道门禁全绿',
      sortOrder: 1000,
      revision: 2,
      archivedAt: null,
      createdAt: '2026-12-15T00:00:00.000Z',
      updatedAt: '2026-12-15T00:00:00.000Z',
      pulse: {
        chatId: 'chat-dev-1',
        exists: true,
        archived: false,
        title: 'Base Shell Worker',
        runState: 'idle',
        sessionDetached: false
      },
      sessionDetached: false,
      dependencyState: { total: 0, completed: 0, ready: true, blockingTitles: [] }
    },
    {
      taskId: 'tsk_qa',
      projectKey: '/repo/sidera',
      title: '全站真机回归验收',
      category: 'research',
      status: 'backlog',
      effectiveStatus: 'backlog',
      needsMeReason: null,
      effectiveNeedsMeReason: null,
      goalSummary: '在 390x844 与 1440x900 走查',
      progressSummary: '',
      ownerRoleId: 'role-qa',
      activeChatId: null,
      activeDispatchId: null,
      worktreePath: null,
      branch: null,
      subtopic: '回归验收',
      dependsOnTaskIds: ['tsk_base'],
      commitSha: null,
      verificationStatus: 'failed',
      verificationSummary: '待重测',
      sortOrder: 2000,
      revision: 1,
      archivedAt: null,
      createdAt: '2026-12-15T00:00:00.000Z',
      updatedAt: '2026-12-15T00:00:00.000Z',
      pulse: null,
      sessionDetached: false,
      dependencyState: {
        total: 1,
        completed: 0,
        ready: false,
        blockingTitles: ['基础壳层适配']
      }
    }
  ]
};

describe('COLLAB-V2 role presets & Studio Editor integration', () => {
  it('defines 6 collaboration role presets with plan-mode reviewer and zero-polling Manager protocol', () => {
    expect(ROLE_PRESETS).toHaveLength(6);
    const manager = ROLE_PRESETS.find((p) => p.id === 'manager')!;
    const reviewer = ROLE_PRESETS.find((p) => p.id === 'reviewer')!;
    const assistant = ROLE_PRESETS.find((p) => p.id === 'assistant')!;

    expect(manager.avatar).toBe('pixel:manager');
    expect(manager.permissionMode).toBe('full-access');
    expect(manager.instructions).toContain('$SIDERA_CLI');
    expect(manager.instructions).toContain('isolated_no_merge');
    expect(manager.instructions).toContain('dispatch start --task');
    expect(manager.instructions).toContain('<sidera_dispatch_wakeup>');

    expect(reviewer.avatar).toBe('pixel:reviewer');
    expect(reviewer.permissionMode).toBe('plan');
    expect(assistant.permissionMode).toBeUndefined();
  });

  it('prefills new agent form fields when clicking a role preset and respects runtime plan capability matrix', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ data: { models: [] } })
      })
    );
    const appSupported = {
      go: vi.fn(),
      chats: [],
      prefs: {},
      rt: [
        {
          runtimeId: 'rt-1',
          kind: 'codex',
          version: '0.1',
          brand: { name: 'Codex' },
          capabilities: {
            permissionModes: {
              status: 'supported',
              constraints: { supportedModes: ['full-access', 'plan'] }
            }
          }
        }
      ],
      configs: [],
      res: [],
      close: vi.fn(),
      refresh: vi.fn(),
      fresh: vi.fn(),
      keys: []
    };

    const notices: string[] = [];
    const onNotice = (e: Event) => notices.push(String((e as CustomEvent).detail ?? ''));
    window.addEventListener('notice', onNotice);
    try {
      flushSync(() => {
        root.render(
          <ctx.Provider value={appSupported}>
            <Editor />
          </ctx.Provider>
        );
      });

      const modal = document.body.querySelector('.modal')!;
      expect(modal.querySelectorAll('select')).toHaveLength(0);
      const presetButtons = modal.querySelectorAll<HTMLButtonElement>('.rolePresetBtn');
      expect(presetButtons).toHaveLength(6);

      const reviewerBtn = [...presetButtons].find((b) => b.textContent?.includes('代码审查'))!;
      flushSync(() => reviewerBtn.click());
      expect(reviewerBtn.getAttribute('aria-pressed')).toBe('true');

      const nameInput = modal.querySelector<HTMLInputElement>('input[placeholder="智能体名称"]')!;
      expect(nameInput.value).toBe('代码审查');
      const descArea = modal.querySelector<HTMLTextAreaElement>('textarea')!;
      expect(descArea.value).toContain('plan');
      const permPickSupported = modal.querySelector<HTMLButtonElement>('button[aria-label="默认权限"]')!;
      expect(permPickSupported.textContent).toContain('只读规划');
      expect(notices).toEqual([]);

      // Unsupported runtime (only full-access, e.g. kimi/grok): falls back to 跟随运行时 and shows explicit notice
      const appUnsupported = {
        ...appSupported,
        rt: [
          {
            runtimeId: 'rt-kimi',
            kind: 'kimi',
            version: '0.1',
            brand: { name: 'Kimi' },
            capabilities: {
              permissionModes: {
                status: 'supported',
                constraints: { supportedModes: ['full-access'] }
              }
            }
          }
        ]
      };

      flushSync(() => {
        root.unmount();
      });
      root = createRoot(container);
      flushSync(() => {
        root.render(
          <ctx.Provider value={appUnsupported}>
            <Editor />
          </ctx.Provider>
        );
      });

      const modal2 = document.body.querySelector('.modal')!;
      const reviewerBtn2 = [...modal2.querySelectorAll<HTMLButtonElement>('.rolePresetBtn')].find(
        (b) => b.textContent?.includes('代码审查')
      )!;
      flushSync(() => reviewerBtn2.click());

      const permPickUnsupported = modal2.querySelector<HTMLButtonElement>('button[aria-label="默认权限"]')!;
      expect(permPickUnsupported.textContent).toContain('跟随运行时');
      expect(permPickUnsupported.textContent).not.toContain('plan');
      expect(notices).toContain('当前运行环境不支持只读规划权限，已设为跟随运行时');
    } finally {
      window.removeEventListener('notice', onNotice);
    }
  });
});

describe('COLLAB-V2 TaskSpace board, conventions/pool modals, and worktree handoff UI', () => {
  it('renders isolation badge, direct Manager chat jump with pulse, Demand Workspace task chips, conventions doc pills modal, and agent pool modal', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/api/task-space/board') && (!init?.method || init.method === 'GET')) {
        return { ok: true, json: async () => ({ ok: true, data: mockBoard }) };
      }
      if (url.includes('/api/task-space/board') && init?.method === 'PATCH') {
        return { ok: true, json: async () => ({ ok: true, data: mockBoard.space }) };
      }
      return { ok: true, json: async () => ({ ok: true, data: { task: mockBoard.tasks[0], space: mockBoard.space, handoffs: [], shares: [] } }) };
    });
    vi.stubGlobal('fetch', fetchMock);

    const go = vi.fn();
    const invalidate = vi.fn();
    const app = {
      sidebar: true,
      side: vi.fn(),
      openProject: vi.fn(),
      go,
      invalidate,
      pulse: 1,
      roles: baseRoles,
      chats: [
        { chatId: 'chat-mgr-1', roleId: 'role-mgr', title: 'Manager 主对话', directory: '/repo/sidera', status: 'active' }
      ],
      work: {},
      summaries: []
    };

    flushSync(() => {
      root.render(
        <ctx.Provider value={app}>
          <TaskSpace project="/repo/sidera" />
        </ctx.Provider>
      );
    });
    await new Promise((r) => setTimeout(r, 20));

    expect(container.querySelectorAll('select')).toHaveLength(0);
    const isolationCut = container.querySelector('.isolationBadge > span.cut');
    expect(isolationCut?.textContent).toBe('严格分支隔离 · 禁合入 main');
    expect(container.querySelector('.isolationLiftBtn')?.textContent).toContain('解除全局隔离');
    expect(container.querySelector('.toolsPanel')).toBeNull();
    expect(container.querySelectorAll('.demandRow').length).toBeGreaterThanOrEqual(2);
    expect(container.textContent).toContain('打开 Manager 对话');
    expect(container.textContent).toContain('运行中');
    expect(container.textContent).toContain('移动端壳层');

    // Open `移动端壳层` Demand Workspace -> verify subtask metadata chips
    const mobileRow = [...container.querySelectorAll('.demandRow')].find((r) => r.textContent?.includes('移动端壳层'))!;
    flushSync(() => mobileRow.querySelector<HTMLButtonElement>('.demandOpenBtn')!.click());
    expect(container.querySelector('.wsIsoBtn')?.textContent).toContain('仅实验');
    expect(container.textContent).toContain('abcdef12');
    expect(container.textContent).toContain('✓ 已核验');
    flushSync(() => container.querySelector<HTMLButtonElement>('.crumbBack')!.click());

    // Open `回归验收` Demand Workspace -> verify failed & dependency chip
    const qaRow = [...container.querySelectorAll('.demandRow')].find((r) => r.textContent?.includes('回归验收'))!;
    flushSync(() => qaRow.querySelector<HTMLButtonElement>('.demandOpenBtn')!.click());
    expect(container.textContent).toContain('✕ 未通过');
    expect(container.textContent).toContain('等待前置 1');
    flushSync(() => container.querySelector<HTMLButtonElement>('.crumbBack')!.click());

    // Click Manager jump button -> navigates directly to Manager chat
    const jumpBtn = container.querySelector<HTMLButtonElement>('.managerJump')!;
    flushSync(() => jumpBtn.click());
    expect(go).toHaveBeenCalledWith('chats/chat-mgr-1');

    // Open `智能体池与总管` modal -> shows permanent roles with readonly tag
    const poolBtn = [...container.querySelectorAll<HTMLButtonElement>('.headActionBtn')].find((b) =>
      b.textContent?.includes('智能体池与总管')
    )!;
    flushSync(() => poolBtn.click());
    const poolModal = document.body.querySelector('.modal[aria-label="智能体池与总管"]')!;
    expect(poolModal.textContent).toContain('代码审查');
    expect(poolModal.textContent).toContain('只读');
    flushSync(() => poolModal.querySelector<HTMLButtonElement>('button[aria-label="关闭弹窗"]')!.click());

    // Open `项目资料与红线` modal and toggle detected doc pill `AGENTS.md`
    const charterBtn = [...container.querySelectorAll<HTMLButtonElement>('.headActionBtn')].find((b) =>
      b.textContent?.includes('项目资料与红线')
    )!;
    flushSync(() => charterBtn.click());
    const charterModal = document.body.querySelector('.modal[aria-label="项目资料与红线"]')!;

    const editConvBtn = charterModal.querySelector<HTMLButtonElement>('button[aria-label="编辑项目约定"]')!;
    flushSync(() => editConvBtn.click());

    const agentsPill = [...charterModal.querySelectorAll<HTMLButtonElement>('.docPill')].find((b) =>
      b.textContent?.includes('AGENTS.md')
    )!;
    expect(agentsPill.getAttribute('aria-pressed')).toBe('false');
    flushSync(() => agentsPill.click());
    expect(agentsPill.getAttribute('aria-pressed')).toBe('true');

    const saveConvBtn = [...charterModal.querySelectorAll<HTMLButtonElement>('button.primary')].find((b) =>
      b.textContent?.includes('保存约定')
    )!;
    flushSync(() => saveConvBtn.click());
    await new Promise((r) => setTimeout(r, 20));

    const patchCall = fetchMock.mock.calls.find(
      ([u, init]) => String(u).includes('/api/task-space/board') && init?.method === 'PATCH'
    );
    expect(patchCall).toBeDefined();
    const sentPayload = JSON.parse(String(patchCall![1].body));
    expect(sentPayload.conventions.docPaths).toEqual(['ARCHITECTURE.md', 'AGENTS.md']);
  });

  it('supports prerequisite dependency checklist in TaskEditor and createWorktree toggle in Relay', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/handoff') && init?.method === 'POST') {
        return { ok: true, json: async () => ({ ok: true, data: { task: mockBoard.tasks[1], handoff: {} } }) };
      }
      return {
        ok: true,
        json: async () => ({
          ok: true,
          data: {
            task: mockBoard.tasks[1],
            space: mockBoard.space,
            handoffs: [],
            shares: []
          }
        })
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    const app = {
      go: vi.fn(),
      invalidate: vi.fn(),
      pulse: 1,
      roles: baseRoles,
      chats: [],
      work: {}
    };

    flushSync(() => {
      root.render(
        <ctx.Provider value={app}>
          <Details task={mockBoard.tasks[1]} tasks={mockBoard.tasks} close={vi.fn()} />
        </ctx.Provider>
      );
    });
    await new Promise((r) => setTimeout(r, 20));

    const sheet = document.body.querySelector('.modal.sheet')!;
    expect(sheet.querySelectorAll('select')).toHaveLength(0);
    expect(sheet.textContent).toContain('前置依赖任务');
    expect(sheet.textContent).toContain('基础壳层适配');
    expect(sheet.textContent).toContain('核验状态');

    // Switch to `角色交手` tab and enable `自动创建隔离 Git Worktree 子分支`
    const relayTab = [...sheet.querySelectorAll<HTMLButtonElement>('.tabs button')].find((b) =>
      b.textContent?.includes('角色交手')
    )!;
    flushSync(() => relayTab.click());

    const wtCheckbox = [...sheet.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(
      (cb) => cb.closest('label')?.textContent?.includes('自动创建隔离 Git Worktree 子分支')
    )!;
    flushSync(() => wtCheckbox.click());

    expect(sheet.textContent).toContain('目标分支名（可选）');
    expect(sheet.textContent).toContain('严格分支隔离模式');

    const submitBtn = [...sheet.querySelectorAll<HTMLButtonElement>('button.primary')].find((b) =>
      b.textContent?.includes('确认转交')
    )!;
    flushSync(() => submitBtn.click());
    await new Promise((r) => setTimeout(r, 20));

    const handoffCall = fetchMock.mock.calls.find(
      ([u, init]) => String(u).includes('/handoff') && init?.method === 'POST'
    );
    expect(handoffCall).toBeDefined();
    const handoffBody = JSON.parse(String(handoffCall![1].body));
    expect(handoffBody.createWorktree).toBe(true);
    expect(handoffBody.subtopic).toBe('回归验收');
  });
});
