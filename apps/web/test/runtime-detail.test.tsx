// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  RuntimeAnalyticsSummary,
  RuntimeInstallation
} from '../src/features/chat/types.js';
import { resetRuntimeHubStoreForTests } from '../src/features/runtimes/runtimeHubStore.js';

const api = vi.hoisted(() => ({
  getRuntime: vi.fn(),
  getRuntimeAnalytics: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      getRuntime: api.getRuntime,
      getRuntimeAnalytics: api.getRuntimeAnalytics
    }
  };
});

const { RuntimeDetailPage } = await import('../src/features/runtimes/RuntimeDetailPage.js');

const runtime: RuntimeInstallation = {
  runtimeId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  kind: 'opencode',
  executablePath: '/usr/local/bin/opencode',
  version: 'v2.2.7',
  capabilities: {
    version: { status: 'supported', reasonCode: 'version-probed', constraints: {} },
    metadata: { status: 'supported', reasonCode: 'w04a', constraints: {} },
    session: { status: 'supported', reasonCode: 'w04a', constraints: {} },
    move: { status: 'supported', reasonCode: 'w04a', constraints: {} },
    execution: { status: 'unconfirmed', reasonCode: 'w04b-pending', constraints: {} },
    approvals: { status: 'unconfirmed', reasonCode: 'w04b-pending', constraints: {} }
  },
  registeredAt: '2026-11-18T00:00:00.000Z'
};

const usage: RuntimeAnalyticsSummary = {
  kind: runtime.kind,
  days: 30,
  scope: 'all',
  providerFilter: null,
  windowStart: '2026-11-01',
  windowEnd: '2026-12-01',
  computedAt: '2026-12-01T00:00:00.000Z',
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

beforeEach(() => {
  resetRuntimeHubStoreForTests();
  api.getRuntime.mockResolvedValue(runtime);
  api.getRuntimeAnalytics.mockResolvedValue(usage);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  resetRuntimeHubStoreForTests();
});

describe('runtime detail information boundary', () => {
  it('hides raw path and capabilities inside default-collapsed diagnostics and shows real usage without internal ids or fake dollar cost', async () => {
    render(
      <RuntimeDetailPage
        runtimeId={runtime.runtimeId}
        configs={[]}
        credentials={[]}
        onBack={() => undefined}
        onOpenRuntimeConfig={() => undefined}
        onObjectTitle={() => undefined}
      />
    );
    expect(await screen.findByRole('heading', { name: /OpenCode · v2\.2\.7/ })).toBeVisible();
    // Default usage tab: raw executablePath & ModelInspectionCard are absent
    expect(screen.queryByText('/usr/local/bin/opencode')).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText('/absolute/project/path')).not.toBeInTheDocument();

    await waitFor(() => expect(screen.getByText('— / 未报告')).toBeVisible());
    expect(screen.getByText('近 30 天暂无用量记录')).toBeVisible();
    expect(screen.getByText('$0.00')).toBeVisible();

    // Diagnostics tab renders path and capabilities directly.
    fireEvent.click(screen.getByRole('tab', { name: /诊断与能力/ }));
    expect(screen.getByText('/usr/local/bin/opencode')).toBeVisible();
    expect(screen.getByText('版本探测')).toBeVisible();
    expect(screen.getByText('元数据')).toBeVisible();
    expect(screen.getByText('目录切换')).toBeVisible();
    expect(screen.getByText('执行')).toBeVisible();
    expect(screen.getByText('审批')).toBeVisible();
    expect(screen.getByText('版本已探测')).toBeVisible();
    expect(screen.getAllByText('待完成核验')).toHaveLength(2);
    expect(screen.queryByText('version-probed')).not.toBeInTheDocument();
    expect(screen.queryByText('w04a')).not.toBeInTheDocument();
    expect(screen.queryByText('w04b-pending')).not.toBeInTheDocument();
    expect(screen.queryByText(runtime.runtimeId)).not.toBeInTheDocument();
  });
});
