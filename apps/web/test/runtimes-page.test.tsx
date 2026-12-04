// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import type { ComponentProps } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  RuntimeInstallation,
  RuntimeUsageSummaryWithRoles
} from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  runtimeKindUsage: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: { ...actual.chatApi, runtimeKindUsage: api.runtimeKindUsage }
  };
});

const { RuntimesPage } = await import('../src/features/runtimes/RuntimesPage.js');

const runtime: RuntimeInstallation = {
  runtimeId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  kind: 'opencode',
  executablePath: '/usr/local/bin/opencode',
  version: 'v2.2.7',
  capabilities: {
    model_metadata: { status: 'supported', reasonCode: 'native_metadata', constraints: {} }
  },
  registeredAt: '2026-11-18T00:00:00.000Z'
};

const emptyUsage: RuntimeUsageSummaryWithRoles = {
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

function renderPage(overrides: Partial<ComponentProps<typeof RuntimesPage>> = {}) {
  return render(
    <RuntimesPage
      runtimes={[runtime]}
      configs={[]}
      loading={false}
      error={null}
      onRetry={() => undefined}
      onSyncRuntimes={() => undefined}
      onOpenRuntime={() => undefined}
      onChanged={() => undefined}
      {...overrides}
    />
  );
}

beforeEach(() => {
  api.runtimeKindUsage.mockResolvedValue(emptyUsage);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('runtimes studio empty state, manual registration and honest zero-usage state', () => {
  it('shows install guide, sync action and manual absolute-path registration when runtimes list is empty', () => {
    const onSync = vi.fn();
    renderPage({
      runtimes: [],
      onSyncRuntimes: onSync
    });
    expect(screen.getByText('暂未检测到本机 CLI 运行时')).toBeVisible();
    expect(screen.getByText('还没有可用的本机运行时')).toBeVisible();
    expect(screen.getByRole('link', { name: /OpenCode/ })).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: '同步本机 CLI' }));
    expect(onSync).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '手动登记路径' }));
    expect(screen.getByRole('dialog')).toBeVisible();
    expect(screen.getByPlaceholderText(/\/usr\/local\/bin\/opencode/)).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('surfaces sync errors with an explicit retry button and triggers sync from rail refresh button', () => {
    const onSync = vi.fn();
    renderPage({
      syncError: '同步失败',
      onSyncRuntimes: onSync
    });
    expect(screen.getByText(/同步失败/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '重新同步' }));
    expect(onSync).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '同步本机运行时' }));
    expect(onSync).toHaveBeenCalledTimes(2);
  });

  it('renders brand-grouped left rail without raw path table and shows honest zero-usage state with no fake dollar costs', async () => {
    renderPage();
    expect(screen.getByText('本机 CLI 品牌')).toBeVisible();
    expect(screen.queryByRole('region', { name: '发现的本机运行时' })).not.toBeInTheDocument();
    expect(screen.queryByText('/usr/local/bin/opencode')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('— / 未报告')).toBeVisible());
    expect(screen.getByText('近 30 天暂无用量记录')).toBeVisible();
    expect(document.body.textContent).not.toMatch(/\$\d/);
  });
});
