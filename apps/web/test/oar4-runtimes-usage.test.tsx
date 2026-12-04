// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  RuntimeInstallation,
  RuntimeNativeStatus,
  RuntimeUsageSummaryWithRoles
} from '../src/features/chat/types.js';
import {
  RUNTIME_KINDS,
  brandIconDataUri,
  describeRuntimeImageCapability,
  supportsWorkbenchCredentialMode
} from '../src/features/runtimes/runtimeCatalog.js';

const api = vi.hoisted(() => ({
  runtimeUsage: vi.fn(),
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
      runtimeUsage: api.runtimeUsage,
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

function makeUsage(runtimeId: string, days: 7 | 30 | 90): RuntimeUsageSummaryWithRoles {
  return {
    contractVersion: 'workbench.v1',
    runtimeId,
    days,
    windowStart: '2026-11-01T00:00:00.000Z',
    windowEnd: '2026-12-01T00:00:00.000Z',
    activeExecutions: 1,
    totals: {
      executions: days === 7 ? 5 : days === 90 ? 40 : 12,
      succeeded: days === 7 ? 4 : days === 90 ? 38 : 11,
      failed: 1,
      interrupted: 0,
      running: 1,
      successRate: days === 7 ? 0.8 : 0.916,
      inputTokens: days * 1000,
      outputTokens: days * 400,
      reasoningTokens: 0,
      cacheReadTokens: days === 7 ? 0 : days * 250,
      cacheWriteTokens: 0,
      totalTokens: days * 1400,
      cacheHitRate: days === 7 ? null : 0.2
    },
    daily: [
      {
        date: '2026-11-28',
        executions: 4,
        succeeded: 4,
        failed: 0,
        interrupted: 0,
        inputTokens: 12000,
        outputTokens: 4800,
        reasoningTokens: 0,
        cacheReadTokens: 3000,
        cacheWriteTokens: 0,
        totalTokens: 16800
      },
      {
        date: '2026-11-29',
        executions: 8,
        succeeded: 7,
        failed: 1,
        interrupted: 0,
        inputTokens: 18000,
        outputTokens: 7200,
        reasoningTokens: 0,
        cacheReadTokens: 4500,
        cacheWriteTokens: 0,
        totalTokens: 25200
      }
    ],
    byScope: [],
    byModel: [
      {
        providerId: 'openai',
        modelId: 'gpt-5.4',
        executions: 12,
        inputTokens: 30000,
        outputTokens: 12000,
        reasoningTokens: 0,
        cacheReadTokens: 7500,
        cacheWriteTokens: 0,
        totalTokens: 42000
      }
    ],
    linkedRoles: [
      {
        roleId: 'role-reviewer',
        name: '代码审查员',
        boundToRuntime: true,
        authSource: 'native_current',
        model: { providerId: 'openai', modelId: 'gpt-5.4' },
        executions: 12,
        activeExecutions: 1,
        totalTokens: 42000,
        tokenShare: 1
      }
    ]
  };
}

beforeEach(() => {
  api.runtimeUsage.mockImplementation(async (runtimeId: string, days: 7 | 30 | 90) =>
    makeUsage(runtimeId, days)
  );
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('OAR-4 14-CLI runtimes catalog, safe brand SVG, multi-path & usage dashboard', () => {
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

  it('keeps multi-path installations of the same kind separate, renders safe img data URIs, switches 7/30/90d usage, and navigates linkedRoles', async () => {
    const user = userEvent.setup();
    const onOpenRole = vi.fn();

    render(
      <RuntimesPage
        runtimes={[opencodeA, opencodeB, dshRuntime]}
        configs={[]}
        credentials={[]}
        loading={false}
        error={null}
        discovery={{ observedAt: '2026-12-03T00:00:00.000Z', status: 'complete', candidates: [] }}
        discoveryLoading={false}
        discoveryError={null}
        onRetry={() => undefined}
        onRefreshDiscovery={() => undefined}
        onOpenRuntime={() => undefined}
        onOpenRole={onOpenRole}
        onChanged={() => undefined}
      />
    );

    // Passive initial load: never calls nativeStatus or registerRuntime
    expect(api.nativeStatus).not.toHaveBeenCalled();
    expect(api.registerRuntime).not.toHaveBeenCalled();

    // Two distinct OpenCode installations are NOT merged in the left rail
    const railList = screen.getByRole('list', { name: '已登记运行时' });
    expect(within(railList).getAllByText('OpenCode')).toHaveLength(2);
    expect(within(railList).getByText('DeepSeek CLI (dsh)')).toBeVisible();

    // Safe <img src="data:image/svg+xml;utf8,..."> is rendered for OpenCode, while unsafe SVG on dsh falls back to monogram "DS"
    const brandImgs = document.querySelectorAll('img.runtime-brand-icon__img');
    expect(brandImgs.length).toBeGreaterThanOrEqual(2);
    for (const img of brandImgs) {
      expect(img.getAttribute('src')).toMatch(/^data:image\/svg\+xml;utf8,/);
    }
    expect(within(railList).getByText('DS')).toBeVisible();

    // Multi-path switcher lets user switch directly to second OpenCode path
    expect(screen.getByText('/opt/homebrew/bin/opencode')).toBeVisible();
    const switcher = screen.getByRole('group', { name: '同类型多路径安装切换' });
    await user.click(within(switcher).getByRole('button', { name: /v1\.21\.0/ }));
    expect(screen.getByText('/usr/local/custom/opencode')).toBeVisible();

    // Usage dashboard loads 30d by default, switches to 7d (null cacheHitRate -> — / 未报告) and 90d, and never fabricates $ cost
    await waitFor(() => expect(screen.getByText('20.0%')).toBeVisible());
    expect(document.body.textContent).not.toMatch(/\$\d/);

    await user.click(screen.getByRole('button', { name: '7天' }));
    await waitFor(() =>
      expect(api.runtimeUsage).toHaveBeenCalledWith(opencodeB.runtimeId, 7, expect.any(AbortSignal))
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
        discovery={{ observedAt: '2026-12-03T00:00:00.000Z', status: 'complete', candidates: [] }}
        discoveryLoading={false}
        discoveryError={null}
        onRetry={() => undefined}
        onRefreshDiscovery={() => undefined}
        onOpenRuntime={() => undefined}
        onChanged={() => undefined}
      />
    );

    expect(api.nativeStatus).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '检查账号与配额' }));
    await waitFor(() => expect(screen.getByText('5 小时窗口')).toBeVisible());
    expect(screen.getByText('已用 42%')).toBeVisible();
    expect(screen.getByRole('button', { name: '打开官方登录' })).toBeVisible();

    // Switch to dsh and explicitly check auth -> external credential explanation
    await user.click(screen.getByRole('button', { name: /DeepSeek CLI \(dsh\)/ }));
    await user.click(screen.getByRole('button', { name: '检查账号与配额' }));
    await waitFor(() =>
      expect(screen.getByText(/通过外部环境变量提供凭据（需要环境变量 DEEPSEEK_API_KEY）/)).toBeVisible()
    );
  });

  it('isolates model inspection state and discards late login receipts when switching installations (OAR4-R1-02)', async () => {
    const user = userEvent.setup();
    let resolveLoginA!: (value: { status: 'unavailable'; runtimeId: string; display: string }) => void;
    api.nativeStatus.mockResolvedValueOnce({
      runtimeId: opencodeA.runtimeId,
      executablePath: opencodeA.executablePath,
      executableVersion: opencodeA.version,
      checkedAt: '2026-12-04T00:00:00.000Z',
      models: [],
      auth: { providerId: 'openai', status: 'absent' },
      loginAction: { available: true, label: '打开官方登录' }
    });
    api.openRuntimeLogin.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLoginA = resolve;
        })
    );

    render(
      <RuntimesPage
        runtimes={[opencodeA, opencodeB]}
        configs={[]}
        credentials={[]}
        loading={false}
        error={null}
        discovery={{ observedAt: '2026-12-04T00:00:00.000Z', status: 'complete', candidates: [] }}
        discoveryLoading={false}
        discoveryError={null}
        onRetry={() => undefined}
        onRefreshDiscovery={() => undefined}
        onOpenRuntime={() => undefined}
        onChanged={() => undefined}
      />
    );

    // Expand details on installation A and type into ModelInspectionCard workspace directory
    await user.click(screen.getByRole('button', { name: /安装能力、运行配置与显式模型检查/ }));
    const dirInputA = screen.getByPlaceholderText('/absolute/project/path');
    await user.type(dirInputA, '/tmp/only-for-install-a');

    // Start native login on installation A (stays pending)
    await user.click(screen.getByRole('button', { name: '检查账号与配额' }));
    await user.click(await screen.findByRole('button', { name: '打开官方登录' }));

    // Immediately switch to installation B before A's login resolves
    const switcher = screen.getByRole('group', { name: '同类型多路径安装切换' });
    await user.click(within(switcher).getByRole('button', { name: /v1\.21\.0/ }));
    expect(screen.getByText('/usr/local/custom/opencode')).toBeVisible();

    // Expand details on B -> ModelInspectionCard must NOT inherit A's workspace input
    await user.click(screen.getByRole('button', { name: /安装能力、运行配置与显式模型检查/ }));
    expect(screen.getByPlaceholderText('/absolute/project/path')).toHaveValue('');

    // Resolve A's delayed login receipt -> B must NOT display A's notice or manual command
    resolveLoginA({
      status: 'unavailable',
      runtimeId: opencodeA.runtimeId,
      display: "'/opt/homebrew/bin/opencode' auth login"
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText(/\/opt\/homebrew\/bin\/opencode' auth login/)).not.toBeInTheDocument();
  });

  it('shows loading state while switching usage window or runtime and discards stale out-of-order responses (OAR4-R1-04)', async () => {
    const user = userEvent.setup();
    let resolve90d!: (value: RuntimeUsageSummaryWithRoles) => void;
    let resolveInstallB!: (value: RuntimeUsageSummaryWithRoles) => void;

    api.runtimeUsage.mockImplementation((runtimeId: string, days: 7 | 30 | 90) => {
      if (runtimeId === opencodeA.runtimeId && days === 30) {
        return Promise.resolve(makeUsage(opencodeA.runtimeId, 30));
      }
      if (runtimeId === opencodeA.runtimeId && days === 90) {
        return new Promise<RuntimeUsageSummaryWithRoles>((resolve) => {
          resolve90d = resolve;
        });
      }
      return new Promise<RuntimeUsageSummaryWithRoles>((resolve) => {
        resolveInstallB = resolve;
      });
    });

    render(
      <RuntimesPage
        runtimes={[opencodeA, opencodeB]}
        configs={[]}
        credentials={[]}
        loading={false}
        error={null}
        discovery={{ observedAt: '2026-12-04T00:00:00.000Z', status: 'complete', candidates: [] }}
        discoveryLoading={false}
        discoveryError={null}
        onRetry={() => undefined}
        onRefreshDiscovery={() => undefined}
        onOpenRuntime={() => undefined}
        onChanged={() => undefined}
      />
    );

    // 30d loaded -> displays 42.0K total tokens (30 * 1400)
    await waitFor(() =>
      expect(within(screen.getByLabelText('关键用量指标')).getByText('42.0K')).toBeVisible()
    );

    // Switch to 90d while pending -> must show loading state, NOT stale 30d KPI 42.0K
    await user.click(screen.getByRole('button', { name: '90天' }));
    expect(screen.getByText('正在读取近 90 天真实运行记录…')).toBeVisible();
    expect(screen.queryByText('42.0K')).not.toBeInTheDocument();

    // Switch to installation B while 90d for A is still in flight
    const switcher = screen.getByRole('group', { name: '同类型多路径安装切换' });
    await user.click(within(switcher).getByRole('button', { name: /v1\.21\.0/ }));
    expect(screen.getByText('正在读取近 30 天真实运行记录…')).toBeVisible();

    // Resolving A's delayed 90d response must be discarded by B
    resolve90d(makeUsage(opencodeA.runtimeId, 90));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByText('正在读取近 30 天真实运行记录…')).toBeVisible();

    // Resolving B's 30d response renders cleanly
    resolveInstallB(makeUsage(opencodeB.runtimeId, 30));
    await waitFor(() =>
      expect(within(screen.getByLabelText('关键用量指标')).getByText('42.0K')).toBeVisible()
    );
  });

  it('scales bar height strictly by totalTokens without double-counting cacheReadTokens (OAR4-R1-05)', async () => {
    api.runtimeUsage.mockResolvedValue({
      ...makeUsage(opencodeA.runtimeId, 30),
      totals: {
        executions: 2,
        succeeded: 2,
        failed: 0,
        interrupted: 0,
        running: 0,
        successRate: 1,
        inputTokens: 2500,
        outputTokens: 500,
        reasoningTokens: 0,
        cacheReadTokens: 800,
        cacheWriteTokens: 0,
        totalTokens: 3000,
        cacheHitRate: 0.32
      },
      daily: [
        {
          date: '2026-12-01',
          executions: 1,
          succeeded: 1,
          failed: 0,
          interrupted: 0,
          inputTokens: 1000,
          outputTokens: 500,
          reasoningTokens: 0,
          cacheReadTokens: 800,
          cacheWriteTokens: 0,
          totalTokens: 1500
        },
        {
          date: '2026-12-02',
          executions: 1,
          succeeded: 1,
          failed: 0,
          interrupted: 0,
          inputTokens: 1500,
          outputTokens: 0,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 1500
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
        discovery={{ observedAt: '2026-12-04T00:00:00.000Z', status: 'complete', candidates: [] }}
        discoveryLoading={false}
        discoveryError={null}
        onRetry={() => undefined}
        onRefreshDiscovery={() => undefined}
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

    // Day 1 inner segments sum to 100%: uncached 200/1500, cached 800/1500, output 500/1500
    const segUncached = bar1.querySelector('[data-segment="uncached-input"]') as HTMLElement;
    const segCached = bar1.querySelector('[data-segment="cached-input"]') as HTMLElement;
    const segOutput = bar1.querySelector('[data-segment="output"]') as HTMLElement;
    const sum =
      parseFloat(segUncached.style.height) +
      parseFloat(segCached.style.height) +
      parseFloat(segOutput.style.height);
    expect(sum).toBeCloseTo(100, 3);
    expect(parseFloat(segUncached.style.height)).toBeCloseTo((200 / 1500) * 100, 2);
    expect(parseFloat(segCached.style.height)).toBeCloseTo((800 / 1500) * 100, 2);
    expect(parseFloat(segOutput.style.height)).toBeCloseTo((500 / 1500) * 100, 2);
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
        discovery={{ observedAt: '2026-12-04T00:00:00.000Z', status: 'complete', candidates: [] }}
        discoveryLoading={false}
        discoveryError={null}
        onRetry={() => undefined}
        onRefreshDiscovery={() => undefined}
        onOpenRuntime={() => undefined}
        onChanged={() => undefined}
      />
    );

    await user.click(screen.getByRole('button', { name: '检查账号与配额' }));
    const loginBtn = await screen.findByRole('button', { name: '打开官方登录' });
    const copyBtn = screen.getByRole('button', { name: '复制命令' });

    // 1) Resolve path: click login -> busy -> click copy -> resolve login -> busy clears & notice updates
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

    // 2) Reject path: click login -> busy -> click copy -> reject login -> busy clears & error shows
    await user.click(screen.getByRole('button', { name: '打开官方登录' }));
    expect(screen.getByRole('button', { name: '正在打开…' })).toBeDisabled();

    await user.click(copyBtn);
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));

    rejectLogin(new Error('无法打开前台登录终端'));
    await waitFor(() => expect(screen.getByRole('button', { name: '打开官方登录' })).toBeEnabled());
    expect(screen.getByText('无法打开前台登录终端')).toBeVisible();
  });

  it('draws low-usage bars with exact totalTokens/maxTotalTokens percentages without 4% clamping or rounding (OAR4-R1-05)', async () => {
    api.runtimeUsage.mockResolvedValue({
      ...makeUsage(opencodeA.runtimeId, 30),
      totals: {
        executions: 3,
        succeeded: 3,
        failed: 0,
        interrupted: 0,
        running: 0,
        successRate: 1,
        inputTokens: 10400,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 10400,
        cacheHitRate: 0
      },
      daily: [
        {
          date: '2026-12-01',
          executions: 1,
          succeeded: 1,
          failed: 0,
          interrupted: 0,
          inputTokens: 100,
          outputTokens: 0,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 100
        },
        {
          date: '2026-12-02',
          executions: 1,
          succeeded: 1,
          failed: 0,
          interrupted: 0,
          inputTokens: 300,
          outputTokens: 0,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 300
        },
        {
          date: '2026-12-03',
          executions: 1,
          succeeded: 1,
          failed: 0,
          interrupted: 0,
          inputTokens: 10000,
          outputTokens: 0,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 10000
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
        discovery={{ observedAt: '2026-12-04T00:00:00.000Z', status: 'complete', candidates: [] }}
        discoveryLoading={false}
        discoveryError={null}
        onRetry={() => undefined}
        onRefreshDiscovery={() => undefined}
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
