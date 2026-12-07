// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  McpPackageSummary,
  ResourceSummary,
  RoleSummary
} from '../src/features/chat/types.js';
import { ApiError } from '../src/shared/api/client.js';
import { clearAllDrafts } from '../src/app/objectDrafts.js';

const api = vi.hoisted(() => ({ updateRole: vi.fn(), getResource: vi.fn(), listMemoryConnections: vi.fn() }));
vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return { ...actual, chatApi: { ...actual.chatApi, ...api } };
});
const { RoleResourcesPanel } = await import('../src/features/roles/resources/RoleResourcesPanel.js');
const { RoleCapabilities } = await import('../src/features/roles/RoleCapabilities.js');

const now = '2026-11-18T00:00:00.000Z';
const roleId = '11111111-1111-4111-8111-111111111111';
const managedId = '22222222-2222-4222-8222-222222222222';
const candidateId = '33333333-3333-4333-8333-333333333333';
const ordinaryId = '44444444-4444-4444-8444-444444444444';
const archivedId = '55555555-5555-4555-8555-555555555555';
const missingId = '66666666-6666-4666-8666-666666666666';
const legacyId = '77777777-7777-4777-8777-777777777777';
const unavailableId = '88888888-8888-4888-8888-888888888888';
const unknownId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const unknownTwoId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const transientId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const loadingId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const brokenId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const packageValue: McpPackageSummary = {
  format: 'workbench-mcp-v1', transport: 'stdio', enabled: true, digest: 'sha256:digest', credentialIds: []
};
function resource(id: string, name: string, overrides: Partial<ResourceSummary> = {}): ResourceSummary {
  return {
    resourceId: id, kind: 'mcp', name, description: `${name} 说明`, revision: 1,
    createdAt: now, updatedAt: now, archived: false, ownership: { kind: 'shared' },
    configuration: { workbenchPreset: 'memory-connection-v1' }, package: packageValue,
    missing: [], runnable: true, ...overrides
  };
}
const managed = resource(managedId, '共享记忆');
const candidate = resource(candidateId, '可绑定记忆', { ownership: { kind: 'role', roleId } });
const ordinary = resource(ordinaryId, '普通 MCP', { configuration: {} });
const archived = resource(archivedId, '归档记忆', { archived: true });
const missing = resource(missingId, '缺定义记忆', { package: undefined, missing: ['body'], runnable: false });
const legacy = resource(legacyId, '旧 memory metadata', { kind: 'memory', configuration: {}, package: undefined });
const unavailable = resource(unavailableId, '数据不可用记忆');
const role: RoleSummary = {
  roleId, name: '记忆角色', description: '', instructions: '', revision: 1,
  createdAt: now, updatedAt: now, archived: false,
  resources: [{ resourceId: managedId, revision: 1 }, { resourceId: ordinaryId, revision: 1 }],
  missing: [], runnable: true
};
function renderPanel(onOpenMemoryConnections = vi.fn()) {
  render(
    <RoleResourcesPanel
      view="memory"
      role={role}
      resources={[managed, candidate, ordinary, archived, missing, legacy, unavailable]}
      resourcesError={null}
      credentials={[]}
      onRoleChanged={() => undefined}
      onReloadRole={() => undefined}
      onOpenMemoryConnections={onOpenMemoryConnections}
    />
  );
  return onOpenMemoryConnections;
}
beforeEach(() => {
  clearAllDrafts();
  api.updateRole.mockReset();
  api.getResource.mockReset();
  api.listMemoryConnections.mockReset();
  api.listMemoryConnections.mockResolvedValue([
    { connectionId: managedId, resourceRef: { resourceId: managedId, revision: 1 }, name: '共享记忆', description: '', ownership: { kind: 'shared' }, archived: false, engine: { name: 'server-memory', version: '2.1.1', transport: 'stdio' }, location: { scope: 'product-data', relativeDirectory: `memory-connections/${managedId}`, fileName: 'memory.jsonl' }, status: 'ready', missing: [] },
    { connectionId: candidateId, resourceRef: { resourceId: candidateId, revision: 1 }, name: '可绑定记忆', description: '', ownership: { kind: 'role', roleId }, archived: false, engine: { name: 'server-memory', version: '2.1.1', transport: 'stdio' }, location: { scope: 'product-data', relativeDirectory: `memory-connections/${candidateId}`, fileName: 'memory.jsonl' }, status: 'ready', missing: [] },
    { connectionId: unavailableId, resourceRef: { resourceId: unavailableId, revision: 1 }, name: '数据不可用记忆', description: '', ownership: { kind: 'shared' }, archived: false, engine: { name: 'server-memory', version: '2.1.1', transport: 'stdio' }, location: { scope: 'product-data', relativeDirectory: `memory-connections/${unavailableId}`, fileName: 'memory.jsonl' }, status: 'data-unavailable', missing: ['data'] },
    { connectionId: archivedId, resourceRef: { resourceId: archivedId, revision: 1 }, name: '归档记忆', description: '', ownership: { kind: 'shared' }, archived: true, engine: { name: 'server-memory', version: '2.1.1', transport: 'stdio' }, location: { scope: 'product-data', relativeDirectory: `memory-connections/${archivedId}`, fileName: 'memory.jsonl' }, status: 'archived', missing: [] }
  ]);
  api.getResource.mockImplementation(async (id: string, revision: number) => {
    if (id === managedId && revision === 1) return managed;
    if (id === ordinaryId && revision === 1) return ordinary;
    if (id === archivedId && revision === 1) return archived;
    if (id === legacyId && revision === 1) return legacy;
    if (id === transientId) throw new ApiError(503, 'memory_host_unavailable', '暂时不可用');
    if (id === loadingId) return new Promise(() => undefined);
    if (id === brokenId) return resource(brokenId, '缺包外部引用', { package: undefined, missing: ['body'], runnable: false });
    throw new ApiError(404, 'resource_not_found', '找不到。');
  });
  api.updateRole.mockImplementation(async (_id: string, _revision: number, draft: { resources: RoleSummary['resources'] }) => ({
    ...role, revision: 2, resources: draft.resources
  }));
});
afterEach(() => {
  cleanup();
  clearAllDrafts();
  vi.clearAllMocks();
});

describe('role memory bindings', () => {
  it('uses the shared role-resource draft and only offers ready managed memory candidates', async () => {
    const user = userEvent.setup();
    const open = renderPanel();
    expect(await screen.findByText('共享记忆')).toBeVisible();
    expect(screen.getByText(/只显示可绑定的托管记忆/)).toBeVisible();
    expect(screen.queryByText(/kind:mcp/)).not.toBeInTheDocument();
    expect(screen.queryByText(/PATCH/)).not.toBeInTheDocument();
    const select = screen.getByRole('combobox', { name: '添加记忆候选' });
    await user.click(select);
    const candidates = await screen.findByRole('listbox', { name: '添加记忆候选' });
    await waitFor(() => expect(candidates).toHaveTextContent('可绑定记忆'));
    expect(candidates).not.toHaveTextContent('普通 MCP');
    expect(candidates).not.toHaveTextContent('归档记忆');
    expect(candidates).not.toHaveTextContent('缺定义记忆');
    expect(candidates).not.toHaveTextContent('旧 memory metadata');
    expect(candidates).not.toHaveTextContent('数据不可用记忆');
    expect(screen.queryByRole('button', { name: '编辑定义' })).not.toBeInTheDocument();
    expect(screen.queryByText('MCP 定义')).not.toBeInTheDocument();
    await user.click(screen.getByRole('option', { name: /^可绑定记忆/ }));
    await user.click(screen.getByRole('button', { name: '添加绑定' }));
    await user.click(screen.getByRole('button', { name: '保存资源绑定' }));
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(1));
    expect(api.updateRole.mock.calls[0]?.[2]).toEqual({
      resources: [
        { resourceId: managedId, revision: 1 },
        { resourceId: ordinaryId, revision: 1 },
        { resourceId: candidateId, revision: 1 }
      ]
    });
    await user.click(screen.getByRole('button', { name: '打开记忆连接' }));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('does not offer memory candidates when the authoritative status list fails', async () => {
    const user = userEvent.setup();
    api.listMemoryConnections.mockRejectedValueOnce(new ApiError(503, 'memory_host_unavailable', '状态不可用'));
    render(
      <RoleResourcesPanel
        view="memory"
        role={role}
        resources={[managed, candidate, ordinary]}
        resourcesError={null}
        credentials={[]}
        onRoleChanged={() => undefined}
        onReloadRole={() => undefined}
      />
    );
    expect(await screen.findByText(/记忆连接状态不可用/)).toBeVisible();
    await screen.findByText('共享记忆');
    const select = screen.getByRole('combobox', { name: '添加记忆候选' });
    await user.click(select);
    const candidates = await screen.findByRole('listbox', { name: '添加记忆候选' });
    expect(candidates).not.toHaveTextContent('可绑定记忆');
    expect(screen.getByText('状态不可用')).toBeVisible();
  });

  it('keeps an unknown bound reference visible and removable while preserving the rest', async () => {
    const user = userEvent.setup();
    render(
      <RoleResourcesPanel
        view="memory"
        role={{ ...role, resources: [...role.resources, { resourceId: unknownId, revision: 3 }] }}
        resources={[managed, ordinary]}
        resourcesError={null}
        credentials={[]}
        onRoleChanged={() => undefined}
        onReloadRole={() => undefined}
      />
    );
    expect(await screen.findByText('未解析引用 1')).toBeVisible();
    expect(screen.queryByText(unknownId)).not.toBeInTheDocument();
    expect(screen.getByText('保留其它/未解析引用 2 个')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '移除 未解析引用 1' }));
    await user.click(screen.getByRole('button', { name: '保存资源绑定' }));
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(1));
    expect(api.updateRole.mock.calls[0]?.[2]).toEqual({
      resources: [
        { resourceId: managedId, revision: 1 },
        { resourceId: ordinaryId, revision: 1 }
      ]
    });
  });

  it('keeps multiple unresolved refs distinguishable without raw ids', async () => {
    render(
      <RoleResourcesPanel
        view="memory"
        role={{
          ...role,
          resources: [
            { resourceId: unknownId, revision: 3 },
            { resourceId: unknownTwoId, revision: 2 }
          ]
        }}
        resources={[]}
        resourcesError={null}
        credentials={[]}
        onRoleChanged={() => undefined}
        onReloadRole={() => undefined}
      />
    );
    expect(await screen.findByText('未解析引用 1')).toBeVisible();
    expect(await screen.findByText('未解析引用 2')).toBeVisible();
    expect(screen.queryByText(unknownId)).not.toBeInTheDocument();
    expect(screen.queryByText(unknownTwoId)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '移除 未解析引用 1' })).toBeVisible();
    expect(screen.getByRole('button', { name: '移除 未解析引用 2' })).toBeVisible();
  });

  it('keeps an archived bound memory visible with archived status and a remove action', async () => {
    render(
      <RoleResourcesPanel
        view="memory"
        role={{ ...role, resources: [{ resourceId: archivedId, revision: 1 }] }}
        resources={[archived]}
        resourcesError={null}
        credentials={[]}
        onRoleChanged={() => undefined}
        onReloadRole={() => undefined}
      />
    );
    expect(await screen.findByText('归档记忆')).toBeVisible();
    expect(screen.getByText('已归档')).toBeVisible();
    expect(screen.getByRole('button', { name: '移除 归档记忆' })).toBeVisible();
    expect(screen.queryByRole('option', { name: /归档记忆/ })).not.toBeInTheDocument();
  });

  it('keeps a resolved non-memory ref read-only in the memory view', async () => {
    render(
      <RoleResourcesPanel
        view="memory"
        role={{ ...role, resources: [{ resourceId: ordinaryId, revision: 1 }] }}
        resources={[ordinary]}
        resourcesError={null}
        credentials={[]}
        onRoleChanged={() => undefined}
        onReloadRole={() => undefined}
      />
    );
    expect(await screen.findByText('普通 MCP')).toBeVisible();
    expect(screen.getByText('MCP · 共享')).toBeVisible();
    expect(screen.queryByRole('button', { name: '移除 普通 MCP' })).not.toBeInTheDocument();
  });

  it('allows removing a confirmed missing-package external ref', async () => {
    render(
      <RoleResourcesPanel
        view="memory"
        role={{ ...role, resources: [{ resourceId: brokenId, revision: 1 }] }}
        resources={[]}
        resourcesError={null}
        credentials={[]}
        onRoleChanged={() => undefined}
        onReloadRole={() => undefined}
      />
    );
    expect(await screen.findByText('缺包外部引用')).toBeVisible();
    expect(screen.getByRole('button', { name: '移除 缺包外部引用' })).toBeVisible();
  });

  it('does not treat a transient read failure as a removable invalid ref', async () => {
    render(
      <RoleResourcesPanel
        view="memory"
        role={{ ...role, resources: [{ resourceId: transientId, revision: 1 }] }}
        resources={[]}
        resourcesError={null}
        credentials={[]}
        onRoleChanged={() => undefined}
        onReloadRole={() => undefined}
      />
    );
    expect(await screen.findByText('暂时不可用')).toBeVisible();
    expect(screen.queryByRole('button', { name: '移除 未解析引用 1' })).not.toBeInTheDocument();
  });

  it('does not offer removal while a non-area ref is still loading', async () => {
    render(
      <RoleResourcesPanel
        view="memory"
        role={{ ...role, resources: [{ resourceId: loadingId, revision: 1 }] }}
        resources={[]}
        resourcesError={null}
        credentials={[]}
        onRoleChanged={() => undefined}
        onReloadRole={() => undefined}
      />
    );
    expect(await screen.findByText('读取中…')).toBeVisible();
    expect(screen.queryByRole('button', { name: '移除 读取中的引用 1' })).not.toBeInTheDocument();
  });

  it('shows a legacy kind:memory ref as preserved metadata, not a runnable candidate', async () => {
    render(
      <RoleResourcesPanel
        view="memory"
        role={{ ...role, resources: [{ resourceId: legacyId, revision: 1 }] }}
        resources={[legacy]}
        resourcesError={null}
        credentials={[]}
        onRoleChanged={() => undefined}
        onReloadRole={() => undefined}
      />
    );
    expect(await screen.findByText(/旧 memory 元数据/)).toBeVisible();
    expect(screen.getByText('还没有绑定记忆连接。')).toBeVisible();
    const user = userEvent.setup();
    await user.click(screen.getByRole('combobox', { name: '添加记忆候选' }));
    const candidates = await screen.findByRole('listbox', { name: '添加记忆候选' });
    expect(candidates).not.toHaveTextContent('旧 memory metadata');
  });

  it('keeps managed memory out of the generic MCP candidate/editor surface', async () => {
    render(
      <RoleResourcesPanel
        view="mcp"
        role={role}
        resources={[managed, ordinary]}
        resourcesError={null}
        credentials={[]}
        onRoleChanged={() => undefined}
        onReloadRole={() => undefined}
      />
    );
    await screen.findByText('普通 MCP');
    const user = userEvent.setup();
    await user.click(screen.getByRole('combobox', { name: '添加MCP候选' }));
    const candidates = await screen.findByRole('listbox', { name: '添加MCP候选' });
    expect(candidates).not.toHaveTextContent('共享记忆');
    expect(screen.getByText(/MCP · 托管记忆 · 共享/)).toBeVisible();
  });

  it('renders the memory panel directly through RoleResourcesPanel without nested sidebar and retains the management link', async () => {
    const user = userEvent.setup();
    const open = vi.fn();
    render(
      <RoleCapabilities
        role={{ ...role, resources: [] }}
        resources={[]}
        resourcesError={null}
        credentials={[]}
        onChanged={() => undefined}
        onReload={() => undefined}
        onOpenMemoryConnections={open}
        view="memory"
      />
    );
    expect(document.querySelector('.capabilities-nav')).toBeNull();
    expect(screen.getByRole('heading', { name: '记忆绑定' })).toBeVisible();
    expect(screen.getByText('还没有绑定记忆连接。')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '打开记忆连接' }));
    expect(open).toHaveBeenCalledTimes(1);
  });
});
