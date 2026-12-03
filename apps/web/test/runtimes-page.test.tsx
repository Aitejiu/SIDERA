// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import type { ComponentProps } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  RuntimeDiscoveryResult,
  RuntimeInstallation,
  RuntimeUsageSummaryWithRoles
} from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  runtimeUsage: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: { ...actual.chatApi, runtimeUsage: api.runtimeUsage }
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

const discovery: RuntimeDiscoveryResult = {
  observedAt: '2026-11-21T00:00:00.000Z',
  status: 'complete',
  candidates: [
    {
      kind: 'opencode',
      executablePath: '/opt/homebrew/bin/opencode',
      observedPath: '/opt/homebrew/bin/opencode',
      source: 'path',
      version: null,
      adapter: { status: 'available', reasonCode: 'opencode_adapter' }
    },
    {
      kind: 'codex',
      executablePath: '/Applications/ChatGPT.app/Contents/Resources/codex',
      observedPath: '/Applications/ChatGPT.app/Contents/Resources/codex',
      source: 'mac_app_bundle',
      version: null,
      adapter: { status: 'not_implemented', reasonCode: 'adapter_not_implemented' }
    }
  ]
};

function renderPage(overrides: Partial<ComponentProps<typeof RuntimesPage>> = {}) {
  return render(
    <RuntimesPage
      runtimes={[runtime]}
      configs={[]}
      loading={false}
      error={null}
      discovery={discovery}
      discoveryLoading={false}
      discoveryError={null}
      onRetry={() => undefined}
      onRefreshDiscovery={() => undefined}
      onOpenRuntime={() => undefined}
      onChanged={() => undefined}
      {...overrides}
    />
  );
}

beforeEach(() => {
  api.runtimeUsage.mockResolvedValue(emptyUsage);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('runtime discovery', () => {
  it('shows discovered kinds separately from adapter availability and registration', () => {
    renderPage({
      discovery: {
        ...discovery,
        candidates: [
          {
            ...discovery.candidates[0]!,
            linkedRuntimeId: runtime.runtimeId
          },
          discovery.candidates[1]!
        ]
      }
    });
    const section = screen.getByRole('region', { name: '发现的本机运行时' });
    expect(within(section).getByText('发现的本机运行时')).toBeVisible();
    expect(within(section).getByText('OpenCode')).toBeVisible();
    expect(within(section).getByText('Codex CLI')).toBeVisible();
    expect(within(section).getByRole('button', { name: '已登记 · 打开' })).toBeVisible();
    expect(within(section).getByRole('button', { name: '暂不支持执行' })).toBeDisabled();
    expect(within(section).getByText('/opt/homebrew/bin/opencode')).toBeVisible();
  });

  it('opens an explicit registration dialog for an eligible candidate only', () => {
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: '登记此安装' }));
    expect(screen.getByRole('dialog')).toBeVisible();
    expect(screen.getByPlaceholderText(/\/usr\/local\/bin\/opencode/)).toHaveValue('/opt/homebrew/bin/opencode');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '暂不支持执行' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('keeps the manual absolute-path option when nothing is discovered', () => {
    renderPage({
      runtimes: [],
      discovery: {
        observedAt: '2026-11-21T00:00:00.000Z',
        status: 'complete',
        candidates: []
      }
    });
    expect(screen.getByText('未发现本机运行时')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '手动指定路径' }));
    expect(screen.getByRole('dialog')).toBeVisible();
    expect(screen.getByPlaceholderText(/\/usr\/local\/bin\/opencode/)).toHaveValue('');
  });

  it('shows official install guides only for a successful empty discovery', () => {
    const empty = renderPage({
      runtimes: [],
      discovery: { ...discovery, candidates: [] }
    });
    expect(screen.getByText('还没有可用的本机运行时')).toBeVisible();
    expect(screen.getByRole('link', { name: /OpenCode/ })).toBeVisible();
    empty.unmount();
    renderPage({
      runtimes: [],
      discovery: {
        ...discovery,
        status: 'error',
        candidates: [],
        reasonCode: 'login_shell_unavailable'
      }
    });
    expect(screen.queryByText('还没有可用的本机运行时')).not.toBeInTheDocument();
    expect(screen.getByText(/登录 Shell/)).toBeVisible();
  });

  it('surfaces partial discovery without hiding candidates and refreshes on demand', () => {
    const onRefresh = vi.fn();
    renderPage({
      discovery: {
        ...discovery,
        status: 'partial',
        reasonCode: 'login_shell_unavailable'
      },
      onRefreshDiscovery: onRefresh
    });
    const section = screen.getByRole('region', { name: '发现的本机运行时' });
    expect(within(section).getByText(/登录 Shell 路径补全失败/)).toBeVisible();
    expect(within(section).getByText('OpenCode')).toBeVisible();
    fireEvent.click(within(section).getByRole('button', { name: '刷新发现' }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('shows a discovery error with an explicit retry', () => {
    const onRefresh = vi.fn();
    renderPage({
      discovery: null,
      discoveryError: '发现失败',
      onRefreshDiscovery: onRefresh
    });
    expect(screen.getByText('发现失败')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '重新发现' }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });
});

describe('runtime split-pane studio and honest usage empty state', () => {
  it('renders machine-grouped left rail and real usage dashboard with honest zero-usage state and no fake dollar costs', async () => {
    renderPage({
      discovery: {
        observedAt: '2026-11-21T00:00:00.000Z',
        status: 'complete',
        candidates: []
      }
    });
    expect(screen.getByText('本机 (macOS)')).toBeVisible();
    await waitFor(() => expect(screen.getByText('— / 未报告')).toBeVisible());
    expect(screen.getByText('近 30 天暂无执行用量')).toBeVisible();
    expect(document.body.textContent).not.toMatch(/\$\d/);
  });
});
