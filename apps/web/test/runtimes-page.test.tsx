// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import type { ComponentProps } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  RuntimeDiscoveryResult,
  RuntimeInstallation
} from '../src/features/chat/types.js';
import { RuntimesPage } from '../src/features/runtimes/RuntimesPage.js';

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

afterEach(() => cleanup());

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
    expect(screen.getByText('发现的本机运行时')).toBeVisible();
    expect(screen.getByText('OpenCode')).toBeVisible();
    expect(screen.getByText('Codex CLI')).toBeVisible();
    expect(screen.getByRole('button', { name: '已登记 · 打开' })).toBeVisible();
    expect(screen.getByRole('button', { name: '暂不支持执行' })).toBeDisabled();
    expect(screen.getByText('/opt/homebrew/bin/opencode')).toBeVisible();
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
    expect(screen.getByText(/登录 Shell 路径补全失败/)).toBeVisible();
    expect(screen.getByText('OpenCode')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '刷新发现' }));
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

describe('runtime directory missing-value structure', () => {
  it('keeps independent health/load/cost slots instead of omitting them', () => {
    render(
      <RuntimesPage
        runtimes={[runtime]}
        configs={[]}
        loading={false}
        error={null}
        discovery={{
          observedAt: '2026-11-21T00:00:00.000Z',
          status: 'complete',
          candidates: []
        }}
        discoveryLoading={false}
        discoveryError={null}
        onRetry={() => undefined}
        onRefreshDiscovery={() => undefined}
        onOpenRuntime={() => undefined}
        onChanged={() => undefined}
      />
    );
    expect(screen.getByRole('columnheader', { name: '健康' })).toBeVisible();
    expect(screen.getByRole('columnheader', { name: '实际负载' })).toBeVisible();
    expect(screen.getByRole('columnheader', { name: '费用' })).toBeVisible();
    expect(screen.getAllByText('未提供').length).toBeGreaterThanOrEqual(3);
  });
});
