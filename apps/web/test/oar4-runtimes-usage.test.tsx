// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  RoleSummary,
  RuntimeAnalyticsSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeStatus
} from '../src/features/chat/types.js';
import {
  RUNTIME_KINDS,
  brandIconDataUri,
  describeRuntimeImageCapability,
  supportsWorkbenchCredentialMode
} from '../src/features/runtimes/runtimeCatalog.js';
import { resetRuntimeHubStoreForTests } from '../src/features/runtimes/runtimeHubStore.js';

const api = vi.hoisted(() => ({
  getRuntimeAnalytics: vi.fn(),
  nativeStatus: vi.fn(),
  openRuntimeLogin: vi.fn(),
  registerRuntime: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      getRuntimeAnalytics: api.getRuntimeAnalytics,
      nativeStatus: api.nativeStatus,
      openRuntimeLogin: api.openRuntimeLogin,
      registerRuntime: api.registerRuntime
    }
  };
});

const { RuntimesPage } = await import('../src/features/runtimes/RuntimesPage.js');

const SAFE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>';
const UNSAFE_SVG = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';

const opencodeA: RuntimeInstallation = {
  runtimeId: '11111111-1111-4111-8111-111111111111',
  kind: 'opencode',
  executablePath: '/opt/homebrew/bin/opencode',
  version: 'v1.20.0',
  brand: { name: 'OpenCode', icon: SAFE_SVG, icons: { light: SAFE_SVG, dark: SAFE_SVG } },
  suggestedMinVersion: '1.18.30',
  capabilities: {
    execution: { status: 'supported', reasonCode: 'oar-execution', constraints: { images: true, steer: true } },
    move: { status: 'unsupported', reasonCode: 'oar_resume_cwd_unsupported', constraints: {} },
    resources: { status: 'supported', reasonCode: 'oar_mcp_transports', constraints: { mcpTransports: ['stdio', 'http'] } },
    approvals: { status: 'unsupported', reasonCode: 'oar_noninteractive_permissions', constraints: {} }
  },
  registeredAt: '2026-12-01T00:00:00.000Z'
};

const opencodeB: RuntimeInstallation = {
  runtimeId: '22222222-2222-4222-8222-222222222222',
  kind: 'opencode',
  executablePath: '/usr/local/custom/opencode',
  version: 'v1.21.0',
  brand: { name: 'OpenCode', icon: SAFE_SVG },
  capabilities: opencodeA.capabilities,
  registeredAt: '2026-12-02T00:00:00.000Z'
};

const dshRuntime: RuntimeInstallation = {
  runtimeId: '33333333-3333-4333-8333-333333333333',
  kind: 'dsh',
  executablePath: '/Users/dev/.local/bin/dsh',
  version: 'v0.2.1',
  brand: { name: 'DeepSeek CLI (dsh)', icon: UNSAFE_SVG },
  capabilities: {
    execution: { status: 'supported', reasonCode: 'oar-execution', constraints: { images: false } }
  },
  registeredAt: '2026-12-02T00:00:00.000Z'
};

function makeUsage(kind: string, days: 7 | 30 | 90): RuntimeAnalyticsSummary {
  const requests = days === 7 ? 5 : days === 90 ? 40 : 12;
  const totalTokens = days * 1400;
  const costUsd = days === 7 ? 0.14 : days === 90 ? 1.8 : 0.6;
  return {
    kind,
    days,
    scope: 'all',
    providerFilter: null,
    windowStart: '2026-11-01',
    windowEnd: '2026-12-01',
    computedAt: '2026-12-01T00:00:00.000Z',
    stale: false,
    refreshing: false,
    availableProviders: [{ providerId: 'openai', requests, totalTokens, costUsd }],
    scopeTotals: {
      all: { sessions: 3, requests, totalTokens, costUsd },
      sidera: { sessions: 3, requests, totalTokens, costUsd },
      local: { sessions: 0, requests: 0, totalTokens: 0, costUsd: 0 }
    },
    totals: {
      sessions: 3,
      requests,
      succeeded: days === 7 ? 4 : days === 90 ? 38 : 11,
      failed: 1,
      running: 1,
      inputTokens: days * 1000,
      uncachedInputTokens: days === 7 ? days * 1000 : days * 750,
      cacheReadTokens: days === 7 ? 0 : days * 250,
      cacheWriteTokens: 0,
      outputTokens: days * 400,
      reasoningTokens: 0,
      totalTokens,
      cacheHitRate: days === 7 ? null : 0.2,
      costUsd,
      baseCostUsd: costUsd,
      cacheSavingsUsd: 0,
      pricedRequests: requests,
      unpricedRequests: 0
    },
    series: [
      {
        date: '2026-11-28',
        sessions: 1,
        requests: 4,
        inputTokens: 12000,
        cacheReadTokens: 3000,
        cacheWriteTokens: 0,
        outputTokens: 4800,
        totalTokens: 16800,
        costUsd: 0.24,
        byModel: [
          {
            modelKey: 'openai/gpt-5.4',
            providerId: 'openai',
            modelId: 'gpt-5.4',
            requests: 4,
            totalTokens: 16800,
            costUsd: 0.24
          }
        ]
      },
      {
        date: '2026-11-29',
        sessions: 2,
        requests: 8,
        inputTokens: 18000,
        cacheReadTokens: 4500,
        cacheWriteTokens: 0,
        outputTokens: 7200,
        totalTokens: 25200,
        costUsd: 0.36,
        byModel: [
          {
            modelKey: 'openai/gpt-5.4',
            providerId: 'openai',
            modelId: 'gpt-5.4',
            requests: 8,
            totalTokens: 25200,
            costUsd: 0.36
          }
        ]
      }
    ],
    byModel: [
      {
        modelKey: 'openai/gpt-5.4',
        providerId: 'openai',
        modelId: 'gpt-5.4',
        runtimeKinds: [kind === 'all' ? 'opencode' : kind],
        sessions: 3,
        requests,
        inputTokens: days * 1000,
        cacheReadTokens: days === 7 ? 0 : days * 250,
        cacheWriteTokens: 0,
        outputTokens: days * 400,
        totalTokens,
        costUsd,
        baseCostUsd: costUsd,
        cacheSavingsUsd: 0,
        priced: true
      }
    ],
    byProvider: [
      {
        providerId: 'openai',
        sessions: 3,
        requests,
        inputTokens: days * 1000,
        cacheReadTokens: days === 7 ? 0 : days * 250,
        cacheWriteTokens: 0,
        outputTokens: days * 400,
        totalTokens,
        costUsd
      }
    ],
    byRuntimeKind: [
      { kind: kind === 'all' ? 'opencode' : kind, sessions: 3, requests, totalTokens, costUsd }
    ],
    byRole: [
      {
        roleId: 'role-reviewer',
        name: '代码审查员',
        boundToRuntime: true,
        authSource: 'native_current',
        model: { providerId: 'openai', modelId: 'gpt-5.4' },
        sessions: 3,
        requests,
        activeExecutions: 1,
        totalTokens,
        costUsd,
        tokenShare: 1
      }
    ]
  };
}

const boundOpencodeAConfig: RuntimeConfigSummary = {
  runtimeConfigId: 'cfg-opencode-a',
  name: 'Homebrew OpenCode Config',
  description: '',
  runtimeId: opencodeA.runtimeId,
  revision: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  archived: false,
  authSource: 'native_current',
  credentialIds: [],
  missing: [],
  runnable: true
};

const boundOpencodeARole: RoleSummary = {
  roleId: 'role-opencode-a',
  name: 'OpenCode 旧版助手',
  description: '',
  instructions: '',
  revision: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  archived: false,
  runtimeConfigId: boundOpencodeAConfig.runtimeConfigId,
  resources: [],
  missing: [],
  runnable: true
};

beforeEach(() => {
  resetRuntimeHubStoreForTests();
  api.getRuntimeAnalytics.mockImplementation(
    async (params: { readonly kind?: string; readonly days?: 7 | 30 | 90 }) =>
      makeUsage(params.kind ?? 'all', params.days ?? 30)
  );
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  resetRuntimeHubStoreForTests();
});

describe('OAR-4 + RUX-2 14-CLI runtimes catalog, safe brand SVG, brand grouping & usage dashboard', () => {
  it('covers all 14 OAR CLI kinds and encodes safe SVGs without dangerouslySetInnerHTML while rejecting script SVGs', () => {
    expect(RUNTIME_KINDS).toHaveLength(14);
    expect(RUNTIME_KINDS.map((entry) => entry.kind)).toEqual(
      expect.arrayContaining([
        'opencode',
        'codex',
        'claude',
        'pi',
        'antigravity',
        'kimi',
        'grok',
        'qwen',
        'dsh',
        'factory',
        'qoder',
        'codebuddy',
        'devin',
        'bottega'
      ])
    );
    expect(brandIconDataUri({ name: 'OpenCode', icon: SAFE_SVG })).toMatch(
      /^data:image\/svg\+xml;utf8,/
    );
    expect(
      brandIconDataUri({
        name: 'Codex',
        icon: `data:image/svg+xml,${encodeURIComponent(SAFE_SVG)}`
      })
    ).toMatch(/^data:image\/svg\+xml;utf8,/);
    expect(
      brandIconDataUri({
        name: 'Pi',
        icon: `data:image/svg+xml,${encodeURIComponent(`<?xml version="1.0" encoding="UTF-8"?>${SAFE_SVG}`)}`
      })
    ).toMatch(/^data:image\/svg\+xml;utf8,/);
    expect(brandIconDataUri({ name: 'Bad', icon: UNSAFE_SVG })).toBeNull();
    expect(
      brandIconDataUri({
        name: 'BadEncoded',
        icon: `data:image/svg+xml,${encodeURIComponent(UNSAFE_SVG)}`
      })
    ).toBeNull();
  });

  it('groups same-brand versions into one rail row, renders safe img data URIs, switches versions & 7/30/90d usage, and navigates linkedRoles', async () => {
    const user = userEvent.setup();
    const onOpenRole = vi.fn();

    render(
      <RuntimesPage
        runtimes={[opencodeA, opencodeB, dshRuntime]}
        configs={[boundOpencodeAConfig]}
        roles={[boundOpencodeARole]}
        credentials={[]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onOpenRuntime={() => undefined}
        onOpenRole={onOpenRole}
        onChanged={() => undefined}
      />
    );

    // Passive initial load: never calls nativeStatus or registerRuntime
    expect(api.nativeStatus).not.toHaveBeenCalled();
    expect(api.registerRuntime).not.toHaveBeenCalled();

    // Two OpenCode installations collapse into 1 brand row in the left rail with a "2 个版本" badge
    const railList = screen.getByRole('list', { name: '已安装运行时品牌' });
    expect(within(railList).getAllByText('OpenCode')).toHaveLength(1);
    expect(within(railList).getByText('2 个版本')).toBeVisible();
    expect(within(railList).getByText('DeepSeek CLI (dsh)')).toBeVisible();

    // Open OpenCode brand workspace
    await user.click(within(railList).getByRole('button', { name: /OpenCode/ }));

    // Safe <img src="data:image/svg+xml;utf8,..."> is rendered for OpenCode, while unsafe SVG on dsh falls back to monogram "DS"
    const brandImgs = document.querySelectorAll('img.runtime-brand-icon__img');
    expect(brandImgs.length).toBeGreaterThanOrEqual(2);
    for (const img of brandImgs) {
      expect(img.getAttribute('src')).toMatch(/^data:image\/svg\+xml;utf8,/);
    }
    expect(within(railList).getByText('DS')).toBeVisible();

    // Default collapsed view shows zero raw file paths
    expect(screen.queryByText('/opt/homebrew/bin/opencode')).not.toBeInTheDocument();
    expect(screen.queryByText('/usr/local/custom/opencode')).not.toBeInTheDocument();

    // Preferred higher SemVer v1.21.0 is active by default; version switcher switches to v1.20.0 (Homebrew)
    expect(screen.getByRole('heading', { name: 'OpenCode · v1.21.0' })).toBeVisible();
    const switcher = screen.getByRole('group', { name: '同品牌已安装版本切换' });
    await user.click(within(switcher).getByRole('button', { name: /v1\.20\.0 · Homebrew/ }));
    expect(screen.getByRole('heading', { name: 'OpenCode · v1.20.0' })).toBeVisible();

    // Brand-level usage dashboard loads 30d by default, shows Magpie CostSplit USD, switches to 7d (null cacheHitRate -> — / 未报告), weekly & model breakdown
    await waitFor(() => expect(screen.getByText('20.0%')).toBeVisible());
    expect(within(screen.getByLabelText('关键用量指标')).getByText('$0.60')).toBeVisible();

    await user.click(screen.getByRole('button', { name: '7天' }));
    await waitFor(() =>
      expect(api.getRuntimeAnalytics).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'opencode', days: 7 }),
        expect.any(AbortSignal)
      )
    );
    await waitFor(() => expect(screen.getByText('— / 未报告')).toBeVisible());

    await user.click(screen.getByRole('button', { name: '按周' }));
    expect(screen.getByText(/周 11-23/)).toBeVisible();

    await user.click(screen.getByRole('button', { name: '按模型' }));
    expect(screen.getByText('openai / gpt-5.4')).toBeVisible();

    // Linked role click jumps straight to /roles/:roleId
    const linkedButtons = screen.getAllByRole('button', { name: '代码审查员' });
    await user.click(linkedButtons[0]!);
    expect(onOpenRole).toHaveBeenCalledWith('role-reviewer');
  });

  it('only probes auth-status & accountUsage on explicit click and explains external credentials for dsh', async () => {
    const user = userEvent.setup();
    const statusWithQuota: RuntimeNativeStatus = {
      runtimeId: opencodeA.runtimeId,
      executablePath: opencodeA.executablePath,
      executableVersion: opencodeA.version,
      checkedAt: '2026-12-03T12:00:00.000Z',
      models: [],
      auth: { providerId: 'openai', status: 'present' },
      accountUsage: {
        status: 'available',
        plan: 'Pro',
        windows: [
          {
            id: '5h',
            label: '5 小时窗口',
            usedRatio: 0.42,
            usedPercent: 42,
            resetsAt: '2026-12-03T17:00:00.000Z'
          }
        ]
      },
      loginAction: { available: true, label: '打开官方登录' }
    };
    const dshStatus: RuntimeNativeStatus = {
      runtimeId: dshRuntime.runtimeId,
      executablePath: dshRuntime.executablePath,
      executableVersion: dshRuntime.version,
      checkedAt: '2026-12-03T12:00:00.000Z',
      models: [],
      auth: { providerId: 'deepseek', status: 'absent', requiredEnvKey: 'DEEPSEEK_API_KEY' },
      accountUsage: { status: 'unsupported', windows: [] }
    };
    api.nativeStatus.mockImplementation(async (id: string) =>
      id === dshRuntime.runtimeId ? dshStatus : statusWithQuota
    );

    render(
      <RuntimesPage
        runtimes={[opencodeA, dshRuntime]}
        configs={[]}
        credentials={[]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onOpenRuntime={() => undefined}
        onChanged={() => undefined}
      />
    );

    expect(api.nativeStatus).not.toHaveBeenCalled();
    const rail = screen.getByRole('list', { name: '已安装运行时品牌' });
    await user.click(within(rail).getByRole('button', { name: /OpenCode/ }));
    await user.click(screen.getByRole('button', { name: '检查账号与配额' }));
    await waitFor(() => expect(screen.getByText('5 小时窗口')).toBeVisible());
    expect(screen.getByText('已用 42%')).toBeVisible();
    await user.click(screen.getByRole('tab', { name: /账号与模型/ }));
    expect(screen.getByRole('button', { name: '打开官方登录' })).toBeVisible();

    // Switch to dsh and explicitly check auth -> external credential explanation
    await user.click(screen.getByRole('button', { name: /DeepSeek CLI \(dsh\)/ }));
    await user.click(screen.getByRole('button', { name: '检查账号与配额' }));
    await user.click(screen.getByRole('tab', { name: /账号与模型/ }));
    await waitFor(() =>
      expect(screen.getByText(/通过外部环境变量提供凭据（需要环境变量 DEEPSEEK_API_KEY）/)).toBeVisible()
    );
  });

  it('discards late login receipts when switching installations and omits ModelInspectionCard', async () => {
    const user = userEvent.setup();
    let resolveLoginB!: (value: { status: 'unavailable'; runtimeId: string; display: string }) => void;
    api.nativeStatus.mockResolvedValueOnce({
      runtimeId: opencodeB.runtimeId,
      executablePath: opencodeB.executablePath,
      executableVersion: opencodeB.version,
      checkedAt: '2026-12-04T00:00:00.000Z',
      models: [],
      auth: { providerId: 'openai', status: 'absent' },
      loginAction: { available: true, label: '打开官方登录' }
    });
    api.openRuntimeLogin.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLoginB = resolve;
        })
    );

    render(
      <RuntimesPage
        runtimes={[opencodeA, opencodeB]}
        configs={[boundOpencodeAConfig]}
        roles={[boundOpencodeARole]}
        credentials={[]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onOpenRuntime={() => undefined}
        onChanged={() => undefined}
      />
    );

    const rail = screen.getByRole('list', { name: '已安装运行时品牌' });
    await user.click(within(rail).getByRole('button', { name: /OpenCode/ }));

    // Expand diagnostics on preferred installation B -> reveals path, NO ModelInspectionCard
    await user.click(screen.getByRole('tab', { name: /诊断与能力/ }));
    expect(screen.getByText('/usr/local/custom/opencode')).toBeVisible();
    expect(screen.queryByPlaceholderText('/absolute/project/path')).not.toBeInTheDocument();

    // Start native login on installation B (stays pending)
    await user.click(screen.getByRole('button', { name: '检查账号与配额' }));
    await user.click(screen.getByRole('tab', { name: /账号与模型/ }));
    await user.click(await screen.findByRole('button', { name: '打开官方登录' }));

    // Immediately switch to installation A before B's login resolves
    const switcher = screen.getByRole('group', { name: '同品牌已安装版本切换' });
    await user.click(within(switcher).getByRole('button', { name: /v1\.20\.0/ }));
    await user.click(screen.getByRole('tab', { name: /诊断与能力/ }));
    expect(screen.getByText('/opt/homebrew/bin/opencode')).toBeVisible();

    // Resolve B's delayed login receipt -> A must NOT display B's notice or manual command
    resolveLoginB({
      status: 'unavailable',
      runtimeId: opencodeB.runtimeId,
      display: "'/usr/local/custom/opencode' auth login"
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await user.click(screen.getByRole('tab', { name: /账号与模型/ }));
    expect(screen.queryByText(/\/usr\/local\/custom\/opencode' auth login/)).not.toBeInTheDocument();
  });

  it('shows loading state while switching usage window or brand and discards stale out-of-order responses', async () => {
    const user = userEvent.setup();
    let resolve90d!: (value: RuntimeAnalyticsSummary) => void;
    let resolveDsh!: (value: RuntimeAnalyticsSummary) => void;

    api.getRuntimeAnalytics.mockImplementation(
      (params: { readonly kind?: string; readonly days?: 7 | 30 | 90 }) => {
        const kind = params.kind ?? 'all';
        const days = params.days ?? 30;
        if ((kind === 'all' || kind === 'opencode') && days === 30) {
          return Promise.resolve(makeUsage(kind, 30));
        }
        if (kind === 'opencode' && days === 90) {
          return new Promise<RuntimeAnalyticsSummary>((resolve) => {
            resolve90d = resolve;
          });
        }
        return new Promise<RuntimeAnalyticsSummary>((resolve) => {
          resolveDsh = resolve;
        });
      }
    );

    render(
      <RuntimesPage
        runtimes={[opencodeA, dshRuntime]}
        configs={[]}
        credentials={[]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onOpenRuntime={() => undefined}
        onChanged={() => undefined}
      />
    );

    const rail = screen.getByRole('list', { name: '已安装运行时品牌' });
    await user.click(within(rail).getByRole('button', { name: /OpenCode/ }));

    // 30d loaded -> displays 42.0K total tokens (30 * 1400)
    await waitFor(() =>
      expect(within(screen.getByLabelText('关键用量指标')).getByText('42.0K')).toBeVisible()
    );

    // Switch to 90d while pending -> must show loading state, NOT stale 30d KPI 42.0K
    await user.click(screen.getByRole('button', { name: '90天' }));
    expect(screen.getByText('正在读取近 90 天真实运行记录…')).toBeVisible();
    expect(screen.queryByText('42.0K')).not.toBeInTheDocument();

    // Switch to dsh brand while 90d for opencode is still in flight
    await user.click(within(rail).getByRole('button', { name: /DeepSeek CLI \(dsh\)/ }));
    expect(screen.getByText('正在读取近 30 天真实运行记录…')).toBeVisible();

    // Resolving opencode's delayed 90d response must be discarded by dsh
    resolve90d(makeUsage('opencode', 90));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByText('正在读取近 30 天真实运行记录…')).toBeVisible();

    // Resolving dsh's 30d response renders cleanly
    resolveDsh(makeUsage('dsh', 30));
    await waitFor(() =>
      expect(within(screen.getByLabelText('关键用量指标')).getByText('42.0K')).toBeVisible()
    );
  });

  it('scales bar height strictly by totalTokens without double-counting cacheReadTokens (OAR4-R1-05)', async () => {
    api.getRuntimeAnalytics.mockResolvedValue({
      ...makeUsage('all', 30),
      totals: {
        sessions: 2,
        requests: 2,
        succeeded: 2,
        failed: 0,
        running: 0,
        inputTokens: 2500,
        uncachedInputTokens: 1700,
        cacheReadTokens: 800,
        cacheWriteTokens: 0,
        outputTokens: 500,
        reasoningTokens: 0,
        totalTokens: 3000,
        cacheHitRate: 0.32,
        costUsd: 0.05,
        baseCostUsd: 0.08,
        cacheSavingsUsd: 0.03,
        pricedRequests: 2,
        unpricedRequests: 0
      },
      series: [
        {
          date: '2026-12-01',
          sessions: 1,
          requests: 1,
          inputTokens: 1000,
          cacheReadTokens: 800,
          cacheWriteTokens: 0,
          outputTokens: 500,
          totalTokens: 1500,
          costUsd: 0.02,
          byModel: [
            {
              modelKey: 'openai/gpt-5.4',
              providerId: 'openai',
              modelId: 'gpt-5.4',
              requests: 1,
              totalTokens: 1000,
              costUsd: 0.015
            },
            {
              modelKey: 'deepseek/deepseek-chat',
              providerId: 'deepseek',
              modelId: 'deepseek-chat',
              requests: 1,
              totalTokens: 500,
              costUsd: 0.005
            }
          ]
        },
        {
          date: '2026-12-02',
          sessions: 1,
          requests: 1,
          inputTokens: 1500,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          totalTokens: 1500,
          costUsd: 0.03,
          byModel: [
            {
              modelKey: 'openai/gpt-5.4',
              providerId: 'openai',
              modelId: 'gpt-5.4',
              requests: 1,
              totalTokens: 1500,
              costUsd: 0.03
            }
          ]
        }
      ],
      byModel: [
        {
          modelKey: 'openai/gpt-5.4',
          providerId: 'openai',
          modelId: 'gpt-5.4',
          runtimeKinds: ['opencode'],
          sessions: 2,
          requests: 2,
          inputTokens: 2000,
          cacheReadTokens: 800,
          cacheWriteTokens: 0,
          outputTokens: 500,
          totalTokens: 2500,
          costUsd: 0.045,
          baseCostUsd: 0.075,
          cacheSavingsUsd: 0.03,
          priced: true
        },
        {
          modelKey: 'deepseek/deepseek-chat',
          providerId: 'deepseek',
          modelId: 'deepseek-chat',
          runtimeKinds: ['opencode'],
          sessions: 1,
          requests: 1,
          inputTokens: 500,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          totalTokens: 500,
          costUsd: 0.005,
          baseCostUsd: 0.005,
          cacheSavingsUsd: 0,
          priced: true
        }
      ]
    });

    render(
      <RuntimesPage
        runtimes={[opencodeA]}
        configs={[]}
        credentials={[]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onOpenRuntime={() => undefined}
        onChanged={() => undefined}
      />
    );

    await waitFor(() =>
      expect(document.querySelector('[data-bucket-date="2026-12-01"]')).not.toBeNull()
    );
    const bar1 = document.querySelector('[data-bucket-date="2026-12-01"]') as HTMLElement;
    const bar2 = document.querySelector('[data-bucket-date="2026-12-02"]') as HTMLElement;
    expect(bar1.getAttribute('data-height-pct')).toBe('100');
    expect(bar2.getAttribute('data-height-pct')).toBe('100');

    // Day 1 inner model-stacked segments sum to 100%: gpt-5.4 1000/1500, deepseek-chat 500/1500
    const segGpt = bar1.querySelector('[data-model-key="openai/gpt-5.4"]') as HTMLElement;
    const segDs = bar1.querySelector('[data-model-key="deepseek/deepseek-chat"]') as HTMLElement;
    const sum = parseFloat(segGpt.style.height) + parseFloat(segDs.style.height);
    expect(sum).toBeCloseTo(100, 3);
    expect(parseFloat(segGpt.style.height)).toBeCloseTo((1000 / 1500) * 100, 2);
    expect(parseFloat(segDs.style.height)).toBeCloseTo((500 / 1500) * 100, 2);
  });

  it('matches OAR workbench credential providers per (kind, providerId) with exact case and returns direct image capability text (OAR4-R1-03 + ablation)', () => {
    expect(supportsWorkbenchCredentialMode('codex', 'openai')).toBe(true);
    expect(supportsWorkbenchCredentialMode('codex', 'OpenAI')).toBe(false);
    expect(supportsWorkbenchCredentialMode('codex', 'wbfixture')).toBe(false);
    expect(supportsWorkbenchCredentialMode('claude', 'anthropic')).toBe(true);
    expect(supportsWorkbenchCredentialMode('claude', 'amazon-bedrock')).toBe(true);
    expect(supportsWorkbenchCredentialMode('pi', 'openai')).toBe(true);
    expect(supportsWorkbenchCredentialMode('pi', 'OPENAI')).toBe(false);
    expect(supportsWorkbenchCredentialMode('pi', 'openrouter')).toBe(true);
    expect(supportsWorkbenchCredentialMode('pi', 'workbench-probe')).toBe(false);
    expect(supportsWorkbenchCredentialMode('dsh', 'deepseek')).toBe(true);
    expect(supportsWorkbenchCredentialMode('antigravity', 'gemini')).toBe(true);
    expect(supportsWorkbenchCredentialMode('grok', 'xai')).toBe(true);
    expect(supportsWorkbenchCredentialMode('kimi', 'kimi')).toBe(true);
    expect(typeof describeRuntimeImageCapability(opencodeA)).toBe('string');
    expect(describeRuntimeImageCapability(dshRuntime)).toContain('不支持图片输入');
  });

  it('does not strand loginBusy when clicking copy command while openRuntimeLogin is pending (OAR4-R2-02)', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    });

    api.nativeStatus.mockResolvedValue({
      runtimeId: opencodeA.runtimeId,
      executablePath: opencodeA.executablePath,
      executableVersion: opencodeA.version,
      checkedAt: '2026-12-04T00:00:00.000Z',
      models: [],
      auth: { providerId: 'openai', status: 'absent' },
      login: {
        executablePath: opencodeA.executablePath,
        argv: ['auth', 'login'],
        display: "'/opt/homebrew/bin/opencode' auth login"
      },
      loginAction: { available: true, label: '打开官方登录' }
    });

    let resolveLogin!: (value: { status: 'opened'; runtimeId: string; display: string }) => void;
    let rejectLogin!: (error: unknown) => void;
    api.openRuntimeLogin
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveLogin = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectLogin = reject;
          })
      );

    render(
      <RuntimesPage
        runtimes={[opencodeA]}
        configs={[]}
        credentials={[]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onOpenRuntime={() => undefined}
        onChanged={() => undefined}
      />
    );

    const rail = screen.getByRole('list', { name: '已安装运行时品牌' });
    await user.click(within(rail).getByRole('button', { name: /OpenCode/ }));
    await user.click(screen.getByRole('button', { name: '检查账号与配额' }));
    await user.click(screen.getByRole('tab', { name: /账号与模型/ }));
    const loginBtn = await screen.findByRole('button', { name: '打开官方登录' });
    const copyBtn = screen.getByRole('button', { name: '复制命令' });

    await user.click(loginBtn);
    expect(screen.getByRole('button', { name: '正在打开…' })).toBeDisabled();

    await user.click(copyBtn);
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(screen.getByText(/登录命令已复制/)).toBeVisible();
    expect(screen.getByRole('button', { name: '正在打开…' })).toBeDisabled();

    resolveLogin({
      status: 'opened',
      runtimeId: opencodeA.runtimeId,
      display: "'/opt/homebrew/bin/opencode' auth login"
    });
    await waitFor(() => expect(screen.getByRole('button', { name: '打开官方登录' })).toBeEnabled());
    expect(screen.getByText(/已在终端打开官方登录流程/)).toBeVisible();

    await user.click(screen.getByRole('button', { name: '打开官方登录' }));
    expect(screen.getByRole('button', { name: '正在打开…' })).toBeDisabled();

    await user.click(copyBtn);
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));

    rejectLogin(new Error('无法打开前台登录终端'));
    await waitFor(() => expect(screen.getByRole('button', { name: '打开官方登录' })).toBeEnabled());
    expect(screen.getByText('无法打开前台登录终端')).toBeVisible();
  });

  it('draws low-usage bars with exact totalTokens/maxTotalTokens percentages without 4% clamping or rounding (OAR4-R1-05)', async () => {
    api.getRuntimeAnalytics.mockResolvedValue({
      ...makeUsage('all', 30),
      totals: {
        sessions: 3,
        requests: 3,
        succeeded: 3,
        failed: 0,
        running: 0,
        inputTokens: 10400,
        uncachedInputTokens: 10400,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 10400,
        cacheHitRate: 0,
        costUsd: 0.1,
        baseCostUsd: 0.1,
        cacheSavingsUsd: 0,
        pricedRequests: 3,
        unpricedRequests: 0
      },
      series: [
        {
          date: '2026-12-01',
          sessions: 1,
          requests: 1,
          inputTokens: 100,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          totalTokens: 100,
          costUsd: 0.001,
          byModel: [
            {
              modelKey: 'openai/gpt-5.4',
              providerId: 'openai',
              modelId: 'gpt-5.4',
              requests: 1,
              totalTokens: 100,
              costUsd: 0.001
            }
          ]
        },
        {
          date: '2026-12-02',
          sessions: 1,
          requests: 1,
          inputTokens: 300,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          totalTokens: 300,
          costUsd: 0.003,
          byModel: [
            {
              modelKey: 'openai/gpt-5.4',
              providerId: 'openai',
              modelId: 'gpt-5.4',
              requests: 1,
              totalTokens: 300,
              costUsd: 0.003
            }
          ]
        },
        {
          date: '2026-12-03',
          sessions: 1,
          requests: 1,
          inputTokens: 10000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          totalTokens: 10000,
          costUsd: 0.096,
          byModel: [
            {
              modelKey: 'openai/gpt-5.4',
              providerId: 'openai',
              modelId: 'gpt-5.4',
              requests: 1,
              totalTokens: 10000,
              costUsd: 0.096
            }
          ]
        }
      ]
    });

    render(
      <RuntimesPage
        runtimes={[opencodeA]}
        configs={[]}
        credentials={[]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onOpenRuntime={() => undefined}
        onChanged={() => undefined}
      />
    );

    await waitFor(() =>
      expect(document.querySelector('[data-bucket-date="2026-12-01"]')).not.toBeNull()
    );
    const bar100 = document.querySelector('[data-bucket-date="2026-12-01"]') as HTMLElement;
    const bar300 = document.querySelector('[data-bucket-date="2026-12-02"]') as HTMLElement;
    const bar10k = document.querySelector('[data-bucket-date="2026-12-03"]') as HTMLElement;

    expect(bar100.style.height).toBe('1%');
    expect(bar300.style.height).toBe('3%');
    expect(bar10k.style.height).toBe('100%');
    expect(bar100.getAttribute('data-height-pct')).toBe('1');
    expect(bar300.getAttribute('data-height-pct')).toBe('3');
    expect(bar10k.getAttribute('data-height-pct')).toBe('100');
  });
});
