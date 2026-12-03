// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  MemoryConnectionSummary,
  ResourceSummary,
  RoleSummary
} from '../src/features/chat/types.js';
import { clearAllDrafts } from '../src/app/objectDrafts.js';

const api = vi.hoisted(() => ({
  listChats: vi.fn(),
  listRoles: vi.fn(),
  listRuntimeConfigs: vi.fn(),
  listRuntimes: vi.fn(),
  listCredentials: vi.fn(),
  listResources: vi.fn(),
  listMemoryConnections: vi.fn(),
  createMemoryConnection: vi.fn(),
  getRole: vi.fn(),
  getResource: vi.fn(),
  updateRole: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return { ...actual, chatApi: { ...actual.chatApi, ...api } };
});

const { App } = await import('../src/App.js');

const now = '2026-11-18T00:00:00.000Z';
const roleId = '11111111-1111-4111-8111-111111111111';
const createdId = '22222222-2222-4222-8222-222222222222';
const role: RoleSummary = {
  roleId,
  name: 'Memory journey role',
  description: '',
  instructions: '',
  revision: 1,
  createdAt: now,
  updatedAt: now,
  archived: false,
  resources: [],
  missing: [],
  runnable: true
};
const summary: MemoryConnectionSummary = {
  connectionId: createdId,
  resourceRef: { resourceId: createdId, revision: 1 },
  name: 'Created memory',
  description: 'created in the same SPA',
  ownership: { kind: 'shared' },
  archived: false,
  engine: { name: 'server-memory', version: '2.1.1', transport: 'stdio' },
  location: {
    scope: 'product-data',
    relativeDirectory: `memory-connections/${createdId}`,
    fileName: 'memory.jsonl'
  },
  status: 'ready',
  missing: []
};
const resource: ResourceSummary = {
  resourceId: createdId,
  kind: 'mcp',
  name: 'Created memory',
  description: 'created in the same SPA',
  revision: 1,
  createdAt: now,
  updatedAt: now,
  archived: false,
  ownership: { kind: 'shared' },
  configuration: { workbenchPreset: 'memory-connection-v1' },
  package: {
    format: 'workbench-mcp-v1',
    transport: 'stdio',
    enabled: true,
    digest: 'sha256:created-memory',
    credentialIds: []
  },
  missing: [],
  runnable: true
};
let resolveInitialResources: (value: readonly ResourceSummary[]) => void = () => undefined;
let resolveCreatedResources: (value: readonly ResourceSummary[]) => void = () => undefined;
const updatedRole: RoleSummary = {
  ...role,
  revision: 2,
  resources: [{ resourceId: createdId, revision: 1 }]
};

beforeEach(() => {
  clearAllDrafts();
  window.history.replaceState({}, '', '/connections?view=memory');
  window.sessionStorage.clear();
  api.listChats.mockResolvedValue([]);
  api.listRoles.mockResolvedValue([role]);
  api.listRuntimeConfigs.mockResolvedValue([]);
  api.listRuntimes.mockResolvedValue([]);
  api.listCredentials.mockResolvedValue([]);
  api.listResources.mockImplementationOnce(
    () => new Promise((done) => { resolveInitialResources = done; })
  );
  api.listResources.mockImplementationOnce(
    () => new Promise((done) => { resolveCreatedResources = done; })
  );
  api.listResources.mockResolvedValue([resource]);
  api.listMemoryConnections.mockResolvedValueOnce([]);
  api.listMemoryConnections.mockResolvedValue([summary]);
  api.createMemoryConnection.mockResolvedValue(summary);
  api.getRole.mockResolvedValue(role);
  api.getResource.mockResolvedValue(resource);
  api.updateRole.mockResolvedValue(updatedRole);
});

afterEach(() => {
  cleanup();
  clearAllDrafts();
  window.sessionStorage.clear();
  window.history.replaceState({}, '', '/');
  vi.clearAllMocks();
});

describe('memory creation to role binding journey', () => {
  it('refreshes the resources catalog after creation and only binds through an explicit role PATCH', async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('heading', { name: '连接与凭据', exact: true });
    await user.click(document.querySelector<HTMLElement>('[data-memory-action="create"]')!);
    await user.type(screen.getByLabelText('名称'), 'Created memory');
    await user.click(screen.getByRole('button', { name: '创建连接' }));
    expect(await screen.findByText('Created memory')).toBeVisible();
    await waitFor(() => expect(api.listResources.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(api.updateRole).not.toHaveBeenCalled();
    resolveCreatedResources([resource]);

    window.history.pushState({}, '', `/roles/${roleId}?view=capabilities`);
    window.dispatchEvent(new PopStateEvent('popstate'));
    await screen.findByRole('heading', { name: 'Memory journey role' });
    await user.click(screen.getByRole('button', { name: /记忆/ }));
    await screen.findByRole('heading', { name: '记忆绑定' });
    const select = await screen.findByRole('combobox', { name: '添加记忆候选' });
    await waitFor(() => expect(select).toHaveTextContent('Created memory'));
    resolveInitialResources([]);
    await new Promise((done) => setTimeout(done, 20));
    expect(select).toHaveTextContent('Created memory');
    expect(api.updateRole).not.toHaveBeenCalled();
    await user.selectOptions(select, createdId);
    await user.click(screen.getByRole('button', { name: '添加绑定' }));
    expect(api.updateRole).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '保存资源绑定' }));
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(1));
    expect(api.updateRole.mock.calls[0]?.[2]).toEqual({
      resources: [{ resourceId: createdId, revision: 1 }]
    });
  });
});
