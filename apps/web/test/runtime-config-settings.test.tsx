// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  CredentialSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from '../src/features/chat/types.js';
import { clearAllDrafts } from '../src/app/objectDrafts.js';

const api = vi.hoisted(() => ({
  getRuntimeConfig: vi.fn(),
  updateRuntimeConfig: vi.fn(),
  inspectModel: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      getRuntimeConfig: api.getRuntimeConfig,
      updateRuntimeConfig: api.updateRuntimeConfig,
      inspectModel: api.inspectModel
    }
  };
});

const { RuntimeConfigDetailPage } = await import('../src/features/runtimes/RuntimeConfigDetailPage.js');

const runtimeA: RuntimeInstallation = {
  runtimeId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  kind: 'opencode',
  executablePath: '/usr/local/bin/opencode',
  version: 'v2.2.7',
  capabilities: {},
  registeredAt: '2026-11-18T00:00:00.000Z'
};
const runtimeB: RuntimeInstallation = { ...runtimeA, runtimeId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' };
const credential: CredentialSummary = {
  credentialId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  alias: 'config-key',
  source: 'linux_secret_service',
  status: 'active',
  version: 1,
  createdAt: '2026-11-18T00:00:00.000Z',
  updatedAt: '2026-11-18T00:00:00.000Z'
};

function config(overrides: Partial<RuntimeConfigSummary> = {}): RuntimeConfigSummary {
  return {
    runtimeConfigId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    name: '样例运行配置',
    description: '',
    runtimeId: runtimeA.runtimeId,
    revision: 1,
    createdAt: '2026-11-18T00:00:00.000Z',
    updatedAt: '2026-11-18T00:00:00.000Z',
    archived: false,
    model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
    credentialIds: [credential.credentialId],
    missing: [],
    runnable: true,
    ...overrides
  };
}

function renderPage() {
  return render(
    <RuntimeConfigDetailPage
      runtimeConfigId="dddddddd-dddd-4ddd-8ddd-dddddddddddd"
      runtimes={[runtimeA, runtimeB]}
      credentials={[credential]}
      onBack={() => undefined}
      onOpenRuntime={() => undefined}
      onOpenConnection={() => undefined}
      onChanged={() => undefined}
      onObjectTitle={() => undefined}
    />
  );
}

afterEach(() => {
  cleanup();
  clearAllDrafts();
  vi.clearAllMocks();
});

beforeEach(() => {
  api.getRuntimeConfig.mockResolvedValue(config());
});

describe('runtime config null/omit semantics', () => {
  it('sends null to clear Runtime while omitting name, model and credentials', async () => {
    const user = userEvent.setup();
    api.updateRuntimeConfig.mockResolvedValue(config({ runtimeId: undefined, revision: 2 }));
    renderPage();
    const select = await screen.findByLabelText('运行配置 Runtime');
    await user.selectOptions(select, '');
    await user.click(screen.getByRole('button', { name: '保存运行配置' }));
    await waitFor(() =>
      expect(api.updateRuntimeConfig).toHaveBeenCalledWith(config().runtimeConfigId, 1, {
        runtimeId: null
      })
    );
    const patch = api.updateRuntimeConfig.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(patch).not.toHaveProperty('name');
    expect(patch).not.toHaveProperty('model');
    expect(patch).not.toHaveProperty('credentialIds');
  });

  it('sends null to clear a model override while keeping its credentials untouched', async () => {
    const user = userEvent.setup();
    api.updateRuntimeConfig.mockResolvedValue(config({ model: undefined, revision: 2 }));
    renderPage();
    await screen.findByLabelText('运行配置 Runtime');
    await user.click(screen.getByRole('checkbox', { name: '显式写入模型' }));
    await user.click(screen.getByRole('button', { name: '保存运行配置' }));
    await waitFor(() =>
      expect(api.updateRuntimeConfig).toHaveBeenCalledWith(config().runtimeConfigId, 1, {
        model: null
      })
    );
  });

  it('does not read model metadata when the page only loads and the user has not clicked', async () => {
    renderPage();
    await screen.findByLabelText('运行配置 Runtime');
    expect(api.inspectModel).not.toHaveBeenCalled();
  });
});
