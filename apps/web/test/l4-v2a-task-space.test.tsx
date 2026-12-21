// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  RemoteStatus,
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
} {
  const calls: CallRecord[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl, 'http://localhost');
    const pathOnly = url.pathname;
    let body: unknown;
    if (typeof init?.body === 'string' && init.body.length > 0) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const call: CallRecord = { method, url: rawUrl, path: pathOnly, body };
    calls.push(call);
    const key = `${method} ${pathOnly}`;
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
  return { calls };
}

const NOW = '2026-12-21T08:00:00.000Z';

const LOOPBACK_STATUS: RemoteStatus = {
  authMode: 'local_loopback',
  remoteEnabled: false,
  machineLabel: 'Studio Mac',
  addresses: [],
  devices: []
};

const SAMPLE_ROLES = [
  {
    id: 'manager',
    name: '项目总管',
    description: '统筹项目',
    avatar: 'pixel:manager',
    skillSlugs: [],
    mcpServerNames: [],
    studioAuthority: true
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
  },
  {
    id: 'qa',
    name: '测试验证',
    description: '测试验证',
    avatar: 'pixel:qa',
    skillSlugs: [],
    mcpServerNames: []
  }
];

function baseSnapshot(): TaskSpaceSnapshot {
  const spaceSummary: TaskSpaceSummary = {
    spaceId: 'space-v2',
    title: '支付平台重构',
    projectPath: '/tmp/pay-repo',
    runId: 'run-v2',
    archived: false,
    createdAt: NOW,
    updatedAt: NOW,
    totalTasks: 0,
    inProgress: 0,
    inReview: 0,
    openGates: 0,
    completed: 0,
    counts: { totalTasks: 0, inProgress: 0, inReview: 0, openGates: 0, completed: 0 },
    demandCount: 4,
    awaitingDecisions: 3,
    managerChatRunning: false
  };
  return {
    space: {
      ...spaceSummary,
      autonomyMode: 'plan_then_merge_gate',
      conventions: {
        branchPolicy: 'verify_then_merge',
        baseBranch: 'main',
        branchPrefix: 'feat/',
        protectedPaths: ['package-lock.json'],
        verificationCommands: ['npm test'],
        reviewPolicy: 'readonly_review',
        documents: ['ARCHITECTURE.md', 'README.md']
      }
    },
    spaceId: 'space-v2',
    runId: 'run-v2',
    runState: { runId: 'run-v2', objective: '支付平台重构' },
    isRunning: true,
    seats: [],
    tasks: [],
    convergence: 'empty',
    dispatches: [],
    worktreeLeases: [],
    gates: [],
    blackboard: [],
    autonomyMode: 'plan_then_merge_gate',
    conventions: {
      branchPolicy: 'verify_then_merge',
      baseBranch: 'main',
      branchPrefix: 'feat/',
      protectedPaths: ['package-lock.json'],
      verificationCommands: ['npm test'],
      reviewPolicy: 'readonly_review',
      documents: ['ARCHITECTURE.md', 'README.md']
    },
    agentPool: {
      managerProfileId: 'manager',
      managerChatId: 'mgr-1',
      mode: 'all',
      allowedProfileIds: ['manager', 'coder', 'reviewer', 'qa'],
      managerChatRunning: false,
      proposedRoles: [
        {
          proposalId: 'prop-docs',
          demandId: 'dmd-plan',
          profileId: 'docs-writer',
          name: '文档撰写',
          description: '维护迁移文档',
          status: 'pending',
          createdAt: NOW
        }
      ],
      availableProfiles: SAMPLE_ROLES.map((role) => ({
        ...role,
        studioAuthority: role.id === 'manager',
        ephemeral: null
      }))
    },
    managerChatId: 'mgr-1',
    managerChat: {
      chatId: 'mgr-1',
      id: 'mgr-1',
      title: '支付平台总管',
      running: false,
      unreadCompletedAt: NOW
    },
    managerRunning: false,
    inboxCount: 1,
    demands: [
      {
        demandId: 'dmd-plan',
        spaceId: 'space-v2',
        title: '支付流程改造',
        goal: '拆分支付模块并补齐测试',
        briefMarkdown: '## 目标\n拆分支付模块',
        status: 'awaiting_plan',
        destination: 'manager',
        planSummary: '拆分支付模块与路由',
        planMarkdown: '## 实施方案\n1. 拆分支付路由\n2. 补齐单测',
        proposedRoles: [
          {
            proposalId: 'prop-docs',
            demandId: 'dmd-plan',
            profileId: 'docs-writer',
            name: '文档撰写',
            description: '维护迁移文档',
            status: 'pending',
            createdAt: NOW
          }
        ],
        participants: [],
        subtopics: [],
        nextStepSummary: '下一步：你 · 审批实施方案'
      },
      {
        demandId: 'dmd-merge',
        spaceId: 'space-v2',
        title: '支付分支合入',
        goal: '合入支付实现',
        briefMarkdown: '完成支付实现',
        status: 'awaiting_merge',
        destination: 'manager',
        participants: ['coder', 'reviewer'],
        subtopicIds: ['sub-1'],
        subtopics: [
          {
            subtopicId: 'sub-1',
            demandId: 'dmd-merge',
            title: '支付路由',
            slug: 'pay-route',
            branch: 'feat/pay-route',
            baseBranch: 'main',
            worktreePath: '/tmp/pay-worktree',
            status: 'awaiting_merge',
            worktreeRemoved: false,
            sessions: {
              coder: {
                profileId: 'coder',
                chatId: 'coder-chat-1',
                runtimeId: 'codex',
                roleKind: 'worker',
                readOnly: false,
                status: 'completed'
              },
              reviewer: {
                profileId: 'reviewer',
                chatId: 'reviewer-chat-1',
                runtimeId: 'codex',
                roleKind: 'reviewer',
                readOnly: true,
                status: 'completed'
              }
            },
            peers: [
              {
                profileId: 'coder',
                chatId: 'coder-chat-1',
                runtimeId: 'codex',
                roleKind: 'worker',
                readOnly: false,
                status: 'completed'
              },
              {
                profileId: 'reviewer',
                chatId: 'reviewer-chat-1',
                runtimeId: 'codex',
                roleKind: 'reviewer',
                readOnly: true,
                status: 'completed'
              }
            ],
            participants: ['coder', 'reviewer'],
            createdAt: NOW,
            updatedAt: NOW
          }
        ],
        nextStepSummary: '下一步：你 · 审批合入 feat/pay-route 到 main'
      },
      {
        demandId: 'dmd-ask',
        spaceId: 'space-v2',
        title: '子任务提问需求',
        goal: '等待人类回答',
        briefMarkdown: '等待确认方案',
        status: 'in_progress',
        destination: 'manager',
        participants: ['coder'],
        nextStepSummary: '下一步：你 · 回复 coder 的提问'
      },
      {
        demandId: 'dmd-memo',
        spaceId: 'space-v2',
        title: '待整理备忘事项',
        goal: '稍后整理',
        briefMarkdown: '备忘',
        status: 'memo',
        destination: 'memo',
        participants: [],
        nextStepSummary: '下一步：你 · 整理备忘或立项交给 Manager'
      }
    ],
    subtopics: [
      {
        subtopicId: 'sub-1',
        demandId: 'dmd-merge',
        title: '支付路由',
        slug: 'pay-route',
        branch: 'feat/pay-route',
        baseBranch: 'main',
        worktreePath: '/tmp/pay-worktree',
        status: 'awaiting_merge',
        worktreeRemoved: false,
        sessions: {},
        peers: [],
        participants: ['coder', 'reviewer'],
        createdAt: NOW,
        updatedAt: NOW
      }
    ],
    decisions: [
      {
        kind: 'awaiting_plan',
        demandId: 'dmd-plan',
        title: '支付流程改造',
        summary: '拆分支付模块与路由',
        planMarkdown: '## 实施方案\n1. 拆分支付路由\n2. 补齐单测',
        proposedRoles: [
          {
            proposalId: 'prop-docs',
            demandId: 'dmd-plan',
            profileId: 'docs-writer',
            name: '文档撰写',
            description: '维护迁移文档',
            status: 'pending',
            createdAt: NOW
          }
        ]
      },
      {
        kind: 'awaiting_merge',
        demandId: 'dmd-merge',
        title: '支付分支合入',
        summary: '支付路由 · feat/pay-route → main',
        subtopicId: 'sub-1',
        branch: 'feat/pay-route',
        baseBranch: 'main',
        worktreePath: '/tmp/pay-worktree'
      },
      {
        kind: 'worker_ask',
        demandId: 'dmd-ask',
        title: '子任务提问需求',
        summary: '需要选择方案吗？',
        subtopicId: 'sub-1',
        askId: 'ask-1',
        chatId: 'coder-chat-1',
        profileId: 'coder',
        question: '需要选择方案吗？',
        options: ['方案 A', '方案 B']
      }
    ]
  };
}

function baseRoutes(snapshot: TaskSpaceSnapshot): Record<string, RouteHandler> {
  return {
    'GET /api/remote/status': () => LOOPBACK_STATUS,
    'POST /api/remote/logout': () => ({ ok: true }),
    'PATCH /api/remote/settings': () => LOOPBACK_STATUS,
    'GET /api/chats': () => ({ chats: [] }),
    'GET /api/roles': () => ({ roles: SAMPLE_ROLES, avatars: [] }),
    'GET /api/runtimes': () => ({ runtimes: [] }),
    'GET /api/skills': () => ({ skills: [] }),
    'GET /api/connections/mcps': () => ({ mcps: [] }),
    'GET /api/connections/secrets': () => ({ keys: [] }),
    'GET /api/task-spaces': () => ({
      spaces: [
        {
          ...snapshot.space,
          title: snapshot.space.title,
          projectPath: snapshot.space.projectPath,
          totalTasks: 0,
          inProgress: 0,
          inReview: 0,
          openGates: 0,
          completed: 0,
          demandCount: snapshot.demands?.length ?? 0,
          awaitingDecisions: snapshot.decisions?.length ?? 0,
          managerChatRunning: false
        }
      ]
    }),
    'GET /api/task-spaces/space-v2': () => snapshot,
    'POST /api/task-spaces/space-v2/open-manager': () => ({ chatId: 'mgr-1' }),
    'PATCH /api/task-spaces/space-v2/autonomy': (call) => ({
      ...snapshot,
      autonomyMode: (call.body as { autonomyMode?: string })?.autonomyMode
    }),
    'GET /api/task-spaces/space-v2/subtopics/sub-1/diff': () => ({
      diffStat: {
        leaseId: 'sub-1',
        cwd: '/tmp/pay-worktree',
        changedFiles: [
          { path: 'src/pay.ts', status: 'modified', additions: 4, deletions: 1 }
        ],
        totalAdditions: 4,
        totalDeletions: 1,
        clean: false
      },
      patch:
        'diff --git a/src/pay.ts b/src/pay.ts\n@@ -1 +1 @@\n-old pay\n+new pay',
      diff: 'diff --git a/src/pay.ts b/src/pay.ts\n@@ -1 +1 @@\n-old pay\n+new pay',
      patchTruncated: false,
      baseCommit: 'aaaabbbbccccdddd',
      headCommit: 'ddddeeeeffffgggg',
      mergeBase: 'aaaabbbbccccdddd',
      cwd: '/tmp/pay-worktree',
      branch: 'feat/pay-route'
    }),
    'POST /api/task-spaces/space-v2/demands/dmd-plan/resolve-gate': () => ({
      demand: {
        ...snapshot.demands![0],
        status: 'in_progress',
        decisions: []
      }
    }),
    'POST /api/task-spaces/space-v2/demands/dmd-merge/resolve-gate': () => ({
      demand: {
        ...snapshot.demands![1],
        status: 'done',
        decisions: []
      }
    }),
    'POST /api/task-spaces/space-v2/demands/dmd-ask/resolve-gate': () => ({
      demand: {
        ...snapshot.demands![2],
        status: 'in_progress',
        pendingAsk: null
      }
    }),
    'POST /api/task-spaces/space-v2/demands': () => ({ demandId: 'dmd-new' }),
    'PATCH /api/task-spaces/space-v2/demands/dmd-memo': () => ({
      demand: { ...snapshot.demands![3], status: 'awaiting_plan' },
      promoted: true
    }),
    'PATCH /api/task-spaces/space-v2/conventions': () => snapshot,
    'PATCH /api/task-spaces/space-v2/agent-pool': () => ({ ...snapshot, agentPool: snapshot.agentPool }),
    'POST /api/task-spaces/space-v2/proposed-roles/prop-docs/resolve': () => ({
      proposalId: 'prop-docs',
      status: 'approved'
    })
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
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function openTaskSpace(snapshot: TaskSpaceSnapshot, extraRoutes: Record<string, RouteHandler> = {}) {
  const calls = installFetch({ ...baseRoutes(snapshot), ...extraRoutes });
  render(<WorkbenchShell />);
  const nav = await screen.findByRole('navigation', { name: '主导航' });
  fireEvent.click(within(nav).getByRole('button', { name: '任务空间' }));
  const spaceItem = await screen.findByRole('button', { name: /支付平台重构/ });
  fireEvent.click(spaceItem);
  return calls;
}

describe('L4-V2-A Parallel Demand Space V2 frontend', () => {
  it('renders the project header, hero decision band, demand board, and project config modals', async () => {
    const snapshot = baseSnapshot();
    const { calls } = installFetch(baseRoutes(snapshot));
    render(<WorkbenchShell />);
    const nav = await screen.findByRole('navigation', { name: '主导航' });
    fireEvent.click(within(nav).getByRole('button', { name: '任务空间' }));
    fireEvent.click(await screen.findByRole('button', { name: /支付平台重构/ }));

    expect(await screen.findByText('打开 Manager 对话')).toBeTruthy();
    expect(screen.getByText('ARCHITECTURE.md')).toBeTruthy();
    expect(screen.getByText('后台信箱 1 条待处理')).toBeTruthy();
    expect(await screen.findByRole('heading', { name: '需要我决定 (3)' })).toBeTruthy();

    const planCard = document.querySelector(
      '[data-decision-kind="awaiting_plan"]'
    ) as HTMLElement;
    expect(planCard).toBeTruthy();
    expect(within(planCard).getByText(/拆分支付路由/)).toBeTruthy();
    const proposalCheckbox = within(planCard).getByRole('checkbox');
    expect(proposalCheckbox).toBeChecked();
    fireEvent.click(within(planCard).getByRole('button', { name: '批准并推进' }));
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === 'POST' &&
            call.path === '/api/task-spaces/space-v2/demands/dmd-plan/resolve-gate' &&
            (call.body as Record<string, unknown> | undefined)?.decision === 'approve' &&
            Array.isArray(
              (call.body as Record<string, unknown> | undefined)?.approvedProposalIds
            )
        )
      ).toBe(true)
    );

    const mergeCard = document.querySelector(
      '[data-decision-kind="awaiting_merge"]'
    ) as HTMLElement;
    expect(mergeCard).toBeTruthy();
    expect(await within(mergeCard).findByText('src/pay.ts')).toBeTruthy();
    expect(within(mergeCard).getByText(/new pay/)).toBeTruthy();
    fireEvent.click(within(mergeCard).getByRole('button', { name: '仅归档分支不合入' }));
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.path === '/api/task-spaces/space-v2/demands/dmd-merge/resolve-gate' &&
            (call.body as Record<string, unknown> | undefined)?.archiveOnly === true
        )
      ).toBe(true)
    );

    const askCard = document.querySelector(
      '[data-decision-kind="worker_ask"]'
    ) as HTMLElement;
    expect(askCard).toBeTruthy();
    fireEvent.click(within(askCard).getByRole('button', { name: '方案 A' }));
    expect(within(askCard).getByRole('textbox', { name: '回复子任务提问' })).toHaveValue(
      '方案 A'
    );
    fireEvent.click(within(askCard).getByRole('button', { name: '回复并继续' }));
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.path === '/api/task-spaces/space-v2/demands/dmd-ask/resolve-gate' &&
            (call.body as Record<string, unknown> | undefined)?.reply === '方案 A'
        )
      ).toBe(true)
    );

    // Autonomy picker syncs to backend.
    fireEvent.click(screen.getByRole('combobox', { name: '放权模式' }));
    fireEvent.click(screen.getByRole('option', { name: /全自动合入本地主干/ }));
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.path === '/api/task-spaces/space-v2/autonomy' &&
            (call.body as Record<string, unknown> | undefined)?.autonomyMode ===
              'full_local_auto'
        )
      ).toBe(true)
    );

    // New demand three-destination modal.
    fireEvent.click(screen.getByRole('button', { name: /\+ 新需求/ }));
    const demandDialog = await screen.findByRole('dialog', { name: '+ 新需求' });
    expect(within(demandDialog).getByText('立项并交给 Manager 推进')).toBeTruthy();
    expect(within(demandDialog).getByText('记入待整理备忘')).toBeTruthy();
    expect(within(demandDialog).getByText('加为在途需求子任务')).toBeTruthy();
    fireEvent.click(within(demandDialog).getByRole('button', { name: /记入待整理备忘/ }));
    fireEvent.change(within(demandDialog).getByLabelText('新需求标题'), {
      target: { value: '新备忘需求' }
    });
    fireEvent.click(within(demandDialog).getByRole('button', { name: '创建需求' }));
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === 'POST' &&
            call.path === '/api/task-spaces/space-v2/demands' &&
            (call.body as Record<string, unknown> | undefined)?.destination === 'memo' &&
            (call.body as Record<string, unknown> | undefined)?.title === '新备忘需求'
        )
      ).toBe(true)
    );

    // Conventions modal.
    fireEvent.click(screen.getByRole('button', { name: '项目资料与红线' }));
    const convDialog = await screen.findByRole('dialog', { name: '项目资料与红线' });
    expect(within(convDialog).getByDisplayValue('main')).toBeTruthy();
    fireEvent.change(within(convDialog).getByLabelText('审查策略 reviewPolicy'), {
      target: { value: 'strict_review' }
    });
    fireEvent.click(within(convDialog).getByRole('button', { name: '保存项目规约' }));
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.path === '/api/task-spaces/space-v2/conventions' &&
            (call.body as Record<string, unknown> | undefined)?.reviewPolicy === 'strict_review'
        )
      ).toBe(true)
    );

    // Agent pool modal and proposal resolution.
    fireEvent.click(screen.getByRole('button', { name: '智能体池与总管' }));
    const poolDialog = await screen.findByRole('dialog', { name: '智能体池与总管' });
    expect(within(poolDialog).getByText('文档撰写')).toBeTruthy();
    fireEvent.click(within(poolDialog).getByRole('button', { name: '批准入池' }));
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === 'POST' &&
            call.path === '/api/task-spaces/space-v2/proposed-roles/prop-docs/resolve'
        )
      ).toBe(true)
    );
    fireEvent.click(within(poolDialog).getByRole('button', { name: '保存智能体池' }));
    await waitFor(() =>
      expect(calls.some((call) => call.path === '/api/task-spaces/space-v2/agent-pool')).toBe(true)
    );
  }, 20000);

  it('supports memo promotion, list/board views, workspace drawer editing, recall and chat handoff', async () => {
    const snapshot = baseSnapshot();
    snapshot.decisions = [];
    snapshot.demands = [
      {
        demandId: 'dmd-detail',
        spaceId: 'space-v2',
        title: '支付详情需求',
        goal: '完善支付详情',
        briefMarkdown: '## 原始简报\n补齐支付详情',
        status: 'in_progress',
        destination: 'manager',
        participants: ['coder', 'reviewer'],
        subtopics: [
          {
            subtopicId: 'sub-merged',
            demandId: 'dmd-detail',
            title: '支付详情分支',
            slug: 'pay-detail',
            branch: 'feat/pay-detail',
            baseBranch: 'main',
            worktreePath: '/tmp/pay-detail-worktree',
            status: 'merged',
            worktreeRemoved: true,
            peers: [
              {
                profileId: 'coder',
                chatId: 'coder-detail-chat',
                runtimeId: 'codex',
                roleKind: 'worker',
                readOnly: false,
                status: 'completed'
              },
              {
                profileId: 'reviewer',
                chatId: 'reviewer-detail-chat',
                runtimeId: 'codex',
                roleKind: 'reviewer',
                readOnly: true,
                status: 'completed'
              }
            ],
            participants: ['coder', 'reviewer'],
            createdAt: NOW,
            updatedAt: NOW
          }
        ],
        nextStepSummary: '下一步：项目总管 · 汇总支付详情'
      },
      {
        demandId: 'dmd-memo',
        spaceId: 'space-v2',
        title: '待整理备忘事项',
        goal: '稍后整理',
        briefMarkdown: '备忘',
        status: 'memo',
        destination: 'memo',
        participants: [],
        nextStepSummary: '下一步：你 · 整理备忘或立项交给 Manager'
      }
    ];
    snapshot.subtopics = snapshot.demands[0]!.subtopics ?? [];
    const { calls } = installFetch({
      ...baseRoutes(snapshot),
      'GET /api/task-spaces/space-v2': () => snapshot,
      'PATCH /api/task-spaces/space-v2/demands/dmd-detail': () => ({
        demand: snapshot.demands![0]
      }),
      'POST /api/task-spaces/space-v2/subtopics/sub-merged/recall': () => ({
        recalled: true,
        chatId: 'coder-detail-chat',
        subtopicId: 'sub-merged',
        demand: snapshot.demands![0]
      })
    });
    render(<WorkbenchShell />);
    const nav = await screen.findByRole('navigation', { name: '主导航' });
    fireEvent.click(within(nav).getByRole('button', { name: '任务空间' }));
    fireEvent.click(await screen.findByRole('button', { name: /支付平台重构/ }));

    await screen.findByText('支付详情需求');
    expect(screen.queryByText(/需要我决定/)).toBeNull();

    // Memo tab + promote action.
    fireEvent.click(screen.getByRole('tab', { name: '待整理备忘' }));
    expect(screen.getByText('待整理备忘事项')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '立项交给 Manager' }));
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === 'PATCH' &&
            call.path === '/api/task-spaces/space-v2/demands/dmd-memo' &&
            (call.body as Record<string, unknown> | undefined)?.promoteToManager === true
        )
      ).toBe(true)
    );

    // Back to active tab and toggle board view.
    fireEvent.click(screen.getByRole('tab', { name: '进行中' }));
    fireEvent.click(screen.getByRole('button', { name: '看板' }));
    expect(document.querySelector('.tsv2-board-columns')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '列表' }));
    expect(document.querySelector('.tsv2-demand-list')).toBeTruthy();

    fireEvent.click(screen.getByText('支付详情需求'));
    const drawer = await screen.findByRole('region', { name: '需求工作台 支付详情需求' });
    expect(within(drawer).getByText('🌿 feat/pay-detail')).toBeTruthy();
    expect(within(drawer).getByLabelText('需求简报 Markdown')).toHaveValue(
      '## 原始简报\n补齐支付详情'
    );

    fireEvent.click(within(drawer).getByRole('button', { name: /捞回返工/ }));
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === 'POST' &&
            call.path === '/api/task-spaces/space-v2/subtopics/sub-merged/recall' &&
            (call.body as Record<string, unknown> | undefined)?.profileId === 'coder'
        )
      ).toBe(true)
    );

    fireEvent.change(within(drawer).getByLabelText('需求简报 Markdown'), {
      target: { value: '## 更新后的简报\n已补齐' }
    });
    fireEvent.click(within(drawer).getByRole('button', { name: '保存需求' }));
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === 'PATCH' &&
            call.path === '/api/task-spaces/space-v2/demands/dmd-detail' &&
            (call.body as Record<string, unknown> | undefined)?.briefMarkdown ===
              '## 更新后的简报\n已补齐'
        )
      ).toBe(true)
    );

    fireEvent.click(within(drawer).getByRole('button', { name: /coder/ }));
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: '对话' })).toBeTruthy()
    );
    expect(window.localStorage.getItem('sidera.pendingChatId')).toBe('coder-detail-chat');
  }, 20000);

  it('opens the manager chat tab from the project header', async () => {
    const snapshot = baseSnapshot();
    snapshot.decisions = [];
    const { calls } = installFetch(baseRoutes(snapshot));
    render(<WorkbenchShell />);
    const nav = await screen.findByRole('navigation', { name: '主导航' });
    fireEvent.click(within(nav).getByRole('button', { name: '任务空间' }));
    fireEvent.click(await screen.findByRole('button', { name: /支付平台重构/ }));
    fireEvent.click(await screen.findByRole('button', { name: '打开 Manager 对话' }));
    await waitFor(() =>
      expect(calls.some((call) => call.path.endsWith('/open-manager'))).toBe(true)
    );
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: '对话' })).toBeTruthy()
    );
    expect(window.localStorage.getItem('sidera.pendingChatId')).toBe('mgr-1');
  });

  it('keeps all task-space source subfiles within 450 lines and free of native select / window dialogs', () => {
    const panelDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      'src',
      'panels',
      'task-space'
    );
    const files = fs
      .readdirSync(panelDir)
      .filter((entry) => /\.(ts|tsx)$/.test(entry))
      .map((entry) => path.join(panelDir, entry));
    expect(files.length).toBeGreaterThanOrEqual(6);
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      expect(content.split(/\r?\n/).length, `${path.basename(file)} line count`).toBeLessThanOrEqual(
        450
      );
      expect(content).not.toMatch(/<select\b/i);
      expect(content).not.toContain('window.confirm');
      expect(content).not.toContain('window.alert');
      expect(content).not.toContain('window.prompt');
    }
  });
});
