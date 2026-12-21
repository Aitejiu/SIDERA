// @vitest-environment jsdom
import * as React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ChatDetailResponse,
  ChatSummary,
  RemoteStatus,
  RolePermissions,
  RuntimeOverviewEntry,
  TaskSpaceSnapshot,
  TaskSpaceSummary
} from '../src/shared/types';
import { WorkbenchShell } from '../src/shell/WorkbenchShell';

class MockEventSource {
  static instances: MockEventSource[] = [];
  readonly url: string;
  readyState = 1;
  closed = false;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  close(): void {
    this.closed = true;
    this.readyState = 2;
  }

  emit(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }
}

interface CallRecord {
  readonly method: string;
  readonly url: string;
  readonly path: string;
  readonly body: unknown;
}

type RouteHandler = (call: CallRecord) => unknown;

function installFetch(handlers: Record<string, RouteHandler>): {
  readonly calls: CallRecord[];
  readonly fetchMock: ReturnType<typeof vi.fn>;
} {
  const calls: CallRecord[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = rawUrl.split('?')[0] ?? rawUrl;
    let body: unknown;
    if (typeof init?.body === 'string' && init.body.length > 0) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const call: CallRecord = { method, url: rawUrl, path, body };
    calls.push(call);
    const key = `${method} ${path}`;
    const handler = handlers[key];
    const payload = handler
      ? handler(call)
      : { error: 'not_found', message: `Unmocked request: ${key}` };
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify(payload);
      }
    } as unknown as Response;
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock };
}

const NOW = '2026-12-21T08:00:00.000Z';

const LOOPBACK_STATUS: RemoteStatus = {
  authMode: 'local_loopback',
  remoteEnabled: true,
  machineLabel: 'Studio Mac',
  addresses: [
    { host: '192.168.1.25', kind: 'lan', label: 'en0' },
    { host: '100.101.102.103', kind: 'tailscale', label: 'utun3' }
  ],
  devices: []
};

const SAMPLE_ROLES = [
  {
    id: 'assistant',
    name: '日常助手',
    description: '通用助手',
    avatar: 'pixel:assistant',
    skillSlugs: [],
    mcpServerNames: []
  },
  {
    id: 'coder',
    name: '全栈开发',
    description: '实现代码',
    avatar: 'pixel:coder',
    skillSlugs: [],
    mcpServerNames: []
  },
  {
    id: 'reviewer',
    name: '代码审查',
    description: '只读审查',
    avatar: 'pixel:reviewer',
    skillSlugs: [],
    mcpServerNames: [],
    permissions: { mode: 'read-only' as const }
  }
];

function capability(historyInjection: boolean) {
  return {
    steer: true,
    images: true,
    manualCompaction: true,
    stopTask: false,
    fileChanges: true,
    nativeSessionFile: true,
    historyInjection,
    mcpTransports: ['stdio', 'http'],
    supportsMcpCredentials: true,
    supportsSystemPromptReplace: true,
    supportsAppendSystemPrompt: true,
    supportsNativeReadOnly: true,
    supportsSandboxReadOnlyFallback: true
  };
}

const SAMPLE_RUNTIMES: RuntimeOverviewEntry[] = [
  {
    id: 'codex',
    descriptor: {
      id: 'codex',
      brand: { name: 'Codex', icon: 'codex' },
      binaryNames: ['codex'],
      binaryOverrideEnv: 'OAR_CODEX_BIN',
      supportsCrossCwdResume: true,
      supportsHistoryInjection: true
    },
    probe: {
      runtimeId: 'codex',
      installed: true,
      binaryPath: '/usr/local/bin/codex',
      version: '1.0.0',
      meetsMinVersion: true,
      capabilities: capability(true)
    },
    binaryPath: null
  },
  {
    id: 'antigravity',
    descriptor: {
      id: 'antigravity',
      brand: { name: 'Antigravity', icon: 'antigravity' },
      binaryNames: ['agy'],
      binaryOverrideEnv: 'OAR_ANTIGRAVITY_BIN',
      supportsCrossCwdResume: false,
      supportsHistoryInjection: false
    },
    probe: {
      runtimeId: 'antigravity',
      installed: true,
      binaryPath: '/usr/local/bin/agy',
      version: '0.9.0',
      meetsMinVersion: true,
      capabilities: capability(false)
    },
    binaryPath: null
  }
];

function baseRoutes(overrides: Record<string, RouteHandler> = {}): Record<string, RouteHandler> {
  return {
    'GET /api/remote/status': () => LOOPBACK_STATUS,
    'POST /api/remote/logout': () => ({ ok: true }),
    'PATCH /api/remote/settings': () => LOOPBACK_STATUS,
    'GET /api/task-spaces': () => ({ spaces: [] }),
    'GET /api/chats': () => ({ chats: [] }),
    'GET /api/roles': () => ({ roles: SAMPLE_ROLES, avatars: [] }),
    'GET /api/skills': () => ({ skills: [] }),
    'GET /api/runtimes': () => ({ runtimes: SAMPLE_RUNTIMES }),
    'POST /api/runtimes/probe': () => ({ probes: [], runtimes: SAMPLE_RUNTIMES }),
    'GET /api/connections/mcps': () => ({ mcps: [] }),
    'GET /api/connections/secrets': () => ({ keys: [] }),
    'GET /api/workspace/git-status': () => ({ isGitRepo: false, branch: null, files: [] }),
    'GET /api/workspace/tree': () => ({ root: '/tmp', path: '', entries: [] }),
    ...overrides
  };
}

beforeEach(() => {
  MockEventSource.instances = [];
  vi.stubGlobal('EventSource', MockEventSource as unknown as typeof EventSource);
  try {
    window.localStorage.clear();
  } catch {
    // Ignore storage errors.
  }
  window.history.replaceState(null, '', '/');
  document.documentElement.classList.remove('dark');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('L4-B WorkbenchShell and panels', () => {
  it('renders the shell, switches across all six primary sections, toggles theme, and opens the remote modal', async () => {
    installFetch(baseRoutes());
    render(<WorkbenchShell />);

    const nav = await screen.findByRole('navigation', { name: '主导航' });
    expect(await screen.findByRole('heading', { name: '对话' })).toBeTruthy();

    fireEvent.click(within(nav).getByRole('button', { name: '任务空间' }));
    expect(await screen.findByRole('heading', { name: '任务空间' })).toBeTruthy();

    fireEvent.click(within(nav).getByRole('button', { name: '智能体' }));
    expect(await screen.findByRole('heading', { name: '智能体角色' })).toBeTruthy();

    fireEvent.click(within(nav).getByRole('button', { name: '运行时' }));
    expect(await screen.findByRole('heading', { name: '全部运行时总览' })).toBeTruthy();

    fireEvent.click(within(nav).getByRole('button', { name: '连接' }));
    expect(await screen.findByRole('heading', { name: '连接与凭据' })).toBeTruthy();

    fireEvent.click(within(nav).getByRole('button', { name: '技能库' }));
    expect(await screen.findByRole('heading', { name: '技能库' })).toBeTruthy();
    expect(within(nav).getByRole('button', { name: '技能库' }).getAttribute('aria-current')).toBe(
      'page'
    );

    fireEvent.click(screen.getByRole('button', { name: '手机远程连接' }));
    const remoteDialog = await screen.findByRole('dialog', { name: '手机远程连接' });
    expect(remoteDialog.textContent).toContain('开启局域网 / Tailscale 远程访问');
    expect(remoteDialog.textContent).toContain('生成新配对二维码');
    fireEvent.click(within(remoteDialog).getAllByRole('button', { name: '关闭' })[0]!);
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '手机远程连接' })).toBeNull()
    );

    fireEvent.click(screen.getByRole('button', { name: '外观与阅读宽度' }));
    const appearance = await screen.findByRole('dialog', { name: '外观与阅读宽度' });
    fireEvent.click(within(appearance).getByRole('button', { name: /深色/ }));
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    fireEvent.click(within(appearance).getByRole('button', { name: /浅色/ }));
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    fireEvent.click(within(appearance).getByRole('button', { name: '宽幅' }));
    expect(document.querySelector('.workbench')?.className).toContain('width-wide');
  });

  it('switches runtime mid-chat codex -> antigravity without clearing ledger messages or turn numbers', async () => {
    let currentRuntime = 'codex';
    let currentModel = 'gpt-5-codex';
    const chatSummary = (): ChatSummary => ({
      id: 's1',
      sessionId: 's1',
      title: '跨 CLI 对话',
      pinned: false,
      archived: false,
      createdAt: NOW,
      updatedAt: NOW,
      runtimeId: currentRuntime,
      cwd: '/tmp/project',
      profileId: 'coder',
      model: currentModel,
      effort: null,
      turnCount: 1,
      running: false,
      status: 'idle'
    });
    const state = () => ({
      sessionId: 's1',
      runtimeId: currentRuntime,
      cwd: '/tmp/project',
      profileId: 'coder',
      model: currentModel,
      effort: null,
      turnCount: 1,
      nativeCursors: {},
      queuedInputs: [],
      createdAt: NOW,
      updatedAt: NOW
    });
    const detail = (): ChatDetailResponse => ({
      chat: chatSummary(),
      state: state(),
      running: false,
      latestEventSeq: currentRuntime === 'antigravity' ? 2 : 1,
      ledger: [
        {
          kind: 'turn_completed',
          seq: 1,
          turnNumber: 1,
          turnId: 'turn-1',
          runtimeId: 'codex',
          model: 'gpt-5-codex',
          userText: '请解释这个模块',
          assistantText: '这是原有回答，切换运行时后必须保留。',
          toolSummaries: [],
          timestamp: NOW
        },
        ...(currentRuntime === 'antigravity'
          ? [
              {
                kind: 'runtime_switched' as const,
                seq: 2,
                fromRuntimeId: 'codex',
                toRuntimeId: 'antigravity',
                atTurnNumber: 1,
                timestamp: NOW
              }
            ]
          : [])
      ],
      pendingAskUser: null,
      queuedInputs: []
    });

    const { calls } = installFetch(
      baseRoutes({
        'GET /api/chats': () => ({ chats: [chatSummary()] }),
        'GET /api/chats/s1': () => detail(),
        'POST /api/chats/s1/switch-runtime': () => {
          currentRuntime = 'antigravity';
          currentModel = 'gemini-4-neon';
          return {
            state: state(),
            handoffStrategy: 'budgeted_envelope',
            handoffNotice: {
              fromRuntimeId: 'codex',
              toRuntimeId: 'antigravity',
              handoffStrategy: 'budgeted_envelope',
              strategy: 'budgeted_envelope',
              message: '已从 Codex 切换到 Antigravity，历史消息与轮次保持不变。'
            }
          };
        }
      })
    );

    render(<WorkbenchShell />);
    const chatItem = await screen.findByRole('button', { name: /跨 CLI 对话/ });
    fireEvent.click(chatItem);

    expect(await screen.findByText('这是原有回答，切换运行时后必须保留。')).toBeTruthy();
    expect(screen.getByText('请解释这个模块')).toBeTruthy();
    expect(screen.getAllByText(/第 1 轮/).length).toBeGreaterThanOrEqual(1);
    expect(document.querySelector('[data-runtime="codex"]')).toBeTruthy();
    const initialChatSource = MockEventSource.instances.find((instance) =>
      instance.url.includes('/api/chats/s1/events')
    );
    expect(initialChatSource?.url).toContain('/api/chats/s1/events?afterSeq=1');

    fireEvent.click(screen.getByRole('button', { name: '切换运行时' }));
    const dialog = await screen.findByRole('dialog', { name: '切换运行时（保留历史与轮次）' });
    const runtimePick = within(dialog).getByRole('combobox', { name: '目标运行时' });
    fireEvent.click(runtimePick);
    fireEvent.click(screen.getByRole('option', { name: /Antigravity/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: '确认切换' }));

    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === 'POST' &&
            call.path === '/api/chats/s1/switch-runtime' &&
            (call.body as { runtimeId?: string } | undefined)?.runtimeId === 'antigravity'
        )
      ).toBe(true)
    );

    expect(
      await screen.findByText('已从 Codex 切换到 Antigravity，历史消息与轮次保持不变。')
    ).toBeTruthy();
    expect(screen.getByText('请解释这个模块')).toBeTruthy();
    expect(screen.getByText('这是原有回答，切换运行时后必须保留。')).toBeTruthy();
    expect(screen.getAllByText(/第 1 轮/).length).toBeGreaterThanOrEqual(1);
    expect(document.querySelector('[data-runtime="antigravity"]')).toBeTruthy();
    expect(screen.getByRole('textbox', { name: '对话标题' })).toHaveValue('跨 CLI 对话');
  });

  it('opens chat SSE with latestEventSeq afterSeq and debounces burst refreshes on re-selection', async () => {
    let latestSeq = 7;
    let detailCalls = 0;
    const chat: ChatSummary = {
      id: 's9',
      sessionId: 's9',
      title: '回放防护对话',
      pinned: false,
      archived: false,
      createdAt: NOW,
      updatedAt: NOW,
      runtimeId: 'claude',
      cwd: '/tmp/project',
      profileId: 'assistant',
      model: 'claude-sonnet',
      effort: null,
      turnCount: 0,
      running: false,
      status: 'idle'
    };
    const detail = (): ChatDetailResponse => ({
      chat,
      state: {
        sessionId: 's9',
        runtimeId: 'claude',
        cwd: '/tmp/project',
        profileId: 'assistant',
        model: 'claude-sonnet',
        effort: null,
        turnCount: 0,
        nativeCursors: {},
        queuedInputs: [],
        createdAt: NOW,
        updatedAt: NOW
      },
      running: false,
      latestEventSeq: latestSeq,
      ledger: [],
      pendingAskUser: null,
      queuedInputs: []
    });
    installFetch(
      baseRoutes({
        'GET /api/chats': () => ({ chats: [chat] }),
        'GET /api/chats/s9': () => {
          detailCalls += 1;
          return detail();
        }
      })
    );

    render(<WorkbenchShell />);
    const item = await screen.findByRole('button', { name: /回放防护对话/ });
    fireEvent.click(item);
    await waitFor(() =>
      expect(
        MockEventSource.instances.some((instance) =>
          instance.url.includes('/api/chats/s9/events?afterSeq=7')
        )
      ).toBe(true)
    );
    const firstSource = MockEventSource.instances.find((instance) =>
      instance.url.includes('/api/chats/s9/events')
    )!;
    expect(firstSource.url).toContain('/api/chats/s9/events?afterSeq=7');
    expect(detailCalls).toBe(1);

    act(() => {
      firstSource.emit({ seq: 8, kind: 'ledger_appended', sessionId: 's9' });
      firstSource.emit({ seq: 9, kind: 'turn_settled', sessionId: 's9' });
      firstSource.emit({ seq: 10, kind: 'queue_updated', sessionId: 's9' });
    });
    await waitFor(() => expect(detailCalls).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(detailCalls).toBe(2);

    latestSeq = 12;
    fireEvent.click(await screen.findByRole('button', { name: /回放防护对话/ }));
    await waitFor(() => {
      const sources = MockEventSource.instances.filter((instance) =>
        instance.url.includes('/api/chats/s9/events')
      );
      expect(sources.length).toBeGreaterThanOrEqual(2);
      expect(sources[sources.length - 1]?.url).toContain(
        '/api/chats/s9/events?afterSeq=12'
      );
    });
    expect(firstSource.closed).toBe(true);
    expect(screen.queryByText(/回合执行失败/)).toBeNull();
  });

  it('calls POST /api/runtimes/check-updates only on button click and renders OAR + CLI versions', async () => {
    let checkCalls = 0;
    const { calls } = installFetch(
      baseRoutes({
        'POST /api/runtimes/check-updates': () => {
          checkCalls += 1;
          return {
            checkedAt: NOW,
            oarDriver: {
              packageName: '@botiverse/oar',
              installedVersion: '0.143.0',
              latestVersion: '0.155.4',
              updateAvailable: true
            },
            runtimes: {
              codex: {
                runtimeId: 'codex',
                currentVersion: '1.0.0',
                latestVersion: '1.2.0',
                updateAvailable: true
              }
            }
          };
        }
      })
    );

    render(<WorkbenchShell />);
    const nav = await screen.findByRole('navigation', { name: '主导航' });
    fireEvent.click(within(nav).getByRole('button', { name: '运行时' }));
    expect(await screen.findByRole('heading', { name: '全部运行时总览' })).toBeTruthy();
    expect(checkCalls).toBe(0);

    fireEvent.click(screen.getByRole('button', { name: '检查 OAR 驱动与 CLI 更新' }));
    await waitFor(() =>
      expect(calls.some((call) => call.path === '/api/runtimes/check-updates')).toBe(true)
    );
    const resultCard = await screen.findByTestId('runtime-update-result');
    expect(resultCard.textContent).toContain('@botiverse/oar');
    expect(resultCard.textContent).toContain('0.143.0');
    expect(resultCard.textContent).toContain('0.155.4');
    expect(resultCard.textContent).toContain('发现新版本，可在仓库受控升级');
    expect(resultCard.textContent).toContain('1.0.0');
    expect(resultCard.textContent).toContain('1.2.0');
    expect(checkCalls).toBe(1);
  });

  it('renders TaskSpace tasks, opens Worktree Diff modal, resolves gates, and shows zero roundtable channel tabs', async () => {
    const spaceSummary: TaskSpaceSummary = {
      spaceId: 'space-1',
      title: '净室冲刺',
      projectPath: '/tmp/repo',
      runId: 'run-1',
      archived: false,
      createdAt: NOW,
      updatedAt: NOW,
      totalTasks: 2,
      inProgress: 1,
      inReview: 1,
      openGates: 2,
      completed: 0,
      counts: { totalTasks: 2, inProgress: 1, inReview: 1, openGates: 2, completed: 0 },
      running: true
    };
    const snapshot: TaskSpaceSnapshot = {
      space: spaceSummary,
      spaceId: 'space-1',
      runId: 'run-1',
      runState: { runId: 'run-1', objective: '交付 L4-B 工作台' },
      isRunning: true,
      seats: [
        {
          seatId: 'coder',
          name: '全栈开发',
          runtimeId: 'codex',
          profileId: 'coder',
          avatar: 'pixel:coder',
          maxConcurrent: 1,
          onHold: false
        },
        {
          seatId: 'reviewer',
          name: '代码审查',
          runtimeId: 'codex',
          profileId: 'reviewer',
          avatar: 'pixel:reviewer',
          maxConcurrent: 1,
          onHold: false,
          permissions: { mode: 'read-only' }
        }
      ],
      tasks: [
        {
          taskId: 'task-1',
          title: '修复构建脚本',
          spec: '修复构建流水线',
          deps: [],
          assigneeSeatId: 'coder',
          requiresReview: false,
          status: 'in_progress',
          revision: 2,
          createdAt: NOW,
          updatedAt: NOW,
          latestDispatchId: 'dispatch-1'
        },
        {
          taskId: 'task-2',
          title: '实现 Worktree 隔离',
          spec: '在隔离 Worktree 中实现并提交',
          deps: ['task-1'],
          assigneeSeatId: 'coder',
          requiresReview: true,
          status: 'in_review',
          revision: 3,
          createdAt: NOW,
          updatedAt: NOW,
          latestDispatchId: 'dispatch-2',
          worktreeLease: {
            leaseId: 'ws-1',
            baseDir: '/tmp/repo',
            cwd: '/tmp/repo-worktree',
            ownerId: 'coder',
            isolation: 'worktree',
            access: 'full-access',
            branchName: 'feature/worktree',
            status: 'released',
            worktreeFate: 'kept',
            createdAt: NOW
          }
        }
      ],
      convergence: 'active',
      dispatches: [],
      worktreeLeases: [],
      gates: [
        {
          gateId: 'gate-1',
          kind: 'approval',
          question: '是否批准合入 main？',
          options: ['yes', 'no'],
          status: 'pending',
          createdAt: NOW
        },
        {
          gateId: 'gate-2',
          kind: 'review',
          question: '是否驳回旧方案？',
          status: 'pending',
          createdAt: NOW
        }
      ],
      blackboard: []
    };

    const { calls } = installFetch(
      baseRoutes({
        'GET /api/task-spaces': () => ({ spaces: [spaceSummary] }),
        'GET /api/task-spaces/space-1': () => snapshot,
        'GET /api/task-spaces/space-1/tasks/task-2/diff': () => ({
          diffStat: {
            leaseId: 'ws-1',
            cwd: '/tmp/repo-worktree',
            changedFiles: [
              { path: 'src/app.ts', status: 'modified', additions: 3, deletions: 1 }
            ],
            totalAdditions: 3,
            totalDeletions: 1,
            clean: false
          },
          patch:
            'diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1 @@\n-old line\n+new line',
          patchTruncated: false,
          baseCommit: 'aaaabbbbccccdddd',
          headCommit: 'ddddeeeeffffgggg',
          leaseId: 'ws-1',
          cwd: '/tmp/repo-worktree'
        }),
        'POST /api/task-spaces/space-1/gates/gate-1/resolve': () => ({
          gate: { ...snapshot.gates[0], status: 'resolved' },
          gateId: 'gate-1'
        }),
        'POST /api/task-spaces/space-1/gates/gate-2/resolve': () => ({
          gate: { ...snapshot.gates[1], status: 'resolved' },
          gateId: 'gate-2'
        })
      })
    );

    render(<WorkbenchShell />);
    const nav = await screen.findByRole('navigation', { name: '主导航' });
    fireEvent.click(within(nav).getByRole('button', { name: '任务空间' }));
    const spaceItem = await screen.findByRole('button', { name: /净室冲刺/ });
    fireEvent.click(spaceItem);

    expect(await screen.findByText('实现 Worktree 隔离')).toBeTruthy();
    expect(screen.getByText('修复构建脚本')).toBeTruthy();
    expect(screen.getByText('是否批准合入 main？')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/圆桌|频道/);

    const taskCard = screen.getByText('实现 Worktree 隔离').closest('article');
    expect(taskCard).toBeTruthy();
    fireEvent.click(
      within(taskCard as HTMLElement).getByRole('button', { name: /查看 Worktree Diff/ })
    );
    const diffDialog = await screen.findByRole('dialog', { name: 'Worktree Diff' });
    expect(await within(diffDialog).findByText(/aaaabbbb/)).toBeTruthy();
    expect(within(diffDialog).getAllByText(/ddddeeee/).length).toBeGreaterThanOrEqual(1);
    expect(within(diffDialog).getByText('src/app.ts')).toBeTruthy();
    expect(diffDialog.textContent).toContain('+new line');
    expect(diffDialog.textContent).toContain('-old line');
    fireEvent.click(within(diffDialog).getAllByRole('button', { name: '关闭' })[0]!);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Worktree Diff' })).toBeNull());

    const gateOne = document.querySelector('[data-gate-id="gate-1"]') as HTMLElement;
    const gateTwo = document.querySelector('[data-gate-id="gate-2"]') as HTMLElement;
    expect(gateOne).toBeTruthy();
    expect(gateTwo).toBeTruthy();
    fireEvent.click(within(gateOne).getByRole('button', { name: /驳回/ }));
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.path === '/api/task-spaces/space-1/gates/gate-1/resolve' &&
            (call.body as { status?: string } | undefined)?.status === 'rejected'
        )
      ).toBe(true)
    );
    fireEvent.click(within(gateTwo).getByRole('button', { name: /批准/ }));
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.path === '/api/task-spaces/space-1/gates/gate-2/resolve' &&
            (call.body as { status?: string } | undefined)?.status === 'approved'
        )
      ).toBe(true)
    );
  });

  it('renders RemoteClaimScreen when unauthenticated and claims via 6-char code or ?pair= token', async () => {
    let authenticated = false;
    const claimBodies: unknown[] = [];
    const statusFor = (): RemoteStatus =>
      authenticated
        ? {
            authMode: 'remote_device',
            remoteEnabled: true,
            machineLabel: 'Studio Mac',
            addresses: [],
            currentDevice: {
              deviceId: 'dev-1',
              label: '我的 iPhone',
              userAgentSummary: 'Safari',
              createdAt: NOW,
              lastSeenAt: NOW
            },
            devices: []
          }
        : {
            authMode: 'unauthenticated',
            remoteEnabled: true,
            machineLabel: 'Studio Mac',
            addresses: [],
            devices: []
          };
    installFetch(
      baseRoutes({
        'GET /api/remote/status': () => statusFor(),
        'POST /api/remote/pairings/claim': (call) => {
          claimBodies.push(call.body);
          authenticated = true;
          return { deviceId: 'dev-1', label: '我的 iPhone', expiresAt: NOW };
        }
      })
    );

    render(<WorkbenchShell />);
    expect(await screen.findByText('Studio Mac')).toBeTruthy();
    const codeInput = screen.getByLabelText('6 位配对短码');
    fireEvent.change(codeInput, { target: { value: 'abc123' } });
    expect((codeInput as HTMLInputElement).value).toBe('ABC123');
    fireEvent.change(screen.getByLabelText('设备名称'), { target: { value: '我的 iPhone' } });
    fireEvent.click(screen.getByRole('button', { name: '使用配对码连接' }));

    await waitFor(() => expect(claimBodies).toHaveLength(1));
    expect(claimBodies[0]).toMatchObject({ code: 'ABC123', deviceLabel: '我的 iPhone' });
    expect(await screen.findByRole('navigation', { name: '主导航' })).toBeTruthy();
    expect(await screen.findByRole('button', { name: '退出此远程设备' })).toBeTruthy();

    cleanup();
    authenticated = false;
    claimBodies.length = 0;
    installFetch(
      baseRoutes({
        'GET /api/remote/status': () => statusFor(),
        'POST /api/remote/pairings/claim': (call) => {
          claimBodies.push(call.body);
          authenticated = true;
          return { deviceId: 'dev-1', label: '我的 iPhone', expiresAt: NOW };
        }
      })
    );
    window.history.replaceState(null, '', '/?pair=qr-token-123&foo=bar');
    render(<WorkbenchShell />);
    expect(await screen.findByText('已检测到扫码配对令牌')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '使用扫码令牌完成配对' }));

    await waitFor(() => expect(claimBodies).toHaveLength(1));
    expect(claimBodies[0]).toEqual({ token: 'qr-token-123' });
    expect(window.location.search).not.toContain('pair=');
    expect(window.location.search).toContain('foo=bar');
    expect(await screen.findByRole('navigation', { name: '主导航' })).toBeTruthy();
  });

  it('preserves undefined permissions when editing and saving a role in RolesPanel', async () => {
    const updatedBodies: unknown[] = [];
    installFetch(
      baseRoutes({
        'GET /api/roles': () => ({ roles: [SAMPLE_ROLES[0]], avatars: [] }),
        'PUT /api/roles/assistant': (call) => {
          updatedBodies.push(call.body);
          return {
            role: { ...(call.body as Record<string, unknown>), id: 'assistant' },
            compatibility: null
          };
        }
      })
    );

    render(<WorkbenchShell />);
    const nav = await screen.findByRole('navigation', { name: '主导航' });
    fireEvent.click(within(nav).getByRole('button', { name: '智能体' }));
    expect(await screen.findByRole('heading', { name: '智能体角色' })).toBeTruthy();

    const nameInput = (await screen.findByLabelText('名称')) as HTMLInputElement;
    await waitFor(() => expect(nameInput.value).toBe('日常助手'));
    const permissionPick = screen.getByRole('combobox', { name: '权限模式' });
    expect(permissionPick.textContent).toContain('默认（不显式覆盖）');

    fireEvent.change(nameInput, { target: { value: '日常助手（已编辑）' } });
    fireEvent.click(screen.getByRole('button', { name: '保存角色' }));

    await waitFor(() => expect(updatedBodies).toHaveLength(1));
    const body = updatedBodies[0] as Record<string, unknown>;
    expect(body).toMatchObject({ id: 'assistant', name: '日常助手（已编辑）' });
    expect('permissions' in body).toBe(false);
    expect(body.permissions).toBeUndefined();
  });
});
