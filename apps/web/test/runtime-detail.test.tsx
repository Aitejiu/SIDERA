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
    managed_permissions: {
      status: 'supported',
      reasonCode: 'native_permission',
      constraints: { internal: true }
    },
    mcp: {
      status: 'unsupported',
      reasonCode: 'not_wired',
      constraints: { reason: 'internal-note' }
    }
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
    expect(screen.getByText('受管权限')).toBeVisible();
    expect(screen.getByText('原生权限接口')).toBeVisible();
    expect(screen.getByText('尚未接入')).toBeVisible();
    expect(screen.queryByText('managed_permissions')).not.toBeInTheDocument();
    expect(screen.queryByText('native_permission')).not.toBeInTheDocument();
    expect(screen.queryByText(/internal-note/)).not.toBeInTheDocument();
    expect(screen.queryByText(runtime.runtimeId)).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('健康/在线')).toBeVisible());
    expect(screen.getByText('实际负载')).toBeVisible();
    expect(screen.getByText('费用')).toBeVisible();
  });
});
