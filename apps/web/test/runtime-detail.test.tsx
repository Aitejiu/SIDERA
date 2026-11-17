// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RuntimeInstallation } from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  getRuntime: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: { ...actual.chatApi, getRuntime: api.getRuntime }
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

beforeEach(() => {
  api.getRuntime.mockResolvedValue(runtime);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('runtime detail information boundary', () => {
  it('shows readable capability and missing runtime facts without internal ids or raw constraint JSON', async () => {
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
    expect(await screen.findByRole('heading', { name: /opencode · v2\.2\.7/ })).toBeVisible();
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
    await waitFor(() => expect(screen.getByText('健康/在线')).toBeVisible());
    expect(screen.getByText('实际负载')).toBeVisible();
    expect(screen.getByText('费用')).toBeVisible();
  });
});
