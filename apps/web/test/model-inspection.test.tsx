// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RuntimeModelInspection } from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  inspectModel: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: { ...actual.chatApi, inspectModel: api.inspectModel }
  };
});

const { ModelInspectionCard } = await import('../src/features/config/ModelInspectionCard.js');

const observed: RuntimeModelInspection = {
  contractVersion: 'workbench.v1',
  runtimeId: '66666666-6666-4666-8666-666666666666',
  checkedAt: '2026-11-18T00:00:00.000Z',
  status: 'observed',
  providers: [
    {
      providerId: 'opencode-go',
      canonicalProviderId: 'opencode-go',
      name: 'Go',
      activation: 'enabled'
    }
  ],
  models: [
    {
      providerId: 'opencode-go',
      modelId: 'deepseek-v4.1-flash',
      name: 'DeepSeek',
      variants: ['max'],
      enabled: true,
      nativeStatus: 'active'
    }
  ],
  selection: {
    requestedModel: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
    status: 'matched'
  }
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('explicit model metadata inspection', () => {
  it('does not call the inspection endpoint on render or selection alone', async () => {
    const user = userEvent.setup();
    render(
      <ModelInspectionCard
        runtimeId="66666666-6666-4666-8666-666666666666"
        scopeId="77777777-7777-4777-8777-777777777777"
        credentials={[]}
        initialModel={{ providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' }}
      />
    );
    expect(api.inspectModel).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText('检查上下文目录'), '/tmp/opencode/project');
    expect(api.inspectModel).not.toHaveBeenCalled();
    api.inspectModel.mockResolvedValue(observed);
    await user.click(screen.getByRole('button', { name: '检查元数据' }));
    await waitFor(() =>
      expect(api.inspectModel).toHaveBeenCalledWith('66666666-6666-4666-8666-666666666666', {
        workspaceDirectory: '/tmp/opencode/project',
        scopeId: '77777777-7777-4777-8777-777777777777',
        providerId: 'opencode-go',
        modelId: 'deepseek-v4.1-flash',
        variant: 'max'
      })
    );
    expect(screen.getByText(/观察状态：已观察/)).toBeVisible();
    expect(screen.getByText(/元数据匹配（未验证认证\/推理）/)).toBeVisible();
  });

  it('shows every observed model/variant and marks missing canonical evidence without raw reason codes', async () => {
    const user = userEvent.setup();
    const models = Array.from({ length: 12 }, (_, index) => ({
      providerId: 'opencode-go',
      modelId: index === 11 ? 'twelfth-model' : `model-${index + 1}`,
      name: `模型 ${index + 1}`,
      variants: index === 11 ? ['low', 'max'] : ['max'],
      enabled: true,
      nativeStatus: 'active'
    }));
    api.inspectModel.mockResolvedValue({
      ...observed,
      providers: [
        {
          providerId: 'opencode-go',
          name: 'Fixture Go',
          activation: 'enabled'
        }
      ],
      models,
      selection: {
        requestedModel: { providerId: 'opencode-go', modelId: 'twelfth-model', variant: 'max' },
        status: 'mismatch',
        reasonCode: 'canonical_unverified'
      }
    });
    render(
      <ModelInspectionCard
        runtimeId="66666666-6666-4666-8666-666666666666"
        scopeId="77777777-7777-4777-8777-777777777777"
        credentials={[]}
      />
    );
    await user.type(screen.getByLabelText('检查上下文目录'), '/tmp/opencode/project');
    await user.click(screen.getByRole('button', { name: '检查元数据' }));
    expect(await screen.findByText('twelfth-model')).toBeVisible();
    expect(screen.getByText('canonical 未核验')).toBeVisible();
    expect(screen.getByText(/不匹配：Provider canonical 未核验/)).toBeVisible();
    expect(screen.queryByText(/canonical_unverified/)).not.toBeInTheDocument();
  });

  it('keeps a later model edit when an earlier inspection response arrives', async () => {
    const user = userEvent.setup();
    let resolveInspection: (value: RuntimeModelInspection) => void = () => undefined;
    api.inspectModel.mockImplementation(
      () => new Promise<RuntimeModelInspection>((resolve) => {
        resolveInspection = resolve;
      })
    );
    render(
      <ModelInspectionCard
        runtimeId="66666666-6666-4666-8666-666666666666"
        scopeId="77777777-7777-4777-8777-777777777777"
        credentials={[]}
        initialModel={{ providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' }}
      />
    );
    await user.type(screen.getByLabelText('检查上下文目录'), '/tmp/opencode/project');
    await user.click(screen.getByRole('button', { name: '检查元数据' }));
    const modelInput = screen.getByLabelText('Model');
    await user.clear(modelInput);
    await user.type(modelInput, 'newer-model-choice');
    await act(async () => {
      resolveInspection(observed);
    });
    expect(screen.getByLabelText('Model')).toHaveValue('newer-model-choice');
    expect(screen.queryByText(/元数据匹配（未验证认证\/推理）/)).not.toBeInTheDocument();
  });

  it('does not mix MCP-only credentials into model inspection candidates', async () => {
    render(
      <ModelInspectionCard
        runtimeId="66666666-6666-4666-8666-666666666666"
        scopeId="77777777-7777-4777-8777-777777777777"
        credentials={[
          {
            credentialId: '88888888-8888-4888-8888-888888888888',
            alias: 'model-key',
            usage: 'model-provider',
            source: 'linux_secret_service',
            status: 'active',
            version: 1,
            createdAt: '2026-11-18T00:00:00.000Z',
            updatedAt: '2026-11-18T00:00:00.000Z'
          },
          {
            credentialId: '99999999-9999-4999-8999-999999999999',
            alias: 'mcp-key',
            usage: 'mcp',
            source: 'linux_secret_service',
            status: 'active',
            version: 1,
            createdAt: '2026-11-18T00:00:00.000Z',
            updatedAt: '2026-11-18T00:00:00.000Z'
          }
        ]}
      />
    );
    const user = userEvent.setup();
    await user.click(screen.getByLabelText('凭据（可选）'));
    const candidates = await screen.findByRole('listbox', { name: '凭据（可选）' });
    expect(candidates).toHaveTextContent('model-key');
    expect(candidates).not.toHaveTextContent('mcp-key');
  });

  it('never sends a credentialId when the user has not selected a credential ref', async () => {
    const user = userEvent.setup();
    api.inspectModel.mockResolvedValue({ ...observed, providers: [], models: [], selection: undefined });
    render(
      <ModelInspectionCard
        runtimeId="66666666-6666-4666-8666-666666666666"
        scopeId="77777777-7777-4777-8777-777777777777"
        credentials={[
          {
            credentialId: '88888888-8888-4888-8888-888888888888',
            alias: 'active-key',
            source: 'linux_secret_service',
            status: 'active',
            version: 1,
            createdAt: '2026-11-18T00:00:00.000Z',
            updatedAt: '2026-11-18T00:00:00.000Z'
          }
        ]}
      />
    );
    await user.type(screen.getByLabelText('检查上下文目录'), '/tmp/opencode/project');
    await user.click(screen.getByRole('button', { name: '检查元数据' }));
    await waitFor(() => expect(api.inspectModel).toHaveBeenCalled());
    const payload = api.inspectModel.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(payload).not.toHaveProperty('credentialId');
    expect(payload).not.toHaveProperty('providerId');
    expect(payload).not.toHaveProperty('modelId');
  });
});
