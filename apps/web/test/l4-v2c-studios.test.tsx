// @vitest-environment jsdom
import * as React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  RemoteStatus,
  RuntimeOverviewEntry,
  RuntimeUsageAnalyticsResponse
} from '../src/shared/types';
import { WorkbenchShell } from '../src/shell/WorkbenchShell';

class MockEventSource {
  static instances: MockEventSource[] = [];
  readonly url: string;
  readyState = 1;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }
  close(): void {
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
  readonly query: URLSearchParams;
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
    const parsed = new URL(rawUrl, 'http://localhost');
    const path = parsed.pathname;
    let body: unknown;
    if (typeof init?.body === 'string' && init.body.length > 0) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const call: CallRecord = {
      method,
      url: rawUrl,
      path,
      body,
      query: parsed.searchParams
    };
    calls.push(call);
    const handler = handlers[`${method} ${path}`];
    const payload = handler ? handler(call) : { error: 'not_found', message: `${method} ${path}` };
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

const LOOPBACK: RemoteStatus = {
  authMode: 'local_loopback',
  remoteEnabled: true,
  machineLabel: 'Studio Mac',
  addresses: [],
  devices: []
};

const ROLES = [
  {
    id: 'assistant',
    name: '日常助手',
    description: '通用助手',
    avatar: 'pixel:assistant',
    skillSlugs: [],
    mcpServerNames: [],
    studioAuthority: false,
    recentChats: [
      {
        chatId: 'chat-recent-1',
        sessionId: 'chat-recent-1',
        title: '发布计划讨论',
        updatedAt: NOW,
        runtimeId: 'claude',
        cwd: '/tmp/project',
        running: false
      }
    ]
  },
  {
    id: 'coder',
    name: '全栈开发',
    description: '实现代码',
    avatar: 'pixel:coder',
    skillSlugs: [],
    mcpServerNames: [],
    studioAuthority: false
  },
  {
    id: 'qa',
    name: '测试验证',
    description: '测试验证',
    avatar: 'pixel:qa',
    skillSlugs: [],
    mcpServerNames: [],
    studioAuthority: false
  }
];

const RUNTIMES: RuntimeOverviewEntry[] = [
  {
    id: 'claude',
    descriptor: {
      id: 'claude',
      brand: { name: 'Claude Code', icon: 'claude' },
      binaryNames: ['claude'],
      binaryOverrideEnv: 'OAR_CLAUDE_BIN',
      supportsCrossCwdResume: true,
      supportsHistoryInjection: false
    },
    probe: {
      runtimeId: 'claude',
      installed: true,
      binaryPath: '/usr/local/bin/claude',
      version: '1.0.0',
      meetsMinVersion: true,
      capabilities: {
        steer: true,
        images: true,
        manualCompaction: true,
        historyInjection: false,
        sideQuestion: true,
        ephemeral: true,
        upgrade: true,
        mcpTransports: ['stdio', 'http'],
        supportsMcpCredentials: true,
        supportsSystemPromptReplace: true,
        supportsAppendSystemPrompt: true,
        supportsNativeReadOnly: true,
        supportsSandboxReadOnlyFallback: true
      }
    },
    binaryPath: null
  },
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
      capabilities: {
        steer: true,
        images: true,
        manualCompaction: true,
        historyInjection: true,
        sideQuestion: true,
        ephemeral: true,
        upgrade: true,
        mcpTransports: ['stdio', 'http'],
        supportsMcpCredentials: true,
        supportsSystemPromptReplace: true,
        supportsAppendSystemPrompt: true,
        supportsNativeReadOnly: true,
        supportsSandboxReadOnlyFallback: true
      }
    },
    binaryPath: null
  }
];

const USAGE_BASE: RuntimeUsageAnalyticsResponse = {
  computedAt: NOW,
  days: 7,
  scope: 'all',
  kind: 'all',
  provider: null,
  totals: {
    sessions: 3,
    requests: 5,
    inputTokens: 10000,
    outputTokens: 5000,
    cacheReadTokens: 2000,
    cacheWriteTokens: 100,
    totalTokens: 15000,
    costUsd: 1.25,
    cacheSavingsUsd: 0.3,
    unpricedRequests: 1,
    failedRequests: 1,
    completedRequests: 4,
    cacheHitRate: 0.2
  },
  sourceTotals: {
    sidera: {
      sessions: 2,
      requests: 3,
      inputTokens: 6000,
      outputTokens: 3000,
      cacheReadTokens: 1200,
      cacheWriteTokens: 100,
      totalTokens: 9000,
      costUsd: 0.75,
      cacheSavingsUsd: 0.18,
      unpricedRequests: 0,
      failedRequests: 1,
      completedRequests: 2,
      cacheHitRate: 0.2
    },
    local: {
      sessions: 1,
      requests: 2,
      inputTokens: 4000,
      outputTokens: 2000,
      cacheReadTokens: 800,
      cacheWriteTokens: 0,
      totalTokens: 6000,
      costUsd: 0.5,
      cacheSavingsUsd: 0.12,
      unpricedRequests: 1,
      failedRequests: 0,
      completedRequests: 2,
      cacheHitRate: 0.2
    }
  },
  series: [
    {
      date: '2026-12-20',
      totals: { ...USAGE_BASE_TOTALS(), requests: 2, totalTokens: 5000, costUsd: 0.4 },
      byModel: {
        'claude-sonnet-4-5': {
          requests: 2,
          inputTokens: 3500,
          outputTokens: 1500,
          cacheReadTokens: 700,
          totalTokens: 5000,
          costUsd: 0.4
        }
      },
      tokens: 5000,
      costUsd: 0.4
    },
    {
      date: '2026-12-21',
      totals: { ...USAGE_BASE_TOTALS(), requests: 3, totalTokens: 10000, costUsd: 0.85 },
      byModel: {
        'claude-sonnet-4-5': {
          requests: 2,
          inputTokens: 4000,
          outputTokens: 2000,
          cacheReadTokens: 800,
          totalTokens: 6000,
          costUsd: 0.55
        },
        'gpt-5': {
          requests: 1,
          inputTokens: 2500,
          outputTokens: 1500,
          cacheReadTokens: 500,
          totalTokens: 4000,
          costUsd: 0.3
        }
      },
      tokens: 10000,
      costUsd: 0.85
    }
  ],
  byModel: [
    {
      ...USAGE_BASE_TOTALS(),
      key: 'claude-sonnet-4-5',
      label: 'claude-sonnet-4-5',
      model: 'claude-sonnet-4-5',
      provider: 'anthropic'
    },
    {
      ...USAGE_BASE_TOTALS(),
      key: 'gpt-5',
      label: 'gpt-5',
      model: 'gpt-5',
      provider: 'openai',
      requests: 2,
      totalTokens: 6000,
      costUsd: 0.85
    }
  ],
  byProvider: [
    {
      ...USAGE_BASE_TOTALS(),
      key: 'anthropic',
      label: 'anthropic',
      provider: 'anthropic',
      requests: 3,
      totalTokens: 9000,
      costUsd: 0.75
    },
    {
      ...USAGE_BASE_TOTALS(),
      key: 'openai',
      label: 'openai',
      provider: 'openai',
      requests: 2,
      totalTokens: 6000,
      costUsd: 0.5
    }
  ],
  byRuntimeKind: [
    {
      ...USAGE_BASE_TOTALS(),
      key: 'claude',
      label: 'claude',
      runtimeKind: 'claude',
      requests: 4,
      totalTokens: 12000,
      costUsd: 1
    }
  ],
  byRole: [
    {
      ...USAGE_BASE_TOTALS(),
      key: 'coder',
      label: '全栈开发',
      roleId: 'coder',
      roleName: '全栈开发',
      requests: 5,
      totalTokens: 15000,
      costUsd: 1.25
    }
  ],
  availableProviders: ['anthropic', 'openai']
};

function USAGE_BASE_TOTALS(): RuntimeUsageAnalyticsResponse['totals'] {
  return {
    sessions: 1,
    requests: 1,
    inputTokens: 1000,
    outputTokens: 500,
    cacheReadTokens: 200,
    cacheWriteTokens: 0,
    totalTokens: 1500,
    costUsd: 0.2,
    cacheSavingsUsd: 0.05,
    unpricedRequests: 0,
    failedRequests: 0,
    completedRequests: 1,
    cacheHitRate: 0.2
  };
}

function baseRoutes(overrides: Record<string, RouteHandler> = {}): Record<string, RouteHandler> {
  return {
    'GET /api/remote/status': () => LOOPBACK,
    'POST /api/remote/logout': () => ({ ok: true }),
    'PATCH /api/remote/settings': () => LOOPBACK,
    'GET /api/task-spaces': () => ({ spaces: [] }),
    'GET /api/chats': () => ({ chats: [] }),
    'GET /api/roles': () => ({ roles: ROLES, avatars: [], presets: undefined }),
    'POST /api/roles/validate': (call) => ({
      profile: (call.body as Record<string, unknown>).profile,
      runtimeId: (call.body as Record<string, unknown>).runtimeId,
      capabilitiesAvailable: true,
      valid: true,
      issues: []
    }),
    'GET /api/skills': () => ({ skills: [] }),
    'GET /api/skills/updates': () => ({ checkedAt: NOW, items: {}, jobs: [] }),
    'GET /api/roles/assistant/chats': () => ({
      roleId: 'assistant',
      chats: ROLES[0]!.recentChats
    }),
    'GET /api/runtimes': () => ({ runtimes: RUNTIMES }),
    'POST /api/runtimes/probe': () => ({ probes: [], runtimes: RUNTIMES }),
    'GET /api/runtimes/update-jobs': () => ({ jobs: [] }),
    'GET /api/runtimes/usage': () => USAGE_BASE,
    'GET /api/connections/mcps': () => ({ mcps: [] }),
    'GET /api/connections/secrets': () => ({ keys: [] }),
    'GET /api/connections/mcp-templates': () => ({ templates: [] }),
    'GET /api/connections/memories': () => ({ memories: [] }),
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

describe('L4-V2-C studio frontend', () => {
  it('renders Magpie usage trend controls/chart/tooltip/breakdown, trainingOptIn warning, and model-to-role routing', async () => {
    const { calls } = installFetch(
      baseRoutes({
        'GET /api/runtimes/usage': (call) => ({
          ...USAGE_BASE,
          days: Number(call.query.get('days') ?? 7),
          scope: (call.query.get('scope') ?? 'all') as RuntimeUsageAnalyticsResponse['scope'],
          provider: call.query.get('provider'),
          kind: call.query.get('kind') ?? 'all'
        }),
        'GET /api/runtimes/claude/auth': () => ({
          runtimeId: 'claude',
          authenticated: true,
          method: 'oauth',
          accountLabel: 'dev@example.com',
          trainingOptIn: true
        }),
        'GET /api/runtimes/claude/models': () => ({
          runtimeId: 'claude',
          models: [
            {
              id: 'claude-sonnet-4-5',
              label: 'Claude Sonnet 4.5',
              effortLevels: ['low', 'medium', 'high'],
              effortDetails: [
                { id: 'low', displayName: 'Low', description: '快速回复' },
                { id: 'high', displayName: 'High', description: '深度推理' }
              ],
              defaultEffort: 'high',
              contextWindow: 200000,
              supportsImages: true
            }
          ]
        }),
        'GET /api/runtimes/claude/usage': () => ({
          runtimeId: 'claude',
          planName: 'Pro',
          windows: [{ label: '5h', remainingPercent: 80 }]
        })
      })
    );
    render(<WorkbenchShell />);
    const nav = await screen.findByRole('navigation', { name: '主导航' });
    fireEvent.click(within(nav).getByRole('button', { name: '运行时' }));
    expect(await screen.findByRole('heading', { name: '全部运行时总览' })).toBeTruthy();
    expect(await screen.findByTestId('usage-trend-view')).toBeTruthy();
    expect(await screen.findByText('$1.2500')).toBeTruthy();
    const metricCards = screen.getByTestId('usage-metric-cards');
    expect(within(metricCards).getByText('等价费用')).toBeTruthy();
    expect(within(metricCards).getByText('对话与请求')).toBeTruthy();
    expect(within(metricCards).getByText('总 Token')).toBeTruthy();
    expect(within(metricCards).getByText('缓存命中率')).toBeTruthy();
    expect(screen.getByText('15.0k')).toBeTruthy();
    expect(screen.getByText('20.0%')).toBeTruthy();
    expect(screen.getByText(/缓存节省 \$0\.3000/)).toBeTruthy();

    expect(calls.some((call) => call.path === '/api/runtimes/usage')).toBe(true);
    const initialUsageCall = calls.find((call) => call.path === '/api/runtimes/usage');
    expect(initialUsageCall?.query.get('days')).toBe('7');
    expect(initialUsageCall?.query.get('scope')).toBe('all');
    expect(initialUsageCall?.query.get('refresh')).toBe('0');

    const bar = await screen.findByTestId('usage-bar-2026-12-21');
    fireEvent.mouseEnter(bar);
    const tooltip = await screen.findByTestId('usage-chart-tooltip');
    expect(tooltip.textContent).toContain('gpt-5');
    expect(tooltip.textContent).toContain('claude-sonnet-4-5');

    const costToggle = screen.getByRole('button', { name: '费用 ($)' });
    fireEvent.click(costToggle);
    expect(costToggle.getAttribute('aria-pressed')).toBe('true');
    const legendButton = within(screen.getByTestId('usage-model-legend')).getByRole('button', {
      name: /claude-sonnet-4-5/
    });
    fireEvent.click(legendButton);
    expect(legendButton.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByRole('tab', { name: '按供应商' }));
    expect(await screen.findByTestId('usage-breakdown-row-anthropic')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '仅 SIDERA' }));
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.path === '/api/runtimes/usage' && call.query.get('scope') === 'sidera'
        )
      ).toBe(true)
    );
    fireEvent.click(screen.getByRole('button', { name: '30 天' }));
    await waitFor(() =>
      expect(
        calls.some(
          (call) => call.path === '/api/runtimes/usage' && call.query.get('days') === '30'
        )
      ).toBe(true)
    );
    fireEvent.click(screen.getByRole('button', { name: 'OpenAI' }));
    await waitFor(() =>
      expect(
        calls.some(
          (call) => call.path === '/api/runtimes/usage' && call.query.get('provider') === 'openai'
        )
      ).toBe(true)
    );
    fireEvent.click(screen.getByRole('button', { name: /刷新/ }));
    await waitFor(() =>
      expect(
        calls.some(
          (call) => call.path === '/api/runtimes/usage' && call.query.get('refresh') === '1'
        )
      ).toBe(true)
    );

    const claudeShelfButton = screen.getAllByRole('button', { name: /Claude Code/ })[0]!;
    fireEvent.click(claudeShelfButton);
    expect(await screen.findByTestId('training-optin-warning')).toBeTruthy();
    expect(screen.getByTestId('training-optin-warning').textContent).toContain(
      '当前账号/配置开启了厂商模型训练数据共享，请注意代码隐私'
    );
    fireEvent.click(screen.getByRole('tab', { name: '登录态与可用模型' }));
    expect(await screen.findByText(/effortLevels：low \/ medium \/ high/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '用此模型创建智能体' }));
    expect(await screen.findByRole('heading', { name: '智能体角色' })).toBeTruthy();
    expect(await screen.findByRole('heading', { name: '新建智能体角色' })).toBeTruthy();
    await waitFor(() => {
      const modelInput = screen.getByLabelText('首选模型 preferredModel') as HTMLInputElement;
      expect(modelInput.value).toBe('claude-sonnet-4-5');
    });
  });

  it('renders managedExternally update guidance and persistent background upgrade receipts', async () => {
    const postedBodies: unknown[] = [];
    installFetch(
      baseRoutes({
        'POST /api/runtimes/check-updates': () => ({
          checkedAt: NOW,
          oarDriver: {
            packageName: '@botiverse/oar',
            installedVersion: '0.155.4',
            latestVersion: '0.155.4',
            updateAvailable: false
          },
          runtimes: {
            claude: {
              runtimeId: 'claude',
              currentVersion: '1.0.0',
              latestVersion: '1.2.0',
              updateAvailable: true,
              managedExternally: true,
              unavailableReason: 'installed by homebrew'
            },
            codex: {
              runtimeId: 'codex',
              currentVersion: '1.0.0',
              latestVersion: '2.0.0',
              updateAvailable: true
            }
          }
        }),
        'POST /api/runtimes/update-jobs': (call) => {
          postedBodies.push(call.body);
          return {
            jobs: [
              {
                id: 'rtjob-1',
                runtimeId: 'codex',
                status: 'succeeded',
                previousVersion: '1.0.0',
                installedVersion: '2.0.0',
                output: 'codex upgraded successfully',
                message: '已升级 1.0.0 → 2.0.0',
                queuedAt: NOW
              }
            ]
          };
        }
      })
    );
    render(<WorkbenchShell />);
    const nav = await screen.findByRole('navigation', { name: '主导航' });
    fireEvent.click(within(nav).getByRole('button', { name: '运行时' }));
    expect(await screen.findByRole('heading', { name: '全部运行时总览' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '检查 OAR 驱动与 CLI 更新' }));
    const resultCard = await screen.findByTestId('runtime-update-result');
    expect(resultCard.textContent).toContain(
      '已装 1.0.0 → 最新 1.2.0（由外部包管理器托管，请用对应包管理器更新）'
    );
    expect(resultCard.textContent).toContain('installed by homebrew');
    const claudeUpdateCard = resultCard.querySelector('[data-runtime="claude"]') as HTMLElement;
    expect(within(claudeUpdateCard).queryByRole('button', { name: '一键升级' })).toBeNull();
    expect(within(claudeUpdateCard).getByText(/由外部包管理器托管，请用对应包管理器更新/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '批量升级可更新项' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '批量升级可更新项' }));
    await waitFor(() => expect(postedBodies).toHaveLength(1));
    expect(postedBodies[0]).toEqual({ runtimeIds: ['codex'] });
    const jobsCard = await screen.findByTestId('runtime-update-jobs');
    expect(jobsCard.textContent).toContain('已完成 (succeeded)');
    expect(jobsCard.textContent).toContain('codex upgraded successfully');
  });

  it('supports role studio templates, prompt preview/insert, AI draft, ephemeral promotion, and inline host skill import', async () => {
    const promotedBodies: unknown[] = [];
    const importBodies: unknown[] = [];
    const ephemeralRole = {
      id: 'docs-temp',
      name: '文档补位',
      description: '临时需求补位',
      avatar: 'pixel:detective',
      skillSlugs: [],
      mcpServerNames: [],
      studioAuthority: false,
      ephemeral: {
        demandId: 'demand-1',
        demandTitle: '文档梳理',
        spaceId: 'space-1',
        archived: false,
        createdAt: NOW
      }
    };
    installFetch(
      baseRoutes({
        'GET /api/roles': () => ({
          roles: [...ROLES, ephemeralRole],
          avatars: [],
          presets: undefined
        }),
        'GET /api/skills': () => ({
          skills: [
            {
              slug: 'host-skill',
              name: 'Host Skill',
              description: 'Imported locally',
              sourceDir: '/tmp/host-skill',
              source: 'managed'
            }
          ]
        }),
        'POST /api/roles/docs-temp/promote': (call) => {
          promotedBodies.push(call.body);
          return { promoted: true, role: { ...ephemeralRole, ephemeral: null } };
        },
        'POST /api/roles/ai-draft': () => ({
          draft: {
            id: 'ai-reviewer',
            name: 'AI 审查员',
            description: '只读审查支付合同',
            avatar: 'pixel:reviewer',
            appendSystemPrompt: '逐条检查风险。',
            permissions: { mode: 'read-only' }
          }
        }),
        'GET /api/skills-host/discover': () => ({
          skills: [
            {
              slug: 'host-skill',
              name: 'Host Skill',
              description: 'Found on host',
              sourceDir: '/tmp/host-skill',
              skillMdPath: '/tmp/host-skill/SKILL.md',
              rootDir: '/root'
            }
          ]
        }),
        'POST /api/skills-host/import': (call) => {
          importBodies.push(call.body);
          return {
            imported: [
              {
                slug: 'host-skill',
                name: 'Host Skill',
                description: 'Imported locally',
                sourceDir: '/tmp/host-skill',
                source: 'managed'
              }
            ]
          };
        }
      })
    );
    render(<WorkbenchShell />);
    const nav = await screen.findByRole('navigation', { name: '主导航' });
    fireEvent.click(within(nav).getByRole('button', { name: '智能体' }));
    expect(await screen.findByRole('heading', { name: '智能体角色' })).toBeTruthy();
    await waitFor(() =>
      expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('日常助手')
    );
    expect(screen.getByText('发布计划讨论')).toBeTruthy();
    expect(screen.queryByText('文档补位')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '显示临时补位角色 (1)' }));
    expect(await screen.findByText('文档补位')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '转为常驻' }));
    await waitFor(() => expect(promotedBodies.length).toBeGreaterThanOrEqual(1));
    await waitFor(() => expect(screen.queryByText('临时补位')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: '新建角色' }));
    expect(await screen.findByRole('heading', { name: '新建智能体角色' })).toBeTruthy();
    for (const presetName of [
      '项目总管',
      '全栈开发',
      'UI 设计',
      '代码审查',
      '测试验证',
      '日常助手'
    ]) {
      expect(screen.getAllByRole('button', { name: presetName }).length).toBeGreaterThan(0);
    }
    fireEvent.click(screen.getAllByRole('button', { name: '代码审查' })[0]!);
    expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('代码审查');
    expect(screen.getByRole('combobox', { name: '权限模式' }).textContent).toContain('只读');
    const authority = document.getElementById('role-studio-authority') as HTMLInputElement;
    expect(authority.checked).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '插入角色模板' }));
    const appendPrompt = screen.getByLabelText(
      '追加系统提示词 appendSystemPrompt'
    ) as HTMLTextAreaElement;
    expect(appendPrompt.value).toContain('协同协议');
    fireEvent.click(screen.getByRole('tab', { name: /Markdown 预览/ }));
    expect(await screen.findByTestId('role-prompt-preview')).toHaveTextContent('协同协议');

    fireEvent.click(screen.getByRole('tab', { name: 'AI 帮我创建' }));
    expect(await screen.findByTestId('role-ai-draft-card')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('用一句话描述角色职责与边界'), {
      target: { value: '只读审查支付合同' }
    });
    fireEvent.click(screen.getByRole('button', { name: 'AI 生成角色草稿' }));
    await waitFor(() =>
      expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('AI 审查员')
    );
    expect((screen.getByLabelText('角色 ID') as HTMLInputElement).value).toBe('ai-reviewer');

    fireEvent.click(screen.getByRole('button', { name: '从本机导入技能' }));
    const importDialog = await screen.findByRole('dialog', { name: '从本机导入技能' });
    const checkbox = await within(importDialog).findByRole('checkbox', {
      name: '选择导入 Host Skill'
    });
    expect((checkbox as HTMLInputElement).checked).toBe(false);
    fireEvent.click(checkbox);
    fireEvent.click(within(importDialog).getByRole('button', { name: '导入所选 (1)' }));
    await waitFor(() => expect(importBodies).toHaveLength(1));
    expect(importBodies[0]).toEqual({ sourceDirs: ['/tmp/host-skill'] });
    expect(await screen.findByText(/已挂载技能 \(1\)/)).toBeTruthy();
  });

  it('drives skills 4-channel update center, batch confirm/receipts, structured form assignment, and host scan defaults', async () => {
    const batchBodies: unknown[] = [];
    const createBodies: unknown[] = [];
    const importBodies: unknown[] = [];
    const githubSkill = {
      slug: 'github-skill',
      name: 'GitHub Skill',
      description: 'Remote skill',
      sourceDir: '/tmp/skills/github-skill',
      source: 'managed'
    };
    const skillsList = [
      githubSkill,
      {
        slug: 'form-skill',
        name: 'Form Skill',
        description: 'Local skill',
        sourceDir: '/tmp/skills/form-skill',
        source: 'managed'
      }
    ];
    const { calls } = installFetch(
      baseRoutes({
        'GET /api/skills': () => ({ skills: skillsList }),
        'GET /api/skills/github-skill': () => ({
          skill: githubSkill,
          content:
            '---\nname: github-skill\ndescription: Remote skill\nversion: 1.0.0\n---\n\n# GitHub Skill\n'
        }),
        'GET /api/skills/updates': () => ({
          checkedAt: NOW,
          items: {
            'github-skill': {
              slug: 'github-skill',
              channel: 'github',
              installedVersion: '1.0.0',
              latestVersion: '2.0.0',
              updateAvailable: true,
              canOneClickUpdate: true,
              sourceLabel: 'acme/skills'
            },
            'form-skill': {
              slug: 'form-skill',
              channel: 'local_created',
              installedVersion: 'local',
              latestVersion: 'local',
              updateAvailable: false,
              canOneClickUpdate: false,
              sourceLabel: '工作台创建'
            }
          },
          jobs: []
        }),
        'POST /api/skills/updates/batch': (call) => {
          batchBodies.push(call.body);
          return {
            batchId: 'batch-1',
            jobs: [
              {
                id: 'job-batch-1',
                slug: 'github-skill',
                batch: true,
                batchId: 'batch-1',
                status: 'succeeded',
                channel: 'github',
                sourceLabel: 'acme/skills',
                previousVersion: '1.0.0',
                latestVersion: '2.0.0',
                message: '已更新至 2.0.0',
                queuedAt: NOW,
                finishedAt: NOW
              }
            ]
          };
        },
        'POST /api/skills': (call) => {
          createBodies.push(call.body);
          return {
            skill: {
              slug: 'form-skill',
              name: 'Form Skill',
              description: 'Synced description',
              sourceDir: '/tmp/skills/form-skill',
              source: 'managed'
            }
          };
        },
        'GET /api/skills-host/discover': () => ({
          skills: [
            {
              slug: 'find-skill',
              name: 'Find Skill',
              description: 'Found via scan',
              sourceDir: '/tmp/host/find-skill',
              skillMdPath: '/tmp/host/find-skill/SKILL.md',
              rootDir: '/tmp/host'
            }
          ]
        }),
        'POST /api/system/pick-path': () => ({
          cancelled: false,
          path: '/tmp/picked-skill',
          isDirectory: true
        }),
        'POST /api/skills-host/import': (call) => {
          importBodies.push(call.body);
          const body = call.body as { sourceDirs: string[] };
          return {
            imported: [
              {
                slug: body.sourceDirs[0]?.split('/').pop() ?? 'imported',
                name: 'Imported Skill',
                description: 'Imported',
                sourceDir: body.sourceDirs[0] ?? '',
                source: 'managed'
              }
            ]
          };
        }
      })
    );
    render(<WorkbenchShell />);
    const nav = await screen.findByRole('navigation', { name: '主导航' });
    fireEvent.click(within(nav).getByRole('button', { name: '技能库' }));
    expect(await screen.findByRole('heading', { name: '技能库' })).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: /GitHub Skill/ }));
    const band = await screen.findByTestId('skill-update-band');
    expect(band.textContent).toContain('GitHub');
    expect(band.textContent).toContain('已安装 1.0.0 → 最新 2.0.0');
    expect(within(band).getByRole('button', { name: /一键更新/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '检查更新' }));
    await waitFor(() =>
      expect(calls.some((call) => call.path === '/api/skills/updates')).toBe(true)
    );

    fireEvent.click(screen.getByRole('button', { name: /批量更新 \(1\)/ }));
    const batchDialog = await screen.findByRole('dialog', {
      name: /确认批量更新技能（版本变更对比）/
    });
    expect(batchDialog.textContent).toContain('1.0.0 → 2.0.0');
    fireEvent.click(within(batchDialog).getByRole('button', { name: /确认更新 \(1\)/ }));
    await waitFor(() => expect(batchBodies).toEqual([{ slugs: ['github-skill'] }]));
    const jobsCard = await screen.findByTestId('skill-update-jobs');
    expect(jobsCard.textContent).toContain('成功 (succeeded)');
    expect(jobsCard.textContent).toContain('已更新至 2.0.0');
    fireEvent.click(screen.getByRole('tab', { name: 'Markdown 预览' }));
    expect(await screen.findByTestId('skill-markdown-preview')).toBeTruthy();
    expect(screen.getByTestId('skill-update-jobs')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '新建技能' }));
    const nameInput = screen.getByLabelText('技能名称') as HTMLInputElement;
    const descInput = screen.getByLabelText('技能描述') as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: 'Form Skill' } });
    fireEvent.change(descInput, { target: { value: 'Synced description' } });
    const contentInput = screen.getByLabelText('SKILL.md 内容') as HTMLTextAreaElement;
    expect(contentInput.value).toContain('name: "Form Skill"');
    expect(contentInput.value).toContain('description: "Synced description"');
    fireEvent.click(screen.getByRole('checkbox', { name: /全栈开发（coder）/ }));
    fireEvent.click(screen.getByRole('button', { name: '保存技能' }));
    await waitFor(() => expect(createBodies).toHaveLength(1));
    expect(createBodies[0]).toMatchObject({
      name: 'Form Skill',
      description: 'Synced description',
      assignToProfileIds: ['coder']
    });
    expect((createBodies[0] as { content: string }).content).toContain('# New Skill');

    fireEvent.click(screen.getByRole('button', { name: '扫描导入本机技能' }));
    const discoverDialog = await screen.findByRole('dialog', { name: '扫描导入本机技能' });
    const hostCheckbox = await within(discoverDialog).findByRole('checkbox', {
      name: '选择导入 Find Skill'
    });
    expect((hostCheckbox as HTMLInputElement).checked).toBe(false);
    fireEvent.change(
      within(discoverDialog).getByLabelText('搜索发现的本机技能'),
      { target: { value: 'find-skill' } }
    );
    expect(
      within(discoverDialog).getByText(/\/tmp\/host\/find-skill/)
    ).toBeTruthy();
    fireEvent.click(hostCheckbox);
    fireEvent.click(within(discoverDialog).getByRole('checkbox', { name: /测试验证（qa）/ }));
    fireEvent.click(within(discoverDialog).getByRole('button', { name: '导入所选 (1)' }));
    await waitFor(() => expect(importBodies).toHaveLength(1));
    expect(importBodies[0]).toMatchObject({
      sourceDirs: ['/tmp/host/find-skill'],
      assignToProfileIds: ['qa']
    });

    fireEvent.click(screen.getByRole('button', { name: '扫描导入本机技能' }));
    const discoverDialog2 = await screen.findByRole('dialog', { name: '扫描导入本机技能' });
    await within(discoverDialog2).findByText('Find Skill');
    fireEvent.click(
      within(discoverDialog2).getByRole('button', { name: /从访达选择技能文件夹/ })
    );
    await waitFor(() => expect(importBodies).toHaveLength(2));
    expect(importBodies[1]).toMatchObject({ sourceDirs: ['/tmp/picked-skill'] });
  });

  it('supports MCP templates/cwd picker/one-step assign and managed memory CRUD/search', async () => {
    const mcpBodies: unknown[] = [];
    const memoryBodies: unknown[] = [];
    const deleteCalls: string[] = [];
    const memories = [
      {
        id: 'mem-existing',
        title: '发布红线',
        content: '严禁执行 git push',
        scope: 'project',
        scopeTarget: '/tmp/repo',
        tags: ['release'],
        createdAt: NOW,
        updatedAt: NOW
      }
    ];
    const { calls } = installFetch(
      baseRoutes({
        'GET /api/connections/mcp-templates': () => ({
          templates: [
            {
              id: 'filesystem',
              name: 'filesystem',
              title: '本地文件系统',
              description: 'files',
              transport: 'stdio',
              command: 'npx',
              args: ['-y', '@modelcontextprotocol/server-filesystem', '/path/to/workspace']
            },
            {
              id: 'git',
              name: 'git',
              title: 'Git 仓库',
              description: 'git',
              transport: 'stdio',
              command: 'uvx',
              args: ['mcp-server-git', '--repository', '/path/to/repo']
            },
            {
              id: 'fetch',
              name: 'fetch',
              title: '网页抓取 Fetch',
              description: 'fetch',
              transport: 'stdio',
              command: 'uvx',
              args: ['mcp-server-fetch']
            },
            {
              id: 'remote-http',
              name: 'remote-http',
              title: '远程 Streamable HTTP 服务',
              description: 'http',
              transport: 'http',
              url: 'https://example.com/mcp'
            }
          ]
        }),
        'POST /api/system/pick-path': () => ({
          cancelled: false,
          path: '/tmp/mcp-work',
          isDirectory: true
        }),
        'POST /api/connections/mcps': (call) => {
          mcpBodies.push(call.body);
          return {
            server: {
              name: 'filesystem',
              transport: 'stdio',
              command: 'npx',
              args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp/mcp-work'],
              description: 'files'
            }
          };
        },
        'GET /api/connections/memories': () => ({ memories }),
        'POST /api/connections/memories': (call) => {
          memoryBodies.push(call.body);
          return {
            memory: {
              id: 'mem-new',
              ...(call.body as Record<string, unknown>),
              createdAt: NOW,
              updatedAt: NOW
            }
          };
        },
        'PUT /api/connections/memories/mem-existing': (call) => {
          memoryBodies.push(call.body);
          return {
            memory: {
              ...memories[0],
              ...(call.body as Record<string, unknown>),
              updatedAt: NOW
            }
          };
        },
        'DELETE /api/connections/memories/mem-new': (call) => {
          deleteCalls.push(call.path);
          return { removed: true, id: 'mem-new' };
        }
      })
    );
    render(<WorkbenchShell />);
    const nav = await screen.findByRole('navigation', { name: '主导航' });
    fireEvent.click(within(nav).getByRole('button', { name: '连接' }));
    expect(await screen.findByRole('heading', { name: '连接与凭据' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '新增 MCP' }));
    expect(await screen.findByTestId('mcp-templates-bar')).toBeTruthy();
    expect(screen.getByRole('button', { name: /远程 Streamable HTTP 服务/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /本地文件系统/ }));
    expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('filesystem');
    expect((screen.getByLabelText('可执行命令 command') as HTMLInputElement).value).toBe('npx');
    const argsInput = screen.getByLabelText('参数 args（每行一个）') as HTMLTextAreaElement;
    expect(argsInput.value).toContain('/path/to/workspace');
    fireEvent.click(screen.getByRole('button', { name: '从访达选择' }));
    await waitFor(() =>
      expect(
        (screen.getByLabelText('参数 args（每行一个）') as HTMLTextAreaElement).value
      ).toContain('/tmp/mcp-work')
    );
    expect((screen.getByLabelText('工作目录 / 路径 cwd') as HTMLInputElement).value).toBe(
      '/tmp/mcp-work'
    );
    fireEvent.click(screen.getByRole('checkbox', { name: /全栈开发（coder）/ }));
    fireEvent.click(screen.getByRole('button', { name: '保存 MCP' }));
    await waitFor(() => expect(mcpBodies).toHaveLength(1));
    expect(mcpBodies[0]).toMatchObject({
      name: 'filesystem',
      transport: 'stdio',
      command: 'npx',
      assignToProfileIds: ['coder']
    });
    expect((mcpBodies[0] as { args: string[] }).args).toContain('/tmp/mcp-work');

    fireEvent.click(screen.getByRole('tab', { name: '受管记忆' }));
    expect(await screen.findByRole('heading', { name: '受管记忆库' })).toBeTruthy();
    expect(await screen.findByText('发布红线')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('搜索受管记忆'), {
      target: { value: '发布' }
    });
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.path === '/api/connections/memories' && call.query.get('q') === '发布'
        )
      ).toBe(true)
    );
    fireEvent.change(screen.getByLabelText('搜索受管记忆'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: '新建记忆' }));
    fireEvent.change(screen.getByLabelText(/记忆标题/), {
      target: { value: '测试规范' }
    });
    fireEvent.change(screen.getByLabelText(/记忆正文/), {
      target: { value: '所有测试使用临时目录' }
    });
    fireEvent.change(screen.getByLabelText('标签（逗号分隔）'), {
      target: { value: 'qa, safety' }
    });
    fireEvent.click(screen.getByRole('button', { name: '保存记忆' }));
    await waitFor(() => expect(memoryBodies).toHaveLength(1));
    expect(memoryBodies[0]).toMatchObject({
      title: '测试规范',
      content: '所有测试使用临时目录',
      scope: 'global',
      tags: ['qa', 'safety']
    });
    expect(await screen.findByText('测试规范')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /发布红线/ }));
    fireEvent.change(screen.getByLabelText(/记忆标题/), {
      target: { value: '发布红线（更新）' }
    });
    fireEvent.click(screen.getByRole('button', { name: '保存记忆' }));
    await waitFor(() => expect(memoryBodies).toHaveLength(2));
    expect(memoryBodies[1]).toMatchObject({ title: '发布红线（更新）' });

    fireEvent.click(screen.getByRole('button', { name: /测试规范/ }));
    fireEvent.click(screen.getByRole('button', { name: '删除记忆' }));
    const confirmDialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '删除记忆' }));
    await waitFor(() =>
      expect(deleteCalls).toContain('/api/connections/memories/mem-new')
    );
  });

  it('hands off start-chat-with-role to a prefilled draft and clears pending profile storage', async () => {
    const rolesWithPrefs = [
      { ...ROLES[0] },
      {
        ...ROLES[1],
        preferredRuntimeId: 'codex',
        preferredModel: 'gpt-5'
      },
      { ...ROLES[2] }
    ];
    installFetch(
      baseRoutes({
        'GET /api/roles': () => ({ roles: rolesWithPrefs, avatars: [] }),
        'GET /api/chats': () => ({ chats: [] })
      })
    );
    render(<WorkbenchShell />);
    const nav = await screen.findByRole('navigation', { name: '主导航' });
    fireEvent.click(within(nav).getByRole('button', { name: '智能体' }));
    expect(await screen.findByRole('heading', { name: '智能体角色' })).toBeTruthy();
    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: /全栈开发/ }).length).toBeGreaterThan(0)
    );
    const coderRoleButton = screen
      .getAllByRole('button', { name: /全栈开发/ })
      .find((button) => button.className.includes('shelf-item'))!;
    fireEvent.click(coderRoleButton);
    const startChatButton = await screen.findByRole('button', { name: '发起对话' });
    fireEvent.click(startChatButton);
    expect(await screen.findByTestId('chat-draft-hero')).toBeTruthy();
    await waitFor(() =>
      expect(window.localStorage.getItem('sidera.pendingChatProfileId')).toBeNull()
    );
    await waitFor(() =>
      expect(
        screen.getByRole('combobox', { name: '草稿智能体' }).textContent
      ).toContain('全栈开发')
    );
    await waitFor(() =>
      expect(
        screen.getByRole('combobox', { name: '草稿运行时' }).textContent
      ).toContain('Codex')
    );
    expect((screen.getByLabelText('草稿模型') as HTMLInputElement).value).toBe('gpt-5');
  });

  it('selects and clears sidera.pendingChatId after the target chat is consumed', async () => {
    const pendingChat = {
      id: 'chat-pending-1',
      sessionId: 'chat-pending-1',
      title: '待消费会话',
      pinned: false,
      archived: false,
      createdAt: NOW,
      updatedAt: NOW,
      runtimeId: 'claude',
      cwd: '/tmp/project',
      profileId: 'assistant',
      model: null,
      effort: null,
      turnCount: 0,
      running: false,
      status: 'idle' as const,
      unbound: false
    };
    const detail = {
      chat: pendingChat,
      state: {
        sessionId: 'chat-pending-1',
        runtimeId: 'claude',
        cwd: '/tmp/project',
        profileId: 'assistant',
        model: null,
        effort: null,
        turnCount: 0,
        nativeCursors: {},
        queuedInputs: [],
        createdAt: NOW,
        updatedAt: NOW
      },
      running: false,
      ledger: [],
      latestEventSeq: 0,
      pendingAskUser: null,
      queuedInputs: []
    };
    window.localStorage.setItem('sidera.pendingChatId', 'chat-pending-1');
    const { calls } = installFetch(
      baseRoutes({
        'GET /api/chats': () => ({ chats: [pendingChat] }),
        'GET /api/chats/chat-pending-1': () => detail
      })
    );
    render(<WorkbenchShell />);
    expect(await screen.findByRole('navigation', { name: '主导航' })).toBeTruthy();
    await waitFor(() =>
      expect(window.localStorage.getItem('sidera.pendingChatId')).toBeNull()
    );
    await waitFor(() =>
      expect(calls.some((call) => call.path === '/api/chats/chat-pending-1')).toBe(true)
    );
  });
});
