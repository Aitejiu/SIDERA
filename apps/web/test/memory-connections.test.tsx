// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  MemoryConnectionSummary,
  RoleSummary
} from '../src/features/chat/types.js';
import { ApiError } from '../src/shared/api/client.js';
import { clearAllDrafts } from '../src/app/objectDrafts.js';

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

async function chooseStudioOption(
  user: ReturnType<typeof userEvent.setup>,
  trigger: HTMLElement,
  optionLabel: string
): Promise<void> {
  await user.click(trigger);
  const escaped = optionLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  await user.click(
    await screen.findByRole('option', { name: new RegExp(`^${escaped}`) })
  );
}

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
  clearAllDrafts();
  window.history.replaceState({}, '', '/connections');
  api.listMemoryConnections.mockReset();
  api.createMemoryConnection.mockReset();
  api.archiveMemoryConnection.mockReset();
  api.listMemoryConnections.mockResolvedValue([connection()]);
});
afterEach(() => {
  cleanup();
  clearAllDrafts();
  window.history.replaceState({}, '', '/');
  vi.clearAllMocks();
});

describe('memory connection Web surface', () => {
  it('shows a real memory list/tab, relative location, status and role binding without credentials', async () => {
    const user = userEvent.setup();
    renderPage();
    expect(screen.getByRole('tab', { name: 'MCP 服务' })).toHaveAttribute('aria-selected', 'true');
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    expect(await screen.findByText('Local memory')).toBeVisible();
    expect(api.listMemoryConnections).toHaveBeenCalledWith(true);
    expect(screen.getByText('server-memory 2.1.1')).toBeVisible();
    expect(screen.getByText(`memory-connections/${connectionId}/memory.jsonl`)).toBeVisible();
    expect(screen.getByText('1 个智能体绑定')).toBeVisible();
    expect(screen.getByText('可用')).toBeVisible();
    expect(screen.queryByText('/tmp/')).not.toBeInTheDocument();
    expect(window.location.search).toBe('?view=memory');
  });

  it('preserves the dialog on a known failure and allows a corrected retry', async () => {
    const user = userEvent.setup();
    api.createMemoryConnection.mockRejectedValue(new ApiError(503, 'memory_engine_unavailable', '引擎不可用'));
    renderPage();
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    await user.click(await screen.findByRole('button', { name: '新建记忆连接' }));
    await user.type(screen.getByLabelText('名称'), 'Team memory');
    await user.type(screen.getByLabelText('说明'), 'shared test');
    await chooseStudioOption(
      user,
      screen.getByLabelText('记忆连接所有权'),
      '记忆角色'
    );
    await user.click(screen.getByRole('button', { name: '创建连接' }));
    await waitFor(() => expect(api.createMemoryConnection).toHaveBeenCalledTimes(1));
    expect(api.createMemoryConnection.mock.calls[0]?.[0]).toEqual({
      name: 'Team memory', description: 'shared test',
      ownership: { kind: 'role', roleId }
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('引擎不可用');
    expect(screen.getByLabelText('名称')).toHaveValue('Team memory');
    expect(api.createMemoryConnection).toHaveBeenCalledTimes(1);
    api.createMemoryConnection.mockResolvedValue(connection({ name: 'Team memory' }));
    await user.click(screen.getByRole('button', { name: '创建连接' }));
    await waitFor(() => expect(api.createMemoryConnection).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('archives with the original revision and keeps the 409 state visible for reconciliation', async () => {
    const user = userEvent.setup();
    api.archiveMemoryConnection.mockRejectedValue(new ApiError(409, 'memory_connection_revision_conflict', '已变化'));
    renderPage();
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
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
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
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

  it('blocks replay after a lost create response and only reconciles through an explicit list read', async () => {
    const user = userEvent.setup();
    const created = connection({
      connectionId: '99999999-9999-4999-8999-999999999999',
      resourceRef: { resourceId: '99999999-9999-4999-8999-999999999999', revision: 1 },
      name: 'Team memory'
    });
    api.createMemoryConnection.mockRejectedValueOnce(new Error('network down'));
    renderPage();
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    await screen.findByText('Local memory');
    const initialListCalls = api.listMemoryConnections.mock.calls.length;
    await user.click(screen.getByRole('button', { name: '新建记忆连接' }));
    await user.type(screen.getByLabelText('名称'), 'Team memory');
    await user.type(screen.getByLabelText('说明'), 'kept local input');
    await user.click(screen.getByRole('button', { name: '创建连接' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('结果未知');
    expect(api.createMemoryConnection).toHaveBeenCalledTimes(1);
    expect(api.listMemoryConnections).toHaveBeenCalledTimes(initialListCalls);
    const pendingDialog = screen.getByRole('dialog');
    expect(within(pendingDialog).queryByRole('button', { name: '创建连接' })).not.toBeInTheDocument();
    expect(within(pendingDialog).getByLabelText('名称')).toHaveValue('Team memory');
    expect(within(pendingDialog).getByLabelText('说明')).toHaveValue('kept local input');

    await user.click(screen.getByRole('tab', { name: 'API 密钥' }));
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    await screen.findByText('Local memory');
    expect(await screen.findByText(/上次创建结果未确认/)).toBeVisible();
    expect(api.createMemoryConnection).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: '查看原创建' }));
    const reopened = screen.getByRole('dialog');
    expect(within(reopened).getByLabelText('名称')).toHaveValue('Team memory');
    expect(within(reopened).queryByRole('button', { name: '创建连接' })).not.toBeInTheDocument();

    const beforeReconcile = api.listMemoryConnections.mock.calls.length;
    api.listMemoryConnections.mockResolvedValueOnce([created]);
    await user.click(within(reopened).getByRole('button', { name: '读取列表核对' }));
    await waitFor(() => expect(api.listMemoryConnections.mock.calls.length).toBe(beforeReconcile + 1));
    expect(await screen.findByText('Team memory')).toBeVisible();
    expect(await screen.findByText(/已读取最新列表/)).toBeVisible();
    expect(api.createMemoryConnection).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: '查看原创建' }));
    const reviewed = screen.getByRole('dialog');
    expect(within(reviewed).getByLabelText('名称')).toHaveValue('Team memory');
    await user.click(within(reviewed).getByRole('button', { name: '开始新的创建' }));
    expect(api.createMemoryConnection).toHaveBeenCalledTimes(1);
    expect(within(reviewed).getByRole('button', { name: '创建连接' })).toBeVisible();
  });

  it('treats a generic 502 after submission as unknown, not a precommit failure', async () => {
    const user = userEvent.setup();
    api.createMemoryConnection.mockRejectedValue(new ApiError(502, 'bad_gateway', 'Bad Gateway'));
    renderPage();
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    await user.click(await screen.findByRole('button', { name: '新建记忆连接' }));
    await user.type(screen.getByLabelText('名称'), 'Generic 502');
    const listBefore = api.listMemoryConnections.mock.calls.length;
    await user.click(screen.getByRole('button', { name: '创建连接' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('结果未知');
    expect(api.createMemoryConnection).toHaveBeenCalledTimes(1);
    expect(api.listMemoryConnections).toHaveBeenCalledTimes(listBefore);
    expect(screen.queryByRole('button', { name: '创建连接' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('名称')).toHaveValue('Generic 502');
  });

  it('consumes a delayed valid 201 in the current mounted create dialog by request identity', async () => {
    const user = userEvent.setup();
    const created = connection({
      connectionId: '99999999-9999-4999-8999-999999999998',
      resourceRef: { resourceId: '99999999-9999-4999-8999-999999999998', revision: 1 },
      name: 'Delayed 201'
    });
    let resolveCreate: (value: MemoryConnectionSummary) => void = () => undefined;
    api.createMemoryConnection.mockImplementation(
      () => new Promise((done) => { resolveCreate = done; })
    );
    api.listMemoryConnections.mockResolvedValueOnce([connection()]);
    api.listMemoryConnections.mockResolvedValueOnce([connection()]);
    api.listMemoryConnections.mockResolvedValue([created, connection()]);
    renderPage();
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    await screen.findByText('Local memory');
    await user.click(screen.getByRole('button', { name: '新建记忆连接' }));
    await user.type(screen.getByLabelText('名称'), 'Delayed 201');
    await user.click(screen.getByRole('button', { name: '创建连接' }));
    await waitFor(() => expect(api.createMemoryConnection).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole('tab', { name: 'API 密钥' }));
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    await screen.findByText('Local memory');
    await user.click(screen.getByRole('button', { name: '新建记忆连接' }));
    const reopened = screen.getByRole('dialog', { name: '新建记忆连接' });
    expect(within(reopened).getByLabelText('名称')).toHaveValue('Delayed 201');
    resolveCreate(created);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(await screen.findByText('Delayed 201')).toBeVisible();
    expect(api.createMemoryConnection).toHaveBeenCalledTimes(1);
  });

  it('consumes a delayed known rejection in the current mounted create dialog and keeps the draft editable', async () => {
    const user = userEvent.setup();
    let rejectCreate: (reason?: unknown) => void = () => undefined;
    api.createMemoryConnection.mockImplementation(
      () => new Promise((_done, reject) => { rejectCreate = reject; })
    );
    api.listMemoryConnections.mockResolvedValueOnce([connection()]);
    api.listMemoryConnections.mockResolvedValueOnce([connection()]);
    renderPage();
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    await screen.findByText('Local memory');
    await user.click(screen.getByRole('button', { name: '新建记忆连接' }));
    await user.type(screen.getByLabelText('名称'), 'Delayed reject');
    await user.type(screen.getByLabelText('说明'), 'kept description');
    await user.click(screen.getByRole('button', { name: '创建连接' }));
    await waitFor(() => expect(api.createMemoryConnection).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole('tab', { name: 'API 密钥' }));
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    await screen.findByText('Local memory');
    await user.click(screen.getByRole('button', { name: '新建记忆连接' }));
    const reopened = screen.getByRole('dialog', { name: '新建记忆连接' });
    rejectCreate(new ApiError(400, 'memory_connection_invalid', '名称未通过校验'));
    expect(await within(reopened).findByRole('alert')).toHaveTextContent('名称未通过校验');
    expect(within(reopened).getByLabelText('名称')).toHaveValue('Delayed reject');
    expect(within(reopened).getByLabelText('说明')).toHaveValue('kept description');
    const input = within(reopened).getByLabelText('名称');
    expect(input).toBeEnabled();
    await user.clear(input);
    await user.type(input, 'Corrected');
    expect(within(reopened).getByRole('button', { name: '创建连接' })).toBeEnabled();
    expect(api.createMemoryConnection).toHaveBeenCalledTimes(1);
  });

  it('locks an archive after a lost response and requires a list reconciliation', async () => {
    const user = userEvent.setup();
    let rejectArchive: (reason?: unknown) => void = () => undefined;
    api.archiveMemoryConnection.mockImplementation(
      () => new Promise((_done, reject) => { rejectArchive = reject; })
    );
    renderPage();
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    await user.click(await screen.findByRole('button', { name: '归档' }));
    await user.click(screen.getByRole('button', { name: '归档并保留数据' }));
    await waitFor(() => expect(api.archiveMemoryConnection).toHaveBeenCalledTimes(1));
    const listBefore = api.listMemoryConnections.mock.calls.length;
    rejectArchive(new Error('network down'));
    const unknownDialog = await screen.findByRole('dialog', { name: '核对归档结果' });
    expect(within(unknownDialog).queryByRole('button', { name: '归档并保留数据' })).not.toBeInTheDocument();
    expect(api.archiveMemoryConnection).toHaveBeenCalledTimes(1);
    expect(api.listMemoryConnections).toHaveBeenCalledTimes(listBefore);
    await user.click(within(unknownDialog).getByRole('button', { name: '关闭' }));
    const rowReconcile = await screen.findByRole('button', { name: '核对归档' });
    expect(rowReconcile).toBeVisible();
    api.listMemoryConnections.mockResolvedValueOnce([connection({ archived: true, status: 'archived' })]);
    await user.click(rowReconcile);
    const reconcileDialog = screen.getByRole('dialog', { name: '核对归档结果' });
    await user.click(within(reconcileDialog).getByRole('button', { name: '读取列表核对' }));
    await waitFor(() => expect(api.listMemoryConnections.mock.calls.length).toBe(listBefore + 1));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(api.archiveMemoryConnection).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: /已归档/ }));
    expect(await screen.findByText('Local memory')).toBeVisible();
  });

  it('keeps an unknown archive locked across a memory subview remount', async () => {
    const user = userEvent.setup();
    api.archiveMemoryConnection.mockRejectedValueOnce(new Error('network down'));
    renderPage();
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    await user.click(await screen.findByRole('button', { name: '归档' }));
    await user.click(screen.getByRole('button', { name: '归档并保留数据' }));
    await screen.findByRole('dialog', { name: '核对归档结果' });
    await user.click(screen.getByRole('button', { name: '关闭' }));
    await user.click(screen.getByRole('tab', { name: 'API 密钥' }));
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    expect(await screen.findByText('Local memory')).toBeVisible();
    expect(await screen.findByRole('button', { name: '核对归档' })).toBeVisible();
    expect(api.archiveMemoryConnection).toHaveBeenCalledTimes(1);
  });

  it('unlocks a still-unarchived row only after list reconciliation and uses its current revision', async () => {
    const user = userEvent.setup();
    let rejectArchive: (reason?: unknown) => void = () => undefined;
    api.archiveMemoryConnection
      .mockImplementationOnce(() => new Promise((_done, reject) => { rejectArchive = reject; }))
      .mockResolvedValueOnce(connection({ archived: true, status: 'archived' }));
    renderPage();
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    await user.click(await screen.findByRole('button', { name: '归档' }));
    await user.click(screen.getByRole('button', { name: '归档并保留数据' }));
    rejectArchive(new Error('network down'));
    await screen.findByRole('dialog', { name: '核对归档结果' });
    await user.click(screen.getByRole('button', { name: '关闭' }));
    const rowReconcile = await screen.findByRole('button', { name: '核对归档' });
    api.listMemoryConnections.mockResolvedValueOnce([
      connection({ resourceRef: { resourceId: connectionId, revision: 2 } })
    ]);
    await user.click(rowReconcile);
    const reconcileDialog = screen.getByRole('dialog', { name: '核对归档结果' });
    await user.click(within(reconcileDialog).getByRole('button', { name: '读取列表核对' }));
    expect(await screen.findByText(/1 个尚未归档/)).toBeVisible();
    await user.click(await screen.findByRole('button', { name: '归档' }));
    await user.click(screen.getByRole('button', { name: '归档并保留数据' }));
    await waitFor(() => expect(api.archiveMemoryConnection).toHaveBeenCalledTimes(2));
    expect(api.archiveMemoryConnection.mock.calls[1]).toEqual([connectionId, 2]);
  });

  it('does not let a stale archive reconciliation clear a newer attempt for the same revision', async () => {
    const user = userEvent.setup();
    let resolveOldReconcile: (value: readonly MemoryConnectionSummary[]) => void = () => undefined;
    let resolveNewReconcile: (value: readonly MemoryConnectionSummary[]) => void = () => undefined;
    api.archiveMemoryConnection
      .mockRejectedValueOnce(new Error('network down'))
      .mockRejectedValueOnce(new Error('network down'));
    renderPage();
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    await user.click(await screen.findByRole('button', { name: '归档' }));
    await user.click(screen.getByRole('button', { name: '归档并保留数据' }));
    await screen.findByRole('dialog', { name: '核对归档结果' });
    await user.click(screen.getByRole('button', { name: '关闭' }));

    api.listMemoryConnections.mockImplementationOnce(
      () => new Promise((done) => { resolveOldReconcile = done; })
    );
    await user.click(await screen.findByRole('button', { name: '核对归档' }));
    await user.click(within(screen.getByRole('dialog', { name: '核对归档结果' })).getByRole('button', { name: '读取列表核对' }));
    await user.click(screen.getByRole('tab', { name: 'API 密钥' }));
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    await screen.findByText('Local memory');

    api.listMemoryConnections.mockImplementationOnce(
      () => new Promise((done) => { resolveNewReconcile = done; })
    );
    await user.click(await screen.findByRole('button', { name: '核对归档' }));
    await user.click(within(screen.getByRole('dialog', { name: '核对归档结果' })).getByRole('button', { name: '读取列表核对' }));
    resolveNewReconcile([connection()]);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await user.click(await screen.findByRole('button', { name: '归档' }));
    await user.click(screen.getByRole('button', { name: '归档并保留数据' }));
    await screen.findByRole('dialog', { name: '核对归档结果' });
    await user.click(screen.getByRole('button', { name: '关闭' }));
    expect(await screen.findByRole('button', { name: '核对归档' })).toBeVisible();
    resolveOldReconcile([connection()]);
    await new Promise((done) => setTimeout(done, 20));
    expect(await screen.findByRole('button', { name: '核对归档' })).toBeVisible();
    expect(api.archiveMemoryConnection).toHaveBeenCalledTimes(2);
    await user.click(screen.getByRole('button', { name: '核对归档' }));
    const locked = screen.getByRole('dialog', { name: '核对归档结果' });
    expect(within(locked).queryByRole('button', { name: '归档并保留数据' })).not.toBeInTheDocument();
  });

  it('keeps an unknown archive locked when the list is missing the connection id', async () => {
    const user = userEvent.setup();
    api.archiveMemoryConnection.mockRejectedValueOnce(new Error('network down'));
    renderPage();
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    await user.click(await screen.findByRole('button', { name: '归档' }));
    await user.click(screen.getByRole('button', { name: '归档并保留数据' }));
    await screen.findByRole('dialog', { name: '核对归档结果' });
    await user.click(screen.getByRole('button', { name: '关闭' }));
    api.listMemoryConnections.mockResolvedValueOnce([]);
    await user.click(await screen.findByRole('button', { name: '核对归档' }));
    await user.click(within(screen.getByRole('dialog', { name: '核对归档结果' })).getByRole('button', { name: '读取列表核对' }));
    expect(await screen.findByText(/未在列表中找到，仍未确认/)).toBeVisible();
    expect(screen.getByText(/上次归档结果未确认/)).toBeVisible();
    expect(api.archiveMemoryConnection).toHaveBeenCalledTimes(1);
  });

  it('keeps an unknown archive locked when list reconciliation fails', async () => {
    const user = userEvent.setup();
    api.archiveMemoryConnection.mockRejectedValueOnce(new Error('network down'));
    renderPage();
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    await user.click(await screen.findByRole('button', { name: '归档' }));
    await user.click(screen.getByRole('button', { name: '归档并保留数据' }));
    const unknownDialog = await screen.findByRole('dialog', { name: '核对归档结果' });
    await user.click(within(unknownDialog).getByRole('button', { name: '关闭' }));
    const rowReconcile = await screen.findByRole('button', { name: '核对归档' });
    api.listMemoryConnections.mockRejectedValueOnce(
      new ApiError(503, 'memory_host_unavailable', '列表不可用')
    );
    await user.click(rowReconcile);
    const reconcileDialog = screen.getByRole('dialog', { name: '核对归档结果' });
    await user.click(within(reconcileDialog).getByRole('button', { name: '读取列表核对' }));
    expect(await screen.findByText(/列表读取失败；归档结果仍未确认/)).toBeVisible();
    expect(screen.getByText(/上次归档结果未确认/)).toBeVisible();
    expect(api.archiveMemoryConnection).toHaveBeenCalledTimes(1);
  });

  it('keeps an invalid 201 data:null receipt pending with the submitted draft', async () => {
    const user = userEvent.setup();
    api.createMemoryConnection.mockResolvedValue(null);
    renderPage();
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    await user.click(await screen.findByRole('button', { name: '新建记忆连接' }));
    await user.type(screen.getByLabelText('名称'), 'Invalid 201');
    await user.type(screen.getByLabelText('说明'), 'missing receipt');
    const listBefore = api.listMemoryConnections.mock.calls.length;
    await user.click(screen.getByRole('button', { name: '创建连接' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('创建回执缺少有效身份字段');
    expect(api.createMemoryConnection).toHaveBeenCalledTimes(1);
    expect(api.listMemoryConnections).toHaveBeenCalledTimes(listBefore);
    expect(screen.queryByRole('button', { name: '创建连接' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('名称')).toHaveValue('Invalid 201');
    expect(screen.getByLabelText('说明')).toHaveValue('missing receipt');
  });

  it('keeps an identity-mismatched 201 receipt pending', async () => {
    const user = userEvent.setup();
    api.createMemoryConnection.mockResolvedValue(
      connection({ resourceRef: { resourceId: archivedId, revision: 1 } })
    );
    renderPage();
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    await user.click(await screen.findByRole('button', { name: '新建记忆连接' }));
    await user.type(screen.getByLabelText('名称'), 'Mismatched receipt');
    await user.click(screen.getByRole('button', { name: '创建连接' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('创建回执缺少有效身份字段');
    expect(api.createMemoryConnection).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: '创建连接' })).not.toBeInTheDocument();
  });

  it('keeps named precommit input rejection recoverable', async () => {
    const user = userEvent.setup();
    api.createMemoryConnection.mockRejectedValue(
      new ApiError(400, 'memory_connection_invalid', '名称未通过校验')
    );
    renderPage();
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    await user.click(await screen.findByRole('button', { name: '新建记忆连接' }));
    await user.type(screen.getByLabelText('名称'), 'Rejected input');
    await user.click(screen.getByRole('button', { name: '创建连接' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('名称未通过校验');
    expect(api.createMemoryConnection).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '创建连接' })).toBeVisible();
    expect(screen.getByLabelText('名称')).toHaveValue('Rejected input');
  });

  it('keeps an in-flight create pending across a subview remount and never resubmits', async () => {
    const user = userEvent.setup();
    let resolveCreate: (value: MemoryConnectionSummary) => void = () => undefined;
    api.createMemoryConnection.mockImplementation(
      () => new Promise((done) => { resolveCreate = done; })
    );
    renderPage();
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    await user.click(await screen.findByRole('button', { name: '新建记忆连接' }));
    await user.type(screen.getByLabelText('名称'), 'Remount pending');
    await user.click(screen.getByRole('button', { name: '创建连接' }));
    await waitFor(() => expect(api.createMemoryConnection).toHaveBeenCalledTimes(1));

    await user.click(screen.getByRole('tab', { name: 'API 密钥' }));
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    expect(await screen.findByText(/上次创建仍在提交/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: '新建记忆连接' }));
    const pendingDialog = screen.getByRole('dialog');
    expect(within(pendingDialog).queryByRole('button', { name: '创建连接' })).not.toBeInTheDocument();
    expect(within(pendingDialog).getByText('原创建仍在提交；不会自动重发。')).toBeVisible();
    expect(api.createMemoryConnection).toHaveBeenCalledTimes(1);

    resolveCreate(connection({ name: 'Remount pending' }));
    await waitFor(() => expect(screen.queryByText(/上次创建仍在提交/)).not.toBeInTheDocument());
    expect(api.createMemoryConnection).toHaveBeenCalledTimes(1);
  });

  it('does not issue a second create POST for an in-flight double activation', async () => {
    const user = userEvent.setup();
    const created = connection({ name: 'Single submit' });
    let resolveCreate: (value: MemoryConnectionSummary) => void = () => undefined;
    api.createMemoryConnection.mockImplementation(
      () => new Promise((done) => { resolveCreate = done; })
    );
    renderPage();
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    await user.click(await screen.findByRole('button', { name: '新建记忆连接' }));
    await user.type(screen.getByLabelText('名称'), 'Single submit');
    const submit = screen.getByRole('button', { name: '创建连接' });
    fireEvent.click(submit);
    fireEvent.click(submit);
    await waitFor(() => expect(api.createMemoryConnection).toHaveBeenCalledTimes(1));
    resolveCreate(created);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(api.createMemoryConnection).toHaveBeenCalledTimes(1);
  });

  it('keeps the original create pending when list reconciliation fails', async () => {
    const user = userEvent.setup();
    api.createMemoryConnection.mockRejectedValueOnce(new Error('network down'));
    renderPage();
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    await user.click(await screen.findByRole('button', { name: '新建记忆连接' }));
    await user.type(screen.getByLabelText('名称'), 'Pending after failed read');
    await user.click(screen.getByRole('button', { name: '创建连接' }));
    await screen.findByRole('alert');
    const pendingDialog = screen.getByRole('dialog');
    const beforeReconcile = api.listMemoryConnections.mock.calls.length;
    api.listMemoryConnections.mockRejectedValueOnce(
      new ApiError(503, 'memory_host_unavailable', '列表不可用')
    );
    await user.click(within(pendingDialog).getByRole('button', { name: '读取列表核对' }));
    await waitFor(() => expect(api.listMemoryConnections.mock.calls.length).toBe(beforeReconcile + 1));
    expect(await screen.findByRole('alert')).toHaveTextContent('列表不可用');
    expect(screen.getByText(/上次创建结果未确认/)).toBeVisible();
    expect(screen.queryByRole('button', { name: '开始新的创建' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '查看原创建' }));
    const reopened = screen.getByRole('dialog');
    expect(within(reopened).queryByRole('button', { name: '创建连接' })).not.toBeInTheDocument();
    expect(within(reopened).getByRole('button', { name: '读取列表核对' })).toBeVisible();
    expect(api.createMemoryConnection).toHaveBeenCalledTimes(1);
  });

  it('focuses the stable create action after archive success removes the trigger', async () => {
    const user = userEvent.setup();
    api.archiveMemoryConnection.mockResolvedValue(connection({ archived: true, status: 'archived' }));
    renderPage();
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    await user.click(await screen.findByRole('button', { name: '归档' }));
    api.listMemoryConnections.mockResolvedValueOnce([connection({ archived: true, status: 'archived' })]);
    await user.click(screen.getByRole('button', { name: '归档并保留数据' }));
    await waitFor(() => expect(api.archiveMemoryConnection).toHaveBeenCalledWith(connectionId, 1));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector('[data-memory-action="create"]')));
    expect(screen.getByText('还没有记忆连接')).toBeVisible();
  });

  it('keeps cancel returning focus to the original archive trigger', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    const archiveButton = await screen.findByRole('button', { name: '归档' });
    await user.click(archiveButton);
    await user.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(document.activeElement).toBe(archiveButton);
  });

  it('focuses the stable create action after a 409 archive refresh', async () => {
    const user = userEvent.setup();
    api.archiveMemoryConnection.mockRejectedValue(
      new ApiError(409, 'memory_connection_revision_conflict', '已变化')
    );
    api.listMemoryConnections.mockResolvedValueOnce([connection()]);
    renderPage();
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    await user.click(await screen.findByRole('button', { name: '归档' }));
    await user.click(screen.getByRole('button', { name: '归档并保留数据' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('连接已变化');
    await user.click(screen.getByRole('button', { name: '关闭并刷新列表核对' }));
    await waitFor(() => expect(api.listMemoryConnections).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector('[data-memory-action="create"]')));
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
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    expect(await screen.findByText('智能体绑定未核验')).toBeVisible();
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
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    await user.click(await screen.findByRole('button', { name: '新建记忆连接' }));
    expect(screen.getByLabelText('记忆连接所有权')).toBeDisabled();
    expect(screen.getByText('正在读取智能体列表，暂只能创建共享连接。')).toBeVisible();
  });

  it('shows loading and retry states from the memory endpoint independently of credentials', async () => {
    const user = userEvent.setup();
    let resolve: (value: readonly MemoryConnectionSummary[]) => void = () => undefined;
    api.listMemoryConnections.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    renderPage();
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    expect(screen.getByText('正在读取记忆连接…')).toBeVisible();
    resolve([connection({ status: 'data-unavailable', missing: ['data'] })]);
    expect(await screen.findByText('数据不可用')).toBeVisible();
    api.listMemoryConnections.mockRejectedValueOnce(new ApiError(503, 'memory_host_unavailable', '不可用'));
    await user.click(screen.getByRole('button', { name: '刷新' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('不可用');
  });
});
