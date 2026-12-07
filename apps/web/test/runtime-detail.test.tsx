// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  RuntimeInstallation,
  RuntimeUsageSummaryWithRoles
} from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  getRuntime: vi.fn(),
  runtimeKindUsage: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      getRuntime: api.getRuntime,
      runtimeKindUsage: api.runtimeKindUsage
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

const usage: RuntimeUsageSummaryWithRoles = {
  contractVersion: 'workbench.v1',
  runtimeId: runtime.runtimeId,
  kind: runtime.kind,
  days: 30,
  windowStart: '2026-11-01T00:00:00.000Z',
  windowEnd: '2026-12-01T00:00:00.000Z',
  activeExecutions: 0,
  totals: {
    executions: 0,
    succeeded: 0,
    failed: 0,
    interrupted: 0,
    running: 0,
    successRate: null,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    cacheHitRate: null
  },
  daily: [],
  byScope: [],
  byModel: [],
  linkedRoles: []
};

beforeEach(() => {
  api.getRuntime.mockResolvedValue(runtime);
  api.runtimeKindUsage.mockResolvedValue(usage);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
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
    expect(document.body.textContent).not.toMatch(/\$\d/);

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
