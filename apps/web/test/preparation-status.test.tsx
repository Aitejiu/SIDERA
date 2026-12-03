// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PreparationResources, RoleSummary } from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  getPreparationResources: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: { ...actual.chatApi, getPreparationResources: api.getPreparationResources }
  };
});

const { PreparationStatusCard } = await import('../src/features/roles/resources/PreparationStatusCard.js');

const now = '2026-11-18T00:00:00.000Z';
const roleId = '11111111-1111-4111-8111-111111111111';
const otherRoleId = '22222222-2222-4222-8222-222222222222';
const skillId = '33333333-3333-4333-8333-333333333333';
const mcpId = '44444444-4444-4444-8444-444444444444';

const role: RoleSummary = {
  roleId,
  name: '快照角色',
  description: '',
  instructions: '',
  revision: 1,
  createdAt: now,
  updatedAt: now,
  archived: false,
  resources: [
    { resourceId: skillId, revision: 2 },
    { resourceId: mcpId, revision: 3 }
  ],
  missing: [],
  runnable: true
};

const result: PreparationResources = {
  preparationId: '55555555-5555-4555-8555-555555555555',
  runtimeId: '66666666-6666-4666-8666-666666666666',
  scopeId: roleId,
  snapshotHash: 'fixture-snapshot',
  status: 'unverified',
  verified: false,
  observedAt: now,
  resources: [
    {
      resourceId: skillId,
      revision: 2,
      kind: 'skill',
      name: '快照 Skill',
      nativeName: 'snapshot-skill',
      sourceDigest: 'sha256:snapshot-skill',
      status: 'available',
      observed: true,
      verified: true,
      observedAt: now
    },
    {
      resourceId: mcpId,
      revision: 1,
      kind: 'mcp',
      name: '快照 MCP',
      nativeName: 'snapshot-mcp',
      sourceDigest: 'sha256:snapshot-mcp',
      transport: 'stdio',
      enabled: false,
      status: 'not_reported',
      observed: false,
      verified: false,
      observedAt: now,
      reasonCode: 'preparation_resources_unconfirmed'
    }
  ]
};

beforeEach(() => {
  api.getPreparationResources.mockReset();
  api.getPreparationResources.mockResolvedValue(result);
  window.history.replaceState({}, '', `/roles/${roleId}?view=capabilities`);
});

afterEach(() => {
  cleanup();
  window.history.replaceState({}, '', '/');
  vi.clearAllMocks();
});

describe('existing preparation read-only status', () => {
  it('prefills a page deep link but still requires an explicit read action', () => {
    window.history.replaceState({}, '', `/roles/${roleId}?view=capabilities&preparation=${result.preparationId}`);
    render(<PreparationStatusCard role={role} />);
    expect(screen.getByLabelText('Preparation ID')).toHaveValue(result.preparationId);
    expect(api.getPreparationResources).not.toHaveBeenCalled();
  });

  it('does not query without an explicit preparation reference', () => {
    render(<PreparationStatusCard role={role} />);
    expect(screen.getByText('未观测：尚未提供已有的 preparation 引用。')).toBeVisible();
    expect(api.getPreparationResources).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /连接测试/ })).not.toBeInTheDocument();
  });

  it('reads once and distinguishes current and historical revisions and unverified states', async () => {
    const user = userEvent.setup();
    render(<PreparationStatusCard role={role} />);
    const input = screen.getByLabelText('Preparation ID');
    expect(input).toHaveValue('');
    await user.type(input, result.preparationId);
    expect(api.getPreparationResources).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '读取已有快照' }));
    await waitFor(() => expect(api.getPreparationResources).toHaveBeenCalledWith(result.preparationId));
    expect(screen.getByText('快照 Skill')).toBeVisible();
    expect(screen.getByText('当前绑定')).toBeVisible();
    expect(screen.getByText('历史修订（当前 R3）')).toBeVisible();
    expect(screen.getByText('not_reported')).toBeVisible();
    expect(screen.getByText(/stdio · disabled/)).toBeVisible();
    expect(screen.getByText('未观察 / 未核验')).toBeVisible();
    expect(screen.getByText('unverified')).toBeVisible();
  });

  it('rejects a preparation whose scope belongs to another role without showing its resources', async () => {
    const user = userEvent.setup();
    api.getPreparationResources.mockResolvedValue({ ...result, scopeId: otherRoleId });
    render(<PreparationStatusCard role={role} />);
    await user.type(screen.getByLabelText('Preparation ID'), result.preparationId);
    await user.click(screen.getByRole('button', { name: '读取已有快照' }));
    expect(await screen.findByText(/scope 不属于当前角色/)).toBeVisible();
    expect(screen.queryByText('快照 Skill')).not.toBeInTheDocument();
  });

  it('shows a read failure without inventing a snapshot', async () => {
    const user = userEvent.setup();
    api.getPreparationResources.mockRejectedValue(new Error('快照读取失败'));
    render(<PreparationStatusCard role={role} />);
    await user.type(screen.getByLabelText('Preparation ID'), result.preparationId);
    await user.click(screen.getByRole('button', { name: '读取已有快照' }));
    expect(await screen.findByText('快照读取失败')).toBeVisible();
    expect(screen.queryByText('快照 Skill')).not.toBeInTheDocument();
  });

  it('renders unobserved preparation timestamps safely using inspectedAt without Invalid Date', async () => {
    const user = userEvent.setup();
    api.getPreparationResources.mockResolvedValue({
      preparationId: result.preparationId,
      runtimeId: result.runtimeId,
      scopeId: result.scopeId,
      snapshotHash: result.snapshotHash,
      status: 'unverified',
      verified: false,
      inspectedAt: '2026-12-03T10:00:00.000Z',
      resources: [
        {
          resourceId: skillId,
          revision: 2,
          kind: 'skill',
          name: '快照 Skill',
          nativeName: 'snapshot-skill',
          sourceDigest: 'sha256:snapshot-skill',
          status: 'not_reported',
          observed: false,
          verified: false
        }
      ]
    });
    render(<PreparationStatusCard role={role} />);
    await user.type(screen.getByLabelText('Preparation ID'), result.preparationId);
    await user.click(screen.getByRole('button', { name: '读取已有快照' }));
    expect(await screen.findByText(/未观察（检查于/)).toBeVisible();
    expect(document.body.textContent).not.toContain('Invalid Date');
  });
});
