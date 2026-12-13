// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RuntimesPage } from '../src/features/runtimes/RuntimesPage.js';
import { selectVisibleBrandInstallations } from '../src/features/runtimes/runtimeCatalog.js';
import { resetRuntimeHubStoreForTests } from '../src/features/runtimes/runtimeHubStore.js';
import type {
  RoleSummary,
  RuntimeAnalyticsSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeUpdateExecutionResult,
  RuntimeUpdateInfo,
  RuntimeUpdateJobSnapshot
} from '../src/features/chat/types.js';
import { chatApi } from '../src/shared/api/client.js';

function makeRuntime(overrides: Partial<RuntimeInstallation> = {}): RuntimeInstallation {
  return {
    runtimeId: 'rt-codex',
    kind: 'codex',
    executablePath: '/opt/homebrew/bin/codex',
    version: 'v1.7.0',
    capabilities: {
      execution: { status: 'supported', reasonCode: 'oar-execution' }
    },
    registeredAt: '2026-12-10T00:00:00.000Z',
    ...overrides
  };
}

function makeUpdateInfo(overrides: Partial<RuntimeUpdateInfo> = {}): RuntimeUpdateInfo {
  return {
    runtimeId: 'rt-codex',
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
    checkedAt: '2026-12-14T00:00:00.000Z',
    ...overrides
  };
}

function makeAnalyticsSummary(
  overrides: Partial<RuntimeAnalyticsSummary> = {}
): RuntimeAnalyticsSummary {
  return {
    kind: 'all',
    days: 30,
    scope: 'all',
    providerFilter: null,
    windowStart: '2026-11-15',
    windowEnd: '2026-12-14',
    computedAt: '2026-12-14T00:00:00.000Z',
    stale: false,
    refreshing: false,
    availableProviders: [
      { providerId: 'deepseek', requests: 5, totalTokens: 500_000, costUsd: 0.42 },
      { providerId: 'anthropic', requests: 2, totalTokens: 20_000, costUsd: 11.92 }
    ],
    scopeTotals: {
      all: { sessions: 4, requests: 7, totalTokens: 520_000, costUsd: 12.34 },
      sidera: { sessions: 1, requests: 2, totalTokens: 20_000, costUsd: 11.92 },
      local: { sessions: 3, requests: 5, totalTokens: 500_000, costUsd: 0.42 }
    },
    totals: {
      sessions: 4,
      requests: 7,
      succeeded: 2,
      failed: 0,
      running: 0,
      inputTokens: 490_000,
      uncachedInputTokens: 40_000,
      cacheReadTokens: 450_000,
      cacheWriteTokens: 0,
      outputTokens: 30_000,
      reasoningTokens: 0,
      totalTokens: 520_000,
      cacheHitRate: 0.918,
      costUsd: 12.34,
      baseCostUsd: 15.84,
      cacheSavingsUsd: 3.5,
      pricedRequests: 7,
      unpricedRequests: 0
    },
    series: [
      {
        date: '2026-12-13',
        sessions: 2,
        requests: 4,
        inputTokens: 470_000,
        cacheReadTokens: 450_000,
        cacheWriteTokens: 0,
        outputTokens: 20_000,
        totalTokens: 490_000,
        costUsd: 0.4,
        byModel: [
          {
            modelKey: 'deepseek/deepseek-chat',
            providerId: 'deepseek',
            modelId: 'deepseek-chat',
            requests: 4,
            totalTokens: 490_000,
            costUsd: 0.4
          }
        ]
      },
      {
        date: '2026-12-14',
        sessions: 2,
        requests: 3,
        inputTokens: 20_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 10_000,
        totalTokens: 30_000,
        costUsd: 11.94,
        byModel: [
          {
            modelKey: 'anthropic/claude-sonnet-4-5',
            providerId: 'anthropic',
            modelId: 'claude-sonnet-4-5',
            requests: 2,
            totalTokens: 20_000,
            costUsd: 11.92
          },
          {
            modelKey: 'deepseek/deepseek-chat',
            providerId: 'deepseek',
            modelId: 'deepseek-chat',
            requests: 1,
            totalTokens: 10_000,
            costUsd: 0.02
          }
        ]
      }
    ],
    byModel: [
      {
        modelKey: 'deepseek/deepseek-chat',
        providerId: 'deepseek',
        modelId: 'deepseek-chat',
        runtimeKinds: ['opencode'],
        sessions: 3,
        requests: 5,
        inputTokens: 480_000,
        cacheReadTokens: 450_000,
        cacheWriteTokens: 0,
        outputTokens: 20_000,
        totalTokens: 500_000,
        costUsd: 0.42,
        baseCostUsd: 3.92,
        cacheSavingsUsd: 3.5,
        priced: true
      },
      {
        modelKey: 'anthropic/claude-sonnet-4-5',
        providerId: 'anthropic',
        modelId: 'claude-sonnet-4-5',
        runtimeKinds: ['claude'],
        sessions: 1,
        requests: 2,
        inputTokens: 10_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 10_000,
        totalTokens: 20_000,
        costUsd: 11.92,
        baseCostUsd: 11.92,
        cacheSavingsUsd: 0,
        priced: true
      }
    ],
    byProvider: [
      {
        providerId: 'deepseek',
        sessions: 3,
        requests: 5,
        inputTokens: 480_000,
        cacheReadTokens: 450_000,
        cacheWriteTokens: 0,
        outputTokens: 20_000,
        totalTokens: 500_000,
        costUsd: 0.42
      },
      {
        providerId: 'anthropic',
        sessions: 1,
        requests: 2,
        inputTokens: 10_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 10_000,
        totalTokens: 20_000,
        costUsd: 11.92
      }
    ],
    byRuntimeKind: [
      { kind: 'opencode', sessions: 3, requests: 5, totalTokens: 500_000, costUsd: 0.42 },
      { kind: 'claude', sessions: 1, requests: 2, totalTokens: 20_000, costUsd: 11.92 }
    ],
    byRole: [],
    ...overrides
  };
}

describe('RUNTIME-HUB-V2 UI: selectVisibleBrandInstallations, Overview, Stacked Chart & Persistent Batch Updates', () => {
  beforeEach(() => {
    resetRuntimeHubStoreForTests();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    resetRuntimeHubStoreForTests();
  });

  it('silently hides unused non-preferred older installations while keeping active role-bound or preferred versions', () => {
    const latest = makeRuntime({
      runtimeId: 'rt-claude-new',
      kind: 'claude',
      executablePath: '/Users/dev/.local/share/claude/versions/2.1.346',
      version: '2.1.346'
    });
    const unusedOld = makeRuntime({
      runtimeId: 'rt-claude-old',
      kind: 'claude',
      executablePath: '/Users/dev/.local/share/claude/versions/2.1.322',
      version: '2.1.322'
    });

    // Neither preferred nor bound -> hidden
    const hiddenResult = selectVisibleBrandInstallations({
      installations: [latest, unusedOld],
      preferredRuntimeId: latest.runtimeId,
      configs: [],
      roles: []
    });
    expect(hiddenResult.visible.map((r) => r.runtimeId)).toEqual(['rt-claude-new']);
    expect(hiddenResult.hidden.map((r) => r.runtimeId)).toEqual(['rt-claude-old']);

    // Bound to an active Role -> visible
    const cfgOld: RuntimeConfigSummary = {
      runtimeConfigId: 'rc-old',
      name: 'Legacy Claude Config',
      runtimeId: unusedOld.runtimeId,
      revision: 1,
      archived: false,
      runnable: true,
      missing: [],
      updatedAt: '2026-12-10T00:00:00.000Z'
    };
    const activeRole: RoleSummary = {
      roleId: 'role-1',
      name: 'Reviewer',
      runtimeConfigId: cfgOld.runtimeConfigId,
      revision: 1,
      archived: false,
      updatedAt: '2026-12-10T00:00:00.000Z'
    };
    const boundResult = selectVisibleBrandInstallations({
      installations: [latest, unusedOld],
      preferredRuntimeId: latest.runtimeId,
      configs: [cfgOld],
      roles: [activeRole]
    });
    expect(boundResult.visible.map((r) => r.runtimeId)).toEqual(['rt-claude-new', 'rt-claude-old']);
    expect(boundResult.hidden).toHaveLength(0);

    // Archived role does NOT keep unused older installation visible
    const archivedRoleResult = selectVisibleBrandInstallations({
      installations: [latest, unusedOld],
      preferredRuntimeId: latest.runtimeId,
      configs: [cfgOld],
      roles: [{ ...activeRole, archived: true }]
    });
    expect(archivedRoleResult.visible.map((r) => r.runtimeId)).toEqual(['rt-claude-new']);

    // Explicitly pinned as preferred -> visible alongside highest SemVer
    const pinnedOldResult = selectVisibleBrandInstallations({
      installations: [unusedOld, latest],
      preferredRuntimeId: unusedOld.runtimeId,
      configs: [],
      roles: []
    });
    expect(pinnedOldResult.visible.map((r) => r.runtimeId)).toEqual(['rt-claude-old', 'rt-claude-new']);
  });

  it('defaults /runtimes to All Runtimes Overview with Magpie CostSplit KPIs, scope/provider filters, and multi-model stacked bars', async () => {
    const claudeNew = makeRuntime({
      runtimeId: 'rt-claude-new',
      kind: 'claude',
      executablePath: '/opt/claude/2.1.346',
      version: '2.1.346'
    });
    const claudeOldUnused = makeRuntime({
      runtimeId: 'rt-claude-old',
      kind: 'claude',
      executablePath: '/opt/claude/2.1.322',
      version: '2.1.322'
    });
    const codex = makeRuntime({
      runtimeId: 'rt-codex',
      kind: 'codex',
      executablePath: '/opt/homebrew/bin/codex',
      version: '1.7.0'
    });

    const analyticsSpy = vi
      .spyOn(chatApi, 'getRuntimeAnalytics')
      .mockImplementation(async (params) => {
        if (params.scope === 'sidera') {
          return makeAnalyticsSummary({
            scope: 'sidera',
            totals: {
              ...makeAnalyticsSummary().totals,
              sessions: 1,
              requests: 2,
              totalTokens: 20_000,
              costUsd: 11.92
            }
          });
        }
        if (params.provider === 'deepseek') {
          return makeAnalyticsSummary({
            providerFilter: 'deepseek',
            totals: {
              ...makeAnalyticsSummary().totals,
              sessions: 3,
              requests: 5,
              totalTokens: 500_000,
              costUsd: 0.42
            }
          });
        }
        return makeAnalyticsSummary({ kind: params.kind ?? 'all' });
      });

    vi.spyOn(chatApi, 'listRuntimeUpdates').mockResolvedValue({
      items: {
        'rt-claude-new': makeUpdateInfo({
          runtimeId: 'rt-claude-new',
          kind: 'claude',
          installedVersion: '2.1.346',
          latestVersion: '2.1.350',
          strategy: 'native_cli',
          strategyLabel: 'Claude 官方自更新'
        }),
        'rt-claude-old': makeUpdateInfo({
          runtimeId: 'rt-claude-old',
          kind: 'claude',
          installedVersion: '2.1.322',
          latestVersion: '2.1.350',
          strategy: 'native_cli',
          strategyLabel: 'Claude 官方自更新'
        }),
        'rt-codex': makeUpdateInfo({
          runtimeId: 'rt-codex',
          kind: 'codex',
          installedVersion: '1.7.0',
          latestVersion: '1.10.0'
        })
      },
      jobs: {},
      checkedAt: '2026-12-14T00:00:00.000Z',
      cached: true
    });

    const batchSpy = vi.spyOn(chatApi, 'startBatchRuntimeUpdates').mockResolvedValue({
      jobs: [
        {
          jobId: 'job-claude',
          runtimeId: 'rt-claude-new',
          kind: 'claude',
          status: 'running',
          strategy: 'native_cli',
          strategyLabel: 'Claude 官方自更新',
          lockKey: 'native_cli:claude',
          previousVersion: '2.1.346',
          targetVersion: '2.1.350',
          currentVersion: null,
          updatedRuntimeId: null,
          updated: false,
          displayCommand: 'claude update',
          outputSummary: '',
          errorCode: null,
          errorMessage: null,
          preferenceMigrated: false,
          migratedRuntimeConfigIds: [],
          queuedAt: '2026-12-14T00:01:00.000Z',
          startedAt: '2026-12-14T00:01:00.000Z',
          finishedAt: null,
          durationMs: null
        },
        {
          jobId: 'job-codex',
          runtimeId: 'rt-codex',
          kind: 'codex',
          status: 'queued',
          strategy: 'npm_global',
          strategyLabel: 'npm 全局包',
          lockKey: 'npm_global',
          previousVersion: '1.7.0',
          targetVersion: '1.10.0',
          currentVersion: null,
          updatedRuntimeId: null,
          updated: false,
          displayCommand: 'npm install -g @openai/codex@1.10.0',
          outputSummary: '',
          errorCode: null,
          errorMessage: null,
          preferenceMigrated: false,
          migratedRuntimeConfigIds: [],
          queuedAt: '2026-12-14T00:01:01.000Z',
          startedAt: null,
          finishedAt: null,
          durationMs: null
        }
      ]
    });

    render(
      <RuntimesPage
        runtimes={[claudeNew, claudeOldUnused, codex]}
        configs={[]}
        roles={[]}
        loading={false}
        error={null}
        onRetry={vi.fn()}
        onOpenRuntime={vi.fn()}
        onChanged={vi.fn()}
      />
    );

    // Defaults to All Runtimes Overview
    const overviewBtn = screen.getByRole('button', { name: /全部运行时汇总/ });
    expect(overviewBtn).toHaveAttribute('aria-current', 'true');

    // Cross-runtime Magpie CostSplit KPIs & stacked model bars render
    await waitFor(() => {
      expect(screen.getByText('$12.34')).toBeInTheDocument();
    });
    expect(screen.getByText('4 会话 · 7 次')).toBeInTheDocument();
    expect(screen.getByText(/缓存节省 \$3\.50/)).toBeInTheDocument();
    expect(analyticsSpy).toHaveBeenCalledWith(
      expect.objectContaining({ days: 30, scope: 'all', kind: 'all', refresh: false }),
      expect.any(AbortSignal)
    );

    // Unused older Claude 2.1.322 is silently hidden -> rail does NOT show "2 个版本"
    const brandList = screen.getByRole('list', { name: '已安装运行时品牌' });
    expect(within(brandList).queryByText('2 个版本')).not.toBeInTheDocument();

    // Multi-model stacked bar segments exist; switching metric from Token to Cost changes bar height dominance
    const day13Stack = document.querySelector('[data-bucket-date="2026-12-13"]') as HTMLElement;
    const day14Stack = document.querySelector('[data-bucket-date="2026-12-14"]') as HTMLElement;
    expect(day13Stack).not.toBeNull();
    expect(day14Stack).not.toBeNull();
    expect(Number(day13Stack.dataset.heightPct)).toBeCloseTo(100, 1);
    expect(day14Stack.querySelectorAll('[data-model-key]').length).toBe(2);

    fireEvent.click(screen.getByRole('button', { name: '费用 ($)' }));
    await waitFor(() => {
      const updatedDay14 = document.querySelector('[data-bucket-date="2026-12-14"]') as HTMLElement;
      expect(Number(updatedDay14.dataset.heightPct)).toBeCloseTo(100, 1);
    });

    // Hover/click a bar renders daily breakdown detail panel
    fireEvent.click(day14Stack.parentElement!);
    expect(screen.getByLabelText('区间用量明细')).toHaveTextContent('anthropic / claude-sonnet-4-5');

    // Scope switching & provider filter forward exact parameters
    fireEvent.click(screen.getByRole('button', { name: /仅 SIDERA/ }));
    await waitFor(() => {
      expect(analyticsSpy).toHaveBeenCalledWith(
        expect.objectContaining({ scope: 'sidera', kind: 'all' }),
        expect.any(AbortSignal)
      );
      expect(screen.getByText('1 会话 · 2 次')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /deepseek/i }));
    await waitFor(() => {
      expect(analyticsSpy).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'deepseek', kind: 'all' }),
        expect.any(AbortSignal)
      );
    });

    // Batch update button excludes hidden rt-claude-old and triggers batch endpoint with only visible 2 IDs
    const rail = screen.getByLabelText('本机运行时品牌列表');
    const railBatchBtn = within(rail).getByRole('button', { name: '全部更新 (2)' });
    fireEvent.click(railBatchBtn);

    await waitFor(() => {
      expect(batchSpy).toHaveBeenCalledTimes(1);
    });
    expect(batchSpy.mock.calls[0]?.[0]?.runtimeIds).toEqual(
      expect.arrayContaining(['rt-claude-new', 'rt-codex'])
    );
    expect(batchSpy.mock.calls[0]?.[0]?.runtimeIds).not.toContain('rt-claude-old');

    // Live running & queued job states appear in Overview queue and rail badges
    await waitFor(() => {
      const queueRegion = screen.getByLabelText('后台更新任务');
      expect(within(queueRegion).getByText('正在更新…')).toBeInTheDocument();
      expect(within(queueRegion).getByText('排队中…')).toBeInTheDocument();
    });
  });

  it('persists live updating progress and completion receipt across route unmount/remount via runtimeHubStore', async () => {
    const codex = makeRuntime({
      runtimeId: 'rt-codex',
      kind: 'codex',
      version: '1.7.0'
    });

    vi.spyOn(chatApi, 'getRuntimeAnalytics').mockResolvedValue(
      makeAnalyticsSummary({ kind: 'codex' })
    );

    let currentJobs: Record<string, RuntimeUpdateJobSnapshot> = {};
    vi.spyOn(chatApi, 'listRuntimeUpdates').mockImplementation(async () => ({
      items: { 'rt-codex': makeUpdateInfo() },
      jobs: currentJobs,
      checkedAt: '2026-12-14T00:00:00.000Z',
      cached: true
    }));

    let resolveUpdate!: (res: RuntimeUpdateExecutionResult) => void;
    const updatePromise = new Promise<RuntimeUpdateExecutionResult>((resolve) => {
      resolveUpdate = resolve;
    });
    vi.spyOn(chatApi, 'applyRuntimeUpdate').mockReturnValue(updatePromise);

    const onChanged = vi.fn();

    // 1. Mount /runtimes, click Codex brand, trigger one-click update
    const firstRender = render(
      <RuntimesPage
        runtimes={[codex]}
        configs={[]}
        roles={[]}
        loading={false}
        error={null}
        onRetry={vi.fn()}
        onOpenRuntime={vi.fn()}
        onChanged={onChanged}
      />
    );

    const brandList = screen.getByRole('list', { name: '已安装运行时品牌' });
    fireEvent.click(within(brandList).getByRole('button', { name: /Codex CLI/ }));

    const updateBtn = await screen.findByRole('button', { name: '一键更新至 v1.10.0' });
    fireEvent.click(updateBtn);

    expect(await screen.findByRole('button', { name: '正在更新…' })).toBeDisabled();

    // 2. Simulate navigating away to /chats (unmount RuntimesPage completely)
    firstRender.unmount();

    // 3. Navigate back to /runtimes while update is STILL in flight
    const secondRender = render(
      <RuntimesPage
        runtimes={[codex]}
        configs={[]}
        roles={[]}
        loading={false}
        error={null}
        onRetry={vi.fn()}
        onOpenRuntime={vi.fn()}
        onChanged={onChanged}
      />
    );

    // Rail immediately reflects in-flight updating badge
    const railAfterReturn = screen.getByRole('list', { name: '已安装运行时品牌' });
    expect(within(railAfterReturn).getByText('正在更新…')).toBeInTheDocument();

    // Clicking Codex shows live in-flight button & background progress banner
    fireEvent.click(within(railAfterReturn).getByRole('button', { name: /Codex CLI/ }));
    expect(screen.getByRole('button', { name: '正在更新…' })).toBeDisabled();
    expect(screen.getByText(/切换页面不会中断升级进度/)).toBeInTheDocument();

    // 4. Resolve the update while user navigates away AGAIN, then return and verify receipt + logs survive!
    secondRender.unmount();

    const upgradedRuntime: RuntimeInstallation = {
      ...codex,
      version: '1.10.0'
    };
    currentJobs = {
      'rt-codex': {
        jobId: 'job-done',
        runtimeId: 'rt-codex',
        kind: 'codex',
        status: 'succeeded',
        strategy: 'npm_global',
        strategyLabel: 'npm 全局包',
        lockKey: 'npm_global',
        previousVersion: '1.7.0',
        targetVersion: '1.10.0',
        currentVersion: '1.10.0',
        updatedRuntimeId: 'rt-codex',
        updated: true,
        displayCommand: 'npm install -g @openai/codex@1.10.0',
        outputSummary: '+ @openai/codex@1.10.0',
        errorCode: null,
        errorMessage: null,
        preferenceMigrated: false,
        migratedRuntimeConfigIds: [],
        queuedAt: '2026-12-14T00:00:00.000Z',
        startedAt: '2026-12-14T00:00:01.000Z',
        finishedAt: '2026-12-14T00:00:05.000Z',
        durationMs: 4000
      }
    };

    resolveUpdate({
      runtimeId: 'rt-codex',
      updatedRuntimeId: 'rt-codex',
      previousVersion: '1.7.0',
      currentVersion: '1.10.0',
      latestVersion: '1.10.0',
      updated: true,
      status: 'up_to_date',
      strategy: 'npm_global',
      strategyLabel: 'npm 全局包',
      displayCommand: 'npm install -g @openai/codex@1.10.0',
      outputSummary: '+ @openai/codex@1.10.0',
      durationMs: 4000,
      installation: upgradedRuntime,
      preferenceMigrated: false,
      migratedRuntimeConfigIds: []
    });

    // Allow background promise in runtimeHubStore to settle while page is unmounted
    await Promise.resolve();
    await Promise.resolve();

    // 5. Remount /runtimes and inspect Codex -> deferred onChanged fires, receipt & logs survive
    render(
      <RuntimesPage
        runtimes={[upgradedRuntime]}
        configs={[]}
        roles={[]}
        loading={false}
        error={null}
        onRetry={vi.fn()}
        onOpenRuntime={vi.fn()}
        onChanged={onChanged}
      />
    );

    await waitFor(() => {
      expect(onChanged).toHaveBeenCalled();
    });

    const railFinal = screen.getByRole('list', { name: '已安装运行时品牌' });
    fireEvent.click(within(railFinal).getByRole('button', { name: /Codex CLI/ }));

    expect(await screen.findByText(/已从 v1\.7\.0 更新至 v1\.10\.0/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '查看更新日志' }));
    expect(screen.getByText('+ @openai/codex@1.10.0')).toBeInTheDocument();
  });
});
