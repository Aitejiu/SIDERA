// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  MemoryConnectionSummary,
  RoleSummary
} from '../src/features/chat/types.js';
import { ApiError } from '../src/shared/api/client.js';

const api = vi.hoisted(() => ({
  listMemoryConnections: vi.fn(),
  createMemoryConnection: vi.fn(),
  archiveMemoryConnection: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return { ...actual, chatApi: { ...actual.chatApi, ...api } };
});

const { ConnectionsPage } = await import('../src/features/connections/ConnectionsPage.js');

const now = '2026-11-18T00:00:00.000Z';
const roleId = '11111111-1111-4111-8111-111111111111';
const connectionId = '22222222-2222-4222-8222-222222222222';
const archivedId = '33333333-3333-4333-8333-333333333333';
const role: RoleSummary = {
  roleId, name: '记忆角色', description: '', instructions: '', revision: 1,
  createdAt: now, updatedAt: now, archived: false,
  resources: [{ resourceId: connectionId, revision: 1 }], missing: [], runnable: true
};
function connection(overrides: Partial<MemoryConnectionSummary> = {}): MemoryConnectionSummary {
  return {
    connectionId,
    resourceRef: { resourceId: connectionId, revision: 1 },
    name: 'Local memory',
    description: 'Synthetic graph',
    ownership: { kind: 'shared' },
    archived: false,
    engine: { name: 'server-memory', version: '2.1.1', transport: 'stdio' },
    location: { scope: 'product-data', relativeDirectory: `memory-connections/${connectionId}`, fileName: 'memory.jsonl' },
    status: 'ready',
    missing: [],
    ...overrides
  };
}
function renderPage() {
  return render(
    <ConnectionsPage
      credentials={[]}
      configs={[]}
      loading={false}
      error={null}
      onRetry={() => undefined}
      onChanged={() => undefined}
      roles={[role]}
    />
  );
}
beforeEach(() => {
  window.history.replaceState({}, '', '/connections');
  api.listMemoryConnections.mockReset();
  api.createMemoryConnection.mockReset();
  api.archiveMemoryConnection.mockReset();
  api.listMemoryConnections.mockResolvedValue([connection()]);
});
afterEach(() => {
  cleanup();
  window.history.replaceState({}, '', '/');
  vi.clearAllMocks();
});

describe('memory connection Web surface', () => {
  it('shows a real memory list/tab, relative location, status and role binding without credentials', async () => {
    const user = userEvent.setup();
    renderPage();
    expect(screen.getByRole('button', { name: '凭据' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByRole('button', { name: '记忆连接' }));
    expect(await screen.findByText('Local memory')).toBeVisible();
    expect(api.listMemoryConnections).toHaveBeenCalledWith(true);
    expect(screen.getByText('server-memory 2.1.1')).toBeVisible();
    expect(screen.getByText(`memory-connections/${connectionId}/memory.jsonl`)).toBeVisible();
    expect(screen.getByText('1 个角色绑定')).toBeVisible();
    expect(screen.getByText('可用')).toBeVisible();
    expect(screen.queryByText('/tmp/')).not.toBeInTheDocument();
    expect(window.location.search).toBe('?view=memory');
  });

  it('creates once with only the accepted fields and preserves the dialog on failure', async () => {
    const user = userEvent.setup();
    api.createMemoryConnection.mockRejectedValue(new ApiError(503, 'memory_engine_unavailable', '引擎不可用'));
    renderPage();
    await user.click(screen.getByRole('button', { name: '记忆连接' }));
    await user.click(await screen.findByRole('button', { name: '新建记忆连接' }));
    await user.type(screen.getByLabelText('名称'), 'Team memory');
    await user.type(screen.getByLabelText('说明'), 'shared test');
    await user.selectOptions(screen.getByLabelText('记忆连接所有权'), roleId);
    await user.click(screen.getByRole('button', { name: '创建连接' }));
    await waitFor(() => expect(api.createMemoryConnection).toHaveBeenCalledTimes(1));
    expect(api.createMemoryConnection.mock.calls[0]?.[0]).toEqual({
      name: 'Team memory', description: 'shared test',
      ownership: { kind: 'role', roleId }
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('引擎不可用');
    expect(screen.getByLabelText('名称')).toHaveValue('Team memory');
    expect(api.createMemoryConnection).toHaveBeenCalledTimes(1);
  });

  it('archives with the original revision and keeps the 409 state visible for reconciliation', async () => {
    const user = userEvent.setup();
    api.archiveMemoryConnection.mockRejectedValue(new ApiError(409, 'memory_connection_revision_conflict', '已变化'));
    renderPage();
    await user.click(screen.getByRole('button', { name: '记忆连接' }));
    await user.click(await screen.findByRole('button', { name: '归档' }));
    await user.click(screen.getByRole('button', { name: '归档并保留数据' }));
    await waitFor(() => expect(api.archiveMemoryConnection).toHaveBeenCalledWith(connectionId, 1));
    expect(await screen.findByRole('alert')).toHaveTextContent('连接已变化');
    expect(api.archiveMemoryConnection).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: '关闭并刷新列表核对' }));
    await waitFor(() => expect(api.listMemoryConnections).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('ignores a late list response after a create-triggered refresh', async () => {
    const user = userEvent.setup();
    const createdId = '99999999-9999-4999-8999-999999999999';
    const created = connection({
      connectionId: createdId,
      resourceRef: { resourceId: createdId, revision: 1 },
      name: '新连接'
    });
    let resolveFirst: (value: readonly MemoryConnectionSummary[]) => void = () => undefined;
    api.listMemoryConnections.mockImplementationOnce(
      () => new Promise((done) => { resolveFirst = done; })
    );
    api.createMemoryConnection.mockResolvedValue(created);
    renderPage();
    await user.click(screen.getByRole('button', { name: '记忆连接' }));
    expect(screen.getByText('正在读取记忆连接…')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '新建记忆连接' }));
    await user.type(screen.getByLabelText('名称'), '新连接');
    api.listMemoryConnections.mockResolvedValueOnce([created]);
    await user.click(screen.getByRole('button', { name: '创建连接' }));
    expect(await screen.findByText('新连接')).toBeVisible();
    resolveFirst([connection()]);
    await waitFor(() => expect(api.listMemoryConnections).toHaveBeenCalledTimes(2));
    expect(screen.getByText('新连接')).toBeVisible();
    expect(screen.queryByText('Local memory')).not.toBeInTheDocument();
  });

  it('labels an unconfirmed transport failure as unknown and never retries it', async () => {
    const user = userEvent.setup();
    api.createMemoryConnection.mockRejectedValue(new Error('network down'));
    renderPage();
    await user.click(screen.getByRole('button', { name: '记忆连接' }));
    await user.click(await screen.findByRole('button', { name: '新建记忆连接' }));
    await user.type(screen.getByLabelText('名称'), 'unknown outcome');
    await user.click(screen.getByRole('button', { name: '创建连接' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('结果未知');
    expect(api.createMemoryConnection).toHaveBeenCalledTimes(1);
  });

  it('does not claim zero role bindings when role metadata was not supplied', async () => {
    const user = userEvent.setup();
    render(
      <ConnectionsPage
        credentials={[]}
        configs={[]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onChanged={() => undefined}
      />
    );
    await user.click(screen.getByRole('button', { name: '记忆连接' }));
    expect(await screen.findByText('角色绑定未核验')).toBeVisible();
  });

  it('keeps role ownership unavailable until the role list is verified', async () => {
    const user = userEvent.setup();
    render(
      <ConnectionsPage
        credentials={[]}
        configs={[]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onChanged={() => undefined}
        roles={[role]}
        rolesLoading
      />
    );
    await user.click(screen.getByRole('button', { name: '记忆连接' }));
    await user.click(await screen.findByRole('button', { name: '新建记忆连接' }));
    expect(screen.getByLabelText('记忆连接所有权')).toBeDisabled();
    expect(screen.getByText('正在读取角色列表，暂只能创建共享连接。')).toBeVisible();
  });

  it('shows loading and retry states from the memory endpoint independently of credentials', async () => {
    const user = userEvent.setup();
    let resolve: (value: readonly MemoryConnectionSummary[]) => void = () => undefined;
    api.listMemoryConnections.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    renderPage();
    await user.click(screen.getByRole('button', { name: '记忆连接' }));
    expect(screen.getByText('正在读取记忆连接…')).toBeVisible();
    resolve([connection({ status: 'data-unavailable', missing: ['data'] })]);
    expect(await screen.findByText('数据不可用')).toBeVisible();
    api.listMemoryConnections.mockRejectedValueOnce(new ApiError(503, 'memory_host_unavailable', '不可用'));
    await user.click(screen.getByRole('button', { name: '刷新' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('不可用');
  });
});
