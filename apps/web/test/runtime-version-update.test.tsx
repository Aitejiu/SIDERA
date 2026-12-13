// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { StrictMode, useState } from 'react';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  RoleSummary,
  RuntimeAnalyticsSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeUpdateExecutionResult,
  RuntimeUpdateInfo,
  RuntimeUpdatesListResult
} from '../src/features/chat/types.js';
import { ApiError } from '../src/shared/api/client.js';
import { resetRuntimeHubStoreForTests } from '../src/features/runtimes/runtimeHubStore.js';

const api = vi.hoisted(() => ({
  getRuntimeAnalytics: vi.fn(),
  getRuntime: vi.fn(),
  listRuntimeUpdates: vi.fn(),
  getRuntimeUpdate: vi.fn(),
  applyRuntimeUpdate: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      getRuntimeAnalytics: api.getRuntimeAnalytics,
      getRuntime: api.getRuntime,
      listRuntimeUpdates: api.listRuntimeUpdates,
      getRuntimeUpdate: api.getRuntimeUpdate,
      applyRuntimeUpdate: api.applyRuntimeUpdate
    }
  };
});

const { RuntimesPage } = await import('../src/features/runtimes/RuntimesPage.js');
const { RuntimeDetailPage } = await import('../src/features/runtimes/RuntimeDetailPage.js');

const codexOld: RuntimeInstallation = {
  runtimeId: '11111111-1111-4111-8111-111111111111',
  kind: 'codex',
  executablePath: '/Users/dev/.nvm/versions/node/v24.0.0/bin/codex',
  version: 'v1.7.0',
  capabilities: {
    execution: { status: 'supported', reasonCode: 'oar-execution', constraints: {} }
  },
  registeredAt: '2026-12-01T00:00:00.000Z'
};

const codexDesktop: RuntimeInstallation = {
  runtimeId: '22222222-2222-4222-8222-222222222222',
  kind: 'codex',
  executablePath: '/Applications/ChatGPT.app/Contents/Resources/codex',
  version: 'v1.6.0',
  capabilities: {
    execution: { status: 'supported', reasonCode: 'oar-execution', constraints: {} }
  },
  registeredAt: '2026-12-01T00:00:00.000Z'
};

const opencodeCurrent: RuntimeInstallation = {
  runtimeId: '33333333-3333-4333-8333-333333333333',
  kind: 'opencode',
  executablePath: '/opt/homebrew/bin/opencode',
  version: 'v1.19.6',
  capabilities: {
    execution: { status: 'supported', reasonCode: 'oar-execution', constraints: {} }
  },
  registeredAt: '2026-12-01T00:00:00.000Z'
};

const claudeOld: RuntimeInstallation = {
  runtimeId: '44444444-4444-4444-8444-444444444444',
  kind: 'claude',
  executablePath: '/Users/dev/.local/share/claude/versions/2.1.322',
  version: 'v2.1.322',
  capabilities: {
    execution: { status: 'supported', reasonCode: 'oar-execution', constraints: {} }
  },
  registeredAt: '2026-12-01T00:00:00.000Z'
};

const claudeNew: RuntimeInstallation = {
  runtimeId: '55555555-5555-4555-8555-555555555555',
  kind: 'claude',
  executablePath: '/Users/dev/.local/share/claude/versions/2.1.346',
  version: 'v2.1.346',
  capabilities: {
    execution: { status: 'supported', reasonCode: 'oar-execution', constraints: {} }
  },
  registeredAt: '2026-12-13T00:00:00.000Z'
};

const agyRuntime: RuntimeInstallation = {
  runtimeId: '66666666-6666-4666-8666-666666666666',
  kind: 'antigravity',
  executablePath: '/Users/dev/.local/bin/agy',
  version: 'v1.6.0',
  capabilities: {
    execution: { status: 'supported', reasonCode: 'oar-execution', constraints: {} }
  },
  registeredAt: '2026-12-01T00:00:00.000Z'
};

function makeUsage(kind: string): RuntimeAnalyticsSummary {
  return {
    kind,
    days: 30,
    scope: 'all',
    providerFilter: null,
    windowStart: '2026-11-13',
    windowEnd: '2026-12-13',
    computedAt: '2026-12-13T00:00:00.000Z',
    stale: false,
    refreshing: false,
    availableProviders: [],
    scopeTotals: {
      all: { sessions: 0, requests: 0, totalTokens: 0, costUsd: 0 },
      sidera: { sessions: 0, requests: 0, totalTokens: 0, costUsd: 0 },
      local: { sessions: 0, requests: 0, totalTokens: 0, costUsd: 0 }
    },
    totals: {
      sessions: 0,
      requests: 0,
      succeeded: 0,
      failed: 0,
      running: 0,
      inputTokens: 0,
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      cacheHitRate: null,
      costUsd: 0,
      baseCostUsd: 0,
      cacheSavingsUsd: 0,
      pricedRequests: 0,
      unpricedRequests: 0
    },
    series: [],
    byModel: [],
    byProvider: [],
    byRuntimeKind: [],
    byRole: []
  };
}

function makeBoundRoleFixture(runtimeId: string, prefix: string): {
  readonly config: RuntimeConfigSummary;
  readonly role: RoleSummary;
} {
  const config: RuntimeConfigSummary = {
    runtimeConfigId: `cfg-${prefix}`,
    name: `Config ${prefix}`,
    description: '',
    runtimeId,
    revision: 1,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    archived: false,
    authSource: 'native_current',
    credentialIds: [],
    missing: [],
    runnable: true
  };
  const role: RoleSummary = {
    roleId: `role-${prefix}`,
    name: `Role ${prefix}`,
    description: '',
    instructions: '',
    revision: 1,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    archived: false,
    runtimeConfigId: config.runtimeConfigId,
    resources: [],
    missing: [],
    runnable: true
  };
  return { config, role };
}

const defaultUpdateItems: Readonly<Record<string, RuntimeUpdateInfo>> = {
  [codexOld.runtimeId]: {
    runtimeId: codexOld.runtimeId,
    kind: 'codex',
    installedVersion: '1.7.0',
    latestVersion: '1.10.0',
    status: 'update_available',
    updateAvailable: true,
    canOneClickUpdate: true,
    strategy: 'npm_global',
    strategyLabel: 'npm 全局包',
    packageName: '@openai/codex',
    displayCommand: 'npm install -g @openai/codex@1.10.0',
    reason: null,
    checkedAt: '2026-12-13T00:00:00.000Z'
  },
  [codexDesktop.runtimeId]: {
    runtimeId: codexDesktop.runtimeId,
    kind: 'codex',
    installedVersion: '1.6.0',
    latestVersion: null,
    status: 'managed_externally',
    updateAvailable: false,
    canOneClickUpdate: false,
    strategy: 'desktop_app',
    strategyLabel: '桌面应用托管',
    packageName: null,
    displayCommand: null,
    reason: '由宿主桌面应用或只读包存储管理，随宿主应用更新自动升级。',
    checkedAt: '2026-12-13T00:00:00.000Z'
  },
  [opencodeCurrent.runtimeId]: {
    runtimeId: opencodeCurrent.runtimeId,
    kind: 'opencode',
    installedVersion: '1.19.6',
    latestVersion: '1.19.6',
    status: 'up_to_date',
    updateAvailable: false,
    canOneClickUpdate: true,
    strategy: 'homebrew',
    strategyLabel: 'Homebrew',
    packageName: 'opencode',
    displayCommand: 'brew upgrade opencode',
    reason: null,
    checkedAt: '2026-12-13T00:00:00.000Z'
  },
  [agyRuntime.runtimeId]: {
    runtimeId: agyRuntime.runtimeId,
    kind: 'antigravity',
    installedVersion: '1.6.0',
    latestVersion: null,
    status: 'self_managed',
    updateAvailable: false,
    canOneClickUpdate: true,
    strategy: 'native_cli',
    strategyLabel: 'CLI 官方自更新',
    packageName: null,
    displayCommand: 'agy update',
    reason: '使用 Antigravity 内置自更新通道',
    checkedAt: '2026-12-13T00:00:00.000Z'
  }
};

function makeListResult(
  items: Readonly<Record<string, RuntimeUpdateInfo>> = defaultUpdateItems
): RuntimeUpdatesListResult {
  return {
    items,
    checkedAt: '2026-12-13T00:00:00.000Z',
    cached: false
  };
}

beforeEach(() => {
  resetRuntimeHubStoreForTests();
  api.getRuntimeAnalytics.mockImplementation(async (params: { readonly kind?: string }) =>
    makeUsage(params.kind ?? 'all')
  );
  api.listRuntimeUpdates.mockResolvedValue(makeListResult());
  api.getRuntime.mockResolvedValue(claudeOld);
  api.getRuntimeUpdate.mockResolvedValue({
    runtimeId: claudeOld.runtimeId,
    kind: 'claude',
    installedVersion: '2.1.322',
    latestVersion: '2.1.346',
    status: 'update_available',
    updateAvailable: true,
    canOneClickUpdate: true,
    strategy: 'native_cli',
    strategyLabel: 'CLI 官方自更新',
    packageName: '@anthropic-ai/claude-code',
    displayCommand: 'claude update',
    reason: null,
    checkedAt: '2026-12-13T00:00:00.000Z'
  });
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) }
  });
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  resetRuntimeHubStoreForTests();
});

describe('RUNTIME-UPDATE-M1 Magpie-style runtime version check and one-click update UI', () => {
  it('silently fetches updates on load, renders rail summary & badges, up-to-date, desktop_app, self_managed, and handles refresh=true', async () => {
    const user = userEvent.setup();
    const boundDesktop = makeBoundRoleFixture(codexDesktop.runtimeId, 'codex-desktop');
    render(
      <RuntimesPage
        runtimes={[opencodeCurrent, codexOld, codexDesktop, agyRuntime]}
        configs={[boundDesktop.config]}
        roles={[boundDesktop.role]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onOpenRuntime={() => undefined}
        onChanged={() => undefined}
      />
    );

    // Silent background check (refresh: false)
    await waitFor(() =>
      expect(api.listRuntimeUpdates).toHaveBeenCalledWith(
        { refresh: false },
        expect.any(AbortSignal)
      )
    );

    // Left rail summary & brand badge
    expect(await screen.findByText('1 个可更新')).toBeVisible();
    const rail = screen.getByRole('list', { name: '已安装运行时品牌' });
    expect(within(rail).getByText('可更新 v1.10.0')).toBeVisible();

    // Open OpenCode -> up-to-date
    await user.click(within(rail).getByRole('button', { name: /OpenCode/ }));
    expect(screen.getByText('已是最新')).toBeVisible();
    expect(screen.queryByRole('button', { name: /一键更新至/ })).not.toBeInTheDocument();

    // Switch to Codex -> shows 新版本 v1.10.0 & 一键更新至 v1.10.0
    await user.click(within(rail).getByRole('button', { name: /Codex CLI/ }));
    expect(screen.getByText('新版本 v1.10.0')).toBeVisible();
    expect(screen.getByRole('button', { name: '一键更新至 v1.10.0' })).toBeVisible();

    // Switch to Desktop App Codex -> 随宿主应用更新 & no update button
    const switcher = screen.getByRole('group', { name: '同品牌已安装版本切换' });
    await user.click(within(switcher).getByRole('button', { name: /v1\.6\.0 · 桌面应用内置/ }));
    expect(screen.getByText('随宿主应用更新')).toBeVisible();
    expect(screen.queryByRole('button', { name: /一键更新至/ })).not.toBeInTheDocument();

    // Switch to Antigravity -> 自检更新
    await user.click(within(rail).getByRole('button', { name: /Antigravity/ }));
    expect(screen.getByRole('button', { name: '自检更新' })).toBeVisible();

    // Click 检查更新 button -> calls listRuntimeUpdates with refresh: true
    api.listRuntimeUpdates.mockClear();
    api.listRuntimeUpdates.mockRejectedValueOnce(new Error('上游超时'));
    await user.click(screen.getByRole('button', { name: '检查运行时版本更新' }));
    await waitFor(() =>
      expect(api.listRuntimeUpdates).toHaveBeenCalledWith(
        { refresh: true },
        expect.any(AbortSignal)
      )
    );
    expect(await screen.findByText(/检查版本更新失败：上游超时/)).toBeVisible();
  });

  it('keeps initial background check failure silent without showing an error banner', async () => {
    api.listRuntimeUpdates.mockRejectedValueOnce(new TypeError('Failed to parse URL'));
    render(
      <RuntimesPage
        runtimes={[codexOld]}
        configs={[]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onOpenRuntime={() => undefined}
        onChanged={() => undefined}
      />
    );
    await waitFor(() => expect(api.listRuntimeUpdates).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('executes one-click update with loading state, collapsible logs, list refresh, and versioned updatedRuntimeId switch', async () => {
    const user = userEvent.setup();
    let resolveUpdate!: (result: RuntimeUpdateExecutionResult) => void;
    api.applyRuntimeUpdate.mockImplementationOnce(
      () =>
        new Promise<RuntimeUpdateExecutionResult>((resolve) => {
          resolveUpdate = resolve;
        })
    );

    const onChanged = vi.fn();
    function Harness() {
      const [runtimes, setRuntimes] = useState<readonly RuntimeInstallation[]>([claudeOld]);
      const [prefs, setPrefs] = useState<Readonly<Record<string, string>>>({
        claude: claudeOld.runtimeId
      });
      return (
        <RuntimesPage
          runtimes={runtimes}
          runtimePreferences={prefs}
          configs={[]}
          loading={false}
          error={null}
          onRetry={() => undefined}
          onOpenRuntime={() => undefined}
          onChanged={() => {
            onChanged();
            api.listRuntimeUpdates.mockResolvedValue(
              makeListResult({
                [claudeNew.runtimeId]: {
                  runtimeId: claudeNew.runtimeId,
                  kind: 'claude',
                  installedVersion: '2.1.346',
                  latestVersion: '2.1.346',
                  status: 'up_to_date',
                  updateAvailable: false,
                  canOneClickUpdate: true,
                  strategy: 'native_cli',
                  strategyLabel: 'CLI 官方自更新',
                  packageName: '@anthropic-ai/claude-code',
                  displayCommand: 'claude update',
                  reason: null,
                  checkedAt: '2026-12-13T00:05:00.000Z'
                }
              })
            );
            setRuntimes([claudeNew]);
            setPrefs({ claude: claudeNew.runtimeId });
          }}
        />
      );
    }

    api.listRuntimeUpdates.mockResolvedValueOnce(
      makeListResult({
        [claudeOld.runtimeId]: {
          runtimeId: claudeOld.runtimeId,
          kind: 'claude',
          installedVersion: '2.1.322',
          latestVersion: '2.1.346',
          status: 'update_available',
          updateAvailable: true,
          canOneClickUpdate: true,
          strategy: 'native_cli',
          strategyLabel: 'CLI 官方自更新',
          packageName: '@anthropic-ai/claude-code',
          displayCommand: 'claude update',
          reason: null,
          checkedAt: '2026-12-13T00:00:00.000Z'
        }
      })
    );

    render(<Harness />);
    const rail = screen.getByRole('list', { name: '已安装运行时品牌' });
    await user.click(within(rail).getByRole('button', { name: /Claude Code/ }));
    const updateBtn = await screen.findByRole('button', { name: '一键更新至 v2.1.346' });
    await user.click(updateBtn);

    expect(api.applyRuntimeUpdate).toHaveBeenCalledWith(claudeOld.runtimeId);
    expect(screen.getByRole('button', { name: '正在更新…' })).toBeDisabled();

    resolveUpdate({
      runtimeId: claudeOld.runtimeId,
      updatedRuntimeId: claudeNew.runtimeId,
      installation: claudeNew,
      previousVersion: 'v2.1.322',
      currentVersion: 'v2.1.346',
      latestVersion: '2.1.346',
      updated: true,
      status: 'up_to_date',
      strategy: 'native_cli',
      strategyLabel: 'CLI 官方自更新',
      displayCommand: 'claude update',
      durationMs: 850,
      outputSummary: 'Updated Claude Code to 2.1.346 cleanly.',
      preferenceMigrated: true,
      migratedRuntimeConfigIds: ['cfg-1']
    });

    expect(
      await screen.findByText(/已从 v2\.1\.322 更新至 v2\.1\.346 · 已自动同步首选与关联智能体配置/)
    ).toBeVisible();
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('heading', { name: 'Claude Code · v2.1.346' })).toBeVisible();
    expect(screen.getByText('已是最新')).toBeVisible();

    // Update log is collapsed by default, opens on click
    expect(screen.queryByText('Updated Claude Code to 2.1.346 cleanly.')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '查看更新日志' }));
    expect(screen.getByText('Updated Claude Code to 2.1.346 cleanly.')).toBeVisible();
  });

  it('handles update failure (runtime_busy_active_executions) with copyable command and retry action', async () => {
    const user = userEvent.setup();
    const clipboardSpy = vi.spyOn(navigator.clipboard, 'writeText');
    api.applyRuntimeUpdate
      .mockRejectedValueOnce(
        new ApiError(
          409,
          'runtime_busy_active_executions',
          '当前运行时有正在执行的对话回合，请等待回合结束或停止后再升级。'
        )
      )
      .mockResolvedValueOnce({
        runtimeId: codexOld.runtimeId,
        updatedRuntimeId: codexOld.runtimeId,
        installation: { ...codexOld, version: 'v1.10.0' },
        previousVersion: 'v1.7.0',
        currentVersion: 'v1.10.0',
        latestVersion: '1.10.0',
        updated: true,
        status: 'up_to_date',
        strategy: 'npm_global',
        strategyLabel: 'npm 全局包',
        displayCommand: 'npm install -g @openai/codex@1.10.0',
        durationMs: 420,
        outputSummary: '+ @openai/codex@1.10.0',
        preferenceMigrated: false,
        migratedRuntimeConfigIds: []
      });

    render(
      <RuntimesPage
        runtimes={[codexOld]}
        configs={[]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onOpenRuntime={() => undefined}
        onChanged={() => undefined}
      />
    );

    const rail = screen.getByRole('list', { name: '已安装运行时品牌' });
    await user.click(within(rail).getByRole('button', { name: /Codex CLI/ }));
    await user.click(await screen.findByRole('button', { name: '一键更新至 v1.10.0' }));
    expect(
      await screen.findByText('当前运行时有正在执行的对话回合，请等待回合结束或停止后再升级。')
    ).toBeVisible();

    await user.click(screen.getByRole('button', { name: '复制终端命令' }));
    expect(clipboardSpy).toHaveBeenCalledWith('npm install -g @openai/codex@1.10.0');
    expect(screen.getByRole('button', { name: '已复制命令' })).toBeVisible();

    await user.click(screen.getByRole('button', { name: '重试更新' }));
    expect(await screen.findByText(/已从 v1\.7\.0 更新至 v1\.10\.0/)).toBeVisible();
    expect(api.applyRuntimeUpdate).toHaveBeenCalledTimes(2);
  });

  it('supports single-instance one-click update in RuntimeDetailPage without leaking raw absolute paths on default usage view', async () => {
    const user = userEvent.setup();
    const onOpenRuntime = vi.fn();
    api.applyRuntimeUpdate.mockResolvedValueOnce({
      runtimeId: claudeOld.runtimeId,
      updatedRuntimeId: claudeNew.runtimeId,
      installation: claudeNew,
      previousVersion: 'v2.1.322',
      currentVersion: 'v2.1.346',
      latestVersion: '2.1.346',
      updated: true,
      status: 'up_to_date',
      strategy: 'native_cli',
      strategyLabel: 'CLI 官方自更新',
      displayCommand: 'claude update',
      durationMs: 500,
      outputSummary: 'claude updated cleanly',
      preferenceMigrated: true,
      migratedRuntimeConfigIds: []
    });

    function DetailHarness() {
      const [id, setId] = useState(claudeOld.runtimeId);
      api.getRuntime.mockImplementation(async (requestedId: string) =>
        requestedId === claudeNew.runtimeId ? claudeNew : claudeOld
      );
      api.getRuntimeUpdate.mockImplementation(async (requestedId: string) => ({
        runtimeId: requestedId,
        kind: 'claude',
        installedVersion: requestedId === claudeNew.runtimeId ? '2.1.346' : '2.1.322',
        latestVersion: '2.1.346',
        status: requestedId === claudeNew.runtimeId ? 'up_to_date' : 'update_available',
        updateAvailable: requestedId !== claudeNew.runtimeId,
        canOneClickUpdate: true,
        strategy: 'native_cli',
        strategyLabel: 'CLI 官方自更新',
        packageName: '@anthropic-ai/claude-code',
        displayCommand: 'claude update',
        reason: null,
        checkedAt: '2026-12-13T00:00:00.000Z'
      }));
      return (
        <RuntimeDetailPage
          key={id}
          runtimeId={id}
          configs={[]}
          credentials={[]}
          onBack={() => undefined}
          onOpenRuntime={(nextId) => {
            onOpenRuntime(nextId);
            setId(nextId);
          }}
          onOpenRuntimeConfig={() => undefined}
          onObjectTitle={() => undefined}
        />
      );
    }

    render(
      <StrictMode>
        <DetailHarness />
      </StrictMode>
    );
    expect(await screen.findByRole('heading', { name: 'Claude Code · v2.1.322' })).toBeVisible();
    // Default usage view hides raw executablePath
    expect(document.body.textContent).not.toContain(claudeOld.executablePath);

    await user.click(await screen.findByRole('button', { name: '一键更新至 v2.1.346' }));
    await waitFor(() => expect(onOpenRuntime).toHaveBeenCalledWith(claudeNew.runtimeId));
    expect(await screen.findByRole('heading', { name: 'Claude Code · v2.1.346' })).toBeVisible();
    expect(await screen.findByText(/已从 v2\.1\.322 更新至 v2\.1\.346/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: '查看更新日志' }));
    expect(screen.getByText('claude updated cleanly')).toBeVisible();
    expect(document.body.textContent).not.toContain(claudeNew.executablePath);
  });

  it('keeps one-click update button clickable when post-update check still reports status=update_available (RU-M1-01 / RU-M1-04)', async () => {
    const user = userEvent.setup();
    api.applyRuntimeUpdate
      .mockResolvedValueOnce({
        runtimeId: codexOld.runtimeId,
        updatedRuntimeId: codexOld.runtimeId,
        installation: { ...codexOld, version: 'v1.8.0' },
        previousVersion: 'v1.7.0',
        currentVersion: 'v1.8.0',
        latestVersion: '1.10.0',
        updated: true,
        status: 'update_available',
        strategy: 'npm_global',
        strategyLabel: 'npm 全局包',
        displayCommand: 'npm install -g @openai/codex@1.10.0',
        durationMs: 310,
        outputSummary: 'mirror lagged at 1.8.0',
        preferenceMigrated: false,
        migratedRuntimeConfigIds: []
      })
      .mockResolvedValueOnce({
        runtimeId: codexOld.runtimeId,
        updatedRuntimeId: codexOld.runtimeId,
        installation: { ...codexOld, version: 'v1.10.0' },
        previousVersion: 'v1.8.0',
        currentVersion: 'v1.10.0',
        latestVersion: '1.10.0',
        updated: true,
        status: 'up_to_date',
        strategy: 'npm_global',
        strategyLabel: 'npm 全局包',
        displayCommand: 'npm install -g @openai/codex@1.10.0',
        durationMs: 280,
        outputSummary: '+ @openai/codex@1.10.0',
        preferenceMigrated: false,
        migratedRuntimeConfigIds: []
      });

    render(
      <RuntimesPage
        runtimes={[codexOld]}
        configs={[]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onOpenRuntime={() => undefined}
        onChanged={() => undefined}
      />
    );

    const rail = screen.getByRole('list', { name: '已安装运行时品牌' });
    await user.click(within(rail).getByRole('button', { name: /Codex CLI/ }));
    const firstBtn = await screen.findByRole('button', { name: '一键更新至 v1.10.0' });
    await user.click(firstBtn);

    expect(await screen.findByText(/已从 v1\.7\.0 更新至 v1\.8\.0/)).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Codex CLI · v1.8.0' })).toBeVisible();
    expect(screen.getByText('新版本 v1.10.0')).toBeVisible();
    // Button must stay visible & enabled so user can complete the upgrade to v1.10.0
    const secondBtn = screen.getByRole('button', { name: '一键更新至 v1.10.0' });
    expect(secondBtn).toBeEnabled();

    await user.click(secondBtn);
    expect(await screen.findByText(/已从 v1\.8\.0 更新至 v1\.10\.0/)).toBeVisible();
    expect(screen.getByText('已是最新')).toBeVisible();
    expect(screen.queryByRole('button', { name: /一键更新至/ })).not.toBeInTheDocument();
  });

  it('syncs original brand version & badges when user switches to another brand mid-update without stealing focus (RU-M1-03)', async () => {
    const user = userEvent.setup();
    let resolveUpdate!: (result: RuntimeUpdateExecutionResult) => void;
    api.applyRuntimeUpdate.mockImplementationOnce(
      () =>
        new Promise<RuntimeUpdateExecutionResult>((resolve) => {
          resolveUpdate = resolve;
        })
    );

    const onChanged = vi.fn();
    render(
      <RuntimesPage
        runtimes={[codexOld, opencodeCurrent]}
        configs={[]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onOpenRuntime={() => undefined}
        onChanged={onChanged}
      />
    );

    const rail = screen.getByRole('list', { name: '已安装运行时品牌' });
    expect(await screen.findByText('1 个可更新')).toBeVisible();
    expect(within(rail).getByText('可更新 v1.10.0')).toBeVisible();

    // Ensure Codex is selected and start update
    await user.click(within(rail).getByRole('button', { name: /Codex CLI/ }));
    await user.click(await screen.findByRole('button', { name: '一键更新至 v1.10.0' }));
    expect(api.applyRuntimeUpdate).toHaveBeenCalledWith(codexOld.runtimeId);

    // Switch to OpenCode in left rail while Codex update is still in flight
    await user.click(within(rail).getByRole('button', { name: /OpenCode/ }));
    expect(screen.getByRole('heading', { name: 'OpenCode · v1.19.6' })).toBeVisible();

    // Codex update finishes in the background
    resolveUpdate({
      runtimeId: codexOld.runtimeId,
      updatedRuntimeId: codexOld.runtimeId,
      installation: { ...codexOld, version: 'v1.10.0' },
      previousVersion: 'v1.7.0',
      currentVersion: 'v1.10.0',
      latestVersion: '1.10.0',
      updated: true,
      status: 'up_to_date',
      strategy: 'npm_global',
      strategyLabel: 'npm 全局包',
      displayCommand: 'npm install -g @openai/codex@1.10.0',
      durationMs: 410,
      outputSummary: '+ @openai/codex@1.10.0',
      preferenceMigrated: false,
      migratedRuntimeConfigIds: []
    });

    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    // Active stage remains OpenCode (does not steal user's selection)
    expect(screen.getByRole('heading', { name: 'OpenCode · v1.19.6' })).toBeVisible();
    // Rail reflects Codex v1.10.0 and clears update pill
    expect(within(rail).getByRole('button', { name: /Codex CLI.*v1\.10\.0/ })).toBeVisible();
    expect(within(rail).queryByText('可更新 v1.10.0')).not.toBeInTheDocument();
    expect(screen.queryByText('1 个可更新')).not.toBeInTheDocument();

    // Switching back to Codex shows updated version and up-to-date badge
    await user.click(within(rail).getByRole('button', { name: /Codex CLI/ }));
    expect(screen.getByRole('heading', { name: 'Codex CLI · v1.10.0' })).toBeVisible();
    expect(screen.getByText('已是最新')).toBeVisible();
  });

  it('ignores late onOpenRuntime redirect if user already navigated away from RuntimeDetailPage mid-update (RU-M1-03)', async () => {
    const user = userEvent.setup();
    let resolveUpdate!: (result: RuntimeUpdateExecutionResult) => void;
    api.applyRuntimeUpdate.mockImplementationOnce(
      () =>
        new Promise<RuntimeUpdateExecutionResult>((resolve) => {
          resolveUpdate = resolve;
        })
    );
    const onOpenRuntime = vi.fn();

    const { unmount } = render(
      <RuntimeDetailPage
        runtimeId={claudeOld.runtimeId}
        configs={[]}
        credentials={[]}
        onBack={() => undefined}
        onOpenRuntime={onOpenRuntime}
        onOpenRuntimeConfig={() => undefined}
        onObjectTitle={() => undefined}
      />
    );

    await user.click(await screen.findByRole('button', { name: '一键更新至 v2.1.346' }));
    unmount();

    resolveUpdate({
      runtimeId: claudeOld.runtimeId,
      updatedRuntimeId: claudeNew.runtimeId,
      installation: claudeNew,
      previousVersion: 'v2.1.322',
      currentVersion: 'v2.1.346',
      latestVersion: '2.1.346',
      updated: true,
      status: 'up_to_date',
      strategy: 'native_cli',
      strategyLabel: 'CLI 官方自更新',
      displayCommand: 'claude update',
      durationMs: 300,
      outputSummary: 'ok',
      preferenceMigrated: true,
      migratedRuntimeConfigIds: []
    });

    await Promise.resolve();
    expect(onOpenRuntime).not.toHaveBeenCalled();
  });

  it('updates RuntimeDetailPage in place via deriveRuntimeUpdateInfoFromResult when onOpenRuntime is omitted on cross-ID update (RU-M1-04)', async () => {
    const user = userEvent.setup();
    api.applyRuntimeUpdate.mockResolvedValueOnce({
      runtimeId: claudeOld.runtimeId,
      updatedRuntimeId: claudeNew.runtimeId,
      installation: claudeNew,
      previousVersion: 'v2.1.322',
      currentVersion: 'v2.1.346',
      latestVersion: '2.1.346',
      updated: true,
      status: 'up_to_date',
      strategy: 'native_cli',
      strategyLabel: 'CLI 官方自更新',
      displayCommand: 'claude update',
      durationMs: 320,
      outputSummary: 'claude updated in place',
      preferenceMigrated: true,
      migratedRuntimeConfigIds: []
    });

    render(
      <RuntimeDetailPage
        runtimeId={claudeOld.runtimeId}
        configs={[]}
        credentials={[]}
        onBack={() => undefined}
        onOpenRuntimeConfig={() => undefined}
        onObjectTitle={() => undefined}
      />
    );

    await user.click(await screen.findByRole('button', { name: '一键更新至 v2.1.346' }));
    expect(await screen.findByRole('heading', { name: 'Claude Code · v2.1.346' })).toBeVisible();
    expect(screen.getByText('已是最新')).toBeVisible();
    expect(screen.queryByRole('button', { name: /一键更新至/ })).not.toBeInTheDocument();
  });

  it('calls onChanged and renders the migrated runtime as preferred on first frame after cross-ID detail jump even before parent props refresh (DEF-02)', async () => {
    const user = userEvent.setup();
    const onChanged = vi.fn();
    const onSetPreferredRuntime = vi.fn();
    api.applyRuntimeUpdate.mockResolvedValueOnce({
      runtimeId: claudeOld.runtimeId,
      updatedRuntimeId: claudeNew.runtimeId,
      installation: claudeNew,
      previousVersion: 'v2.1.322',
      currentVersion: 'v2.1.346',
      latestVersion: '2.1.346',
      updated: true,
      status: 'up_to_date',
      strategy: 'native_cli',
      strategyLabel: 'CLI 官方自更新',
      displayCommand: 'claude update',
      durationMs: 420,
      outputSummary: 'claude updated cleanly',
      preferenceMigrated: true,
      migratedRuntimeConfigIds: ['cfg-claude-1']
    });

    function StaleParentDetailHarness() {
      const [id, setId] = useState(claudeOld.runtimeId);
      api.getRuntime.mockImplementation(async (requestedId: string) =>
        requestedId === claudeNew.runtimeId ? claudeNew : claudeOld
      );
      api.getRuntimeUpdate.mockImplementation(async (requestedId: string) => ({
        runtimeId: requestedId,
        kind: 'claude',
        installedVersion: requestedId === claudeNew.runtimeId ? '2.1.346' : '2.1.322',
        latestVersion: '2.1.346',
        status: requestedId === claudeNew.runtimeId ? 'up_to_date' : 'update_available',
        updateAvailable: requestedId !== claudeNew.runtimeId,
        canOneClickUpdate: true,
        strategy: 'native_cli',
        strategyLabel: 'CLI 官方自更新',
        packageName: '@anthropic-ai/claude-code',
        displayCommand: 'claude update',
        reason: null,
        checkedAt: '2026-12-13T00:00:00.000Z'
      }));
      // Intentionally keep parent runtimes & runtimePreferences stale on the first frame
      // to verify RuntimeDetailPage's initialUpdateResult fallback prevents preferred-state contradiction.
      return (
        <RuntimeDetailPage
          key={id}
          runtimeId={id}
          runtimes={[claudeOld]}
          runtimePreferences={{ claude: claudeOld.runtimeId }}
          configs={[]}
          credentials={[]}
          onBack={() => undefined}
          onOpenRuntime={(nextId) => setId(nextId)}
          onSetPreferredRuntime={onSetPreferredRuntime}
          onOpenRuntimeConfig={() => undefined}
          onObjectTitle={() => undefined}
          onChanged={onChanged}
        />
      );
    }

    render(
      <StrictMode>
        <StaleParentDetailHarness />
      </StrictMode>
    );

    expect(await screen.findByRole('heading', { name: 'Claude Code · v2.1.322' })).toBeVisible();
    await user.click(await screen.findByRole('button', { name: '一键更新至 v2.1.346' }));

    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole('heading', { name: 'Claude Code · v2.1.346' })).toBeVisible();
    expect(screen.getByText('首选版本')).toBeVisible();
    expect(screen.queryByRole('button', { name: '设为首选版本' })).not.toBeInTheDocument();
    // Unused superseded v2.1.322 is silently hidden rather than rendered as preferred
    expect(screen.queryByRole('button', { name: /v2\.1\.322 · 官方安装/ })).not.toBeInTheDocument();
    expect(
      screen.getByText(/已从 v2\.1\.322 更新至 v2\.1\.346 · 已自动同步首选与关联智能体配置/)
    ).toBeVisible();
  });

  it('renders 已安装更高版本 for non-desktop superseded versioned snapshots and clears rail update counters (DEF-01)', async () => {
    const user = userEvent.setup();
    api.listRuntimeUpdates.mockResolvedValueOnce(
      makeListResult({
        [claudeNew.runtimeId]: {
          runtimeId: claudeNew.runtimeId,
          kind: 'claude',
          installedVersion: '2.1.346',
          latestVersion: '2.1.346',
          status: 'up_to_date',
          updateAvailable: false,
          canOneClickUpdate: true,
          strategy: 'native_cli',
          strategyLabel: 'CLI 官方自更新',
          packageName: '@anthropic-ai/claude-code',
          displayCommand: 'claude update',
          reason: null,
          checkedAt: '2026-12-13T00:00:00.000Z'
        },
        [claudeOld.runtimeId]: {
          runtimeId: claudeOld.runtimeId,
          kind: 'claude',
          installedVersion: '2.1.322',
          latestVersion: null,
          status: 'managed_externally',
          updateAvailable: false,
          canOneClickUpdate: false,
          strategy: 'native_cli',
          strategyLabel: 'CLI 官方自更新',
          packageName: '@anthropic-ai/claude-code',
          displayCommand: null,
          reason: '同一安装目录下已安装更高版本 v2.1.346',
          checkedAt: '2026-12-13T00:00:00.000Z'
        }
      })
    );

    const boundClaudeOld = makeBoundRoleFixture(claudeOld.runtimeId, 'claude-old');
    render(
      <RuntimesPage
        runtimes={[claudeOld, claudeNew]}
        runtimePreferences={{ claude: claudeNew.runtimeId }}
        configs={[boundClaudeOld.config]}
        roles={[boundClaudeOld.role]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onOpenRuntime={() => undefined}
        onChanged={() => undefined}
      />
    );

    const rail = screen.getByRole('list', { name: '已安装运行时品牌' });
    await user.click(within(rail).getByRole('button', { name: /Claude Code/ }));
    expect(await screen.findByText('已是最新')).toBeVisible();
    expect(screen.queryByText(/个可更新/)).not.toBeInTheDocument();
    expect(screen.queryByText('含可更新')).not.toBeInTheDocument();

    const switcher = screen.getByRole('group', { name: '同品牌已安装版本切换' });
    const oldPill = within(switcher).getByRole('button', { name: /v2\.1\.322 · 官方安装/ });
    expect(oldPill.textContent).not.toContain('↑');

    await user.click(oldPill);
    const supersededBadge = screen.getByText('已安装更高版本');
    expect(supersededBadge).toBeVisible();
    expect(supersededBadge).toHaveAttribute('title', '同一安装目录下已安装更高版本 v2.1.346');
    expect(screen.queryByText('随宿主应用更新')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /一键更新至/ })).not.toBeInTheDocument();
  });
});
