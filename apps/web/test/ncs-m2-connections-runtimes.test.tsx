// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  CredentialSummary,
  McpDefinition,
  ResourceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeStatus,
  RuntimeUsageSummaryWithRoles
} from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  getMcpDefinition: vi.fn(),
  probeMcp: vi.fn(),
  createResource: vi.fn(),
  saveMcpDefinition: vi.fn(),
  parseMcpJson: vi.fn(),
  formatMcpJson: vi.fn(),
  archiveResource: vi.fn(),
  updateRole: vi.fn(),
  getRole: vi.fn(),
  listMemoryConnections: vi.fn(),
  runtimeKindUsage: vi.fn(),
  nativeStatus: vi.fn(),
  listInteractiveTerminals: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: { ...actual.chatApi, ...api }
  };
});

const { ConnectionsPage } = await import('../src/features/connections/ConnectionsPage.js');
const { ConnectionsMcpPanel } = await import(
  '../src/features/connections/ConnectionsMcpPanel.js'
);
const { McpServerDialog } = await import('../src/features/roles/McpServerDialog.js');
const { RuntimesPage } = await import('../src/features/runtimes/RuntimesPage.js');
const { RuntimeWorkspacePane } = await import(
  '../src/features/runtimes/RuntimeWorkspacePane.js'
);
const { ChatLeftMiniRail, WorkbenchSidebar } = await import(
  '../src/app/WorkbenchSidebar.js'
);
const { TerminalsListPage } = await import(
  '../src/features/terminals/TerminalsListPage.js'
);

const now = '2026-12-07T00:00:00.000Z';
const roleId = '11111111-1111-4111-8111-111111111111';
const runtimeId = '22222222-2222-4222-8222-222222222222';
const configId = '33333333-3333-4333-8333-333333333333';
const mcpId = '44444444-4444-4444-8444-444444444444';
const credentialId = '55555555-5555-4555-8555-555555555555';

const runtime: RuntimeInstallation = {
  runtimeId,
  kind: 'opencode',
  executablePath: '/usr/local/bin/opencode',
  version: 'v2.2.7',
  capabilities: {
    model_metadata: { status: 'supported', reasonCode: 'native_metadata', constraints: {} }
  },
  registeredAt: now
};

const config: RuntimeConfigSummary = {
  runtimeConfigId: configId,
  name: '工作台 OpenCode 配置',
  description: '',
  runtimeId,
  revision: 1,
  createdAt: now,
  updatedAt: now,
  archived: false,
  credentialIds: [],
  missing: [],
  runnable: true
};

const role: RoleSummary = {
  roleId,
  name: '工作室智能体',
  description: '负责连接与运行时检查',
  instructions: '',
  avatar: 'emoji:🛠️:slate',
  revision: 1,
  createdAt: now,
  updatedAt: now,
  archived: false,
  runtimeConfigId: configId,
  resources: [{ resourceId: mcpId, revision: 2 }],
  missing: [],
  runnable: true
};

const credential: CredentialSummary = {
  credentialId,
  alias: 'mcp-token',
  usage: 'mcp',
  source: 'macos_keychain',
  status: 'active',
  version: 1,
  createdAt: now,
  updatedAt: now
};

const mcpDefinition: McpDefinition = {
  format: 'workbench-mcp-v1',
  transport: 'stdio',
  enabled: true,
  command: ['npx', '-y', '@modelcontextprotocol/server-filesystem', '.'],
  environment: {
    MCP_TOKEN: { kind: 'secret', credentialId }
  }
};

const httpDefinition: McpDefinition = {
  format: 'workbench-mcp-v1',
  transport: 'http',
  enabled: true,
  url: 'https://example.com/mcp',
  headers: {}
};

function mcpResource(overrides: Partial<ResourceSummary> = {}): ResourceSummary {
  return {
    resourceId: mcpId,
    kind: 'mcp',
    name: 'filesystem',
    description: '本机文件系统 MCP',
    revision: 3,
    createdAt: now,
    updatedAt: now,
    archived: false,
    ownership: { kind: 'shared' },
    configuration: {},
    package: {
      format: 'workbench-mcp-v1',
      transport: 'stdio',
      enabled: true,
      digest: 'digest-3',
      credentialIds: [credentialId]
    },
    missing: [],
    runnable: true,
    ...overrides
  };
}

const emptyUsage: RuntimeUsageSummaryWithRoles = {
  contractVersion: 'workbench.v1',
  runtimeId,
  kind: runtime.kind,
  days: 30,
  windowStart: '2026-11-01T00:00:00.000Z',
  windowEnd: '2026-12-01T00:00:00.000Z',
  activeExecutions: 0,
  totals: {
    executions: 0,
    succeeded: 0,
    failed: 0,
    interrupted: 0,
    running: 0,
    successRate: null,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    cacheHitRate: null
  },
  daily: [],
  byScope: [],
  byModel: [],
  linkedRoles: []
};

function nativeStatus(): RuntimeNativeStatus {
  const models = Array.from({ length: 8 }, (_, index) => ({
    providerId: 'opencode',
    modelId: `model-${index}`,
    displayName: `Model ${index}`,
    efforts: ['low', 'high'],
    input: index === 0 ? (['text', 'image'] as const) : (['text'] as const),
    isDefault: index === 0
  }));
  return {
    runtimeId,
    executablePath: runtime.executablePath,
    executableVersion: runtime.version,
    checkedAt: now,
    models,
    auth: { providerId: 'opencode', status: 'present' }
  };
}

function connectionsPage(resources: readonly ResourceSummary[] = []) {
  return render(
    <ConnectionsPage
      credentials={[credential]}
      configs={[config]}
      runtimes={[runtime]}
      roles={[role]}
      resources={resources}
      loading={false}
      error={null}
      onRetry={() => undefined}
      onChanged={() => undefined}
      onMemoryChanged={() => undefined}
      onRolesChanged={() => undefined}
      onReloadResources={() => undefined}
    />
  );
}

beforeEach(() => {
  window.history.replaceState({}, '', '/connections');
  for (const mock of Object.values(api)) mock.mockReset();
  api.getMcpDefinition.mockResolvedValue({ definition: mcpDefinition, digest: 'digest-3', credentialIds: [credentialId] });
  api.probeMcp.mockResolvedValue({
    ok: true,
    transport: 'stdio',
    latencyMs: 12,
    tools: [{ name: 'read_file' }]
  });
  api.createResource.mockImplementation(async (draft: { name: string }) => ({
    ...mcpResource(),
    resourceId: draft.name === 'alpha' ? 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' : 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    name: draft.name,
    revision: 1,
    package: undefined
  }));
  api.saveMcpDefinition.mockImplementation(async (id: string, expectedRevision: number) =>
    mcpResource({
      resourceId: id,
      name: id.startsWith('aaaa') ? 'alpha' : id.startsWith('bbbb') ? 'beta' : 'filesystem',
      revision: expectedRevision + 1
    })
  );
  api.parseMcpJson.mockResolvedValue({
    servers: [
      { name: 'alpha', definition: mcpDefinition, formattedJson: '{}' },
      { name: 'beta', definition: httpDefinition, formattedJson: '{}' }
    ]
  });
  api.archiveResource.mockResolvedValue(mcpResource({ archived: true }));
  api.updateRole.mockImplementation(async (_id: string, expectedRevision: number, draft: { resources?: unknown }) => ({
    ...role,
    revision: expectedRevision + 1,
    resources: draft.resources ?? role.resources
  }));
  api.getRole.mockResolvedValue(role);
  api.listMemoryConnections.mockResolvedValue([]);
  api.runtimeKindUsage.mockResolvedValue(emptyUsage);
  api.nativeStatus.mockResolvedValue(nativeStatus());
  api.listInteractiveTerminals.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  window.history.replaceState({}, '', '/');
  vi.clearAllMocks();
});

describe('NCS-M2 connections studio', () => {
  it('defaults to MCP services and keeps a stable primary action across all three tabs', async () => {
    const user = userEvent.setup();
    connectionsPage([mcpResource()]);
    expect(screen.getByRole('tab', { name: 'MCP 服务' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(screen.getByRole('button', { name: '添加 MCP 服务' })).toBeVisible();
    expect(screen.queryByRole('button', { name: '运行时目录' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'API 密钥' }));
    expect(screen.getByRole('button', { name: '新建密钥' })).toBeVisible();
    await user.click(screen.getByRole('tab', { name: '记忆连接' }));
    expect(screen.getAllByRole('button', { name: '新建记忆连接' }).length).toBeGreaterThan(0);
    await user.click(screen.getByRole('tab', { name: 'MCP 服务' }));
    expect(screen.getByRole('button', { name: '添加 MCP 服务' })).toBeVisible();
  });

  it('shows command summary and controlled-secret pill, assigns agents and archives from the MCP row', async () => {
    const user = userEvent.setup();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const onReload = vi.fn();
    const onRolesChanged = vi.fn();
    render(
      <ConnectionsMcpPanel
        resources={[mcpResource()]}
        credentials={[credential]}
        roles={[role]}
        onReloadResources={onReload}
        onRolesChanged={onRolesChanged}
      />
    );
    expect(await screen.findByText('npx -y @modelcontextprotocol/server-filesystem .')).toBeVisible();
    expect(screen.getByText('含受控密钥')).toBeVisible();
    expect(screen.getByRole('button', { name: '1 个智能体使用「filesystem」，打开分配' })).toBeVisible();
    await user.click(
      screen.getByRole('button', { name: '1 个智能体使用「filesystem」，打开分配' })
    );
    expect(screen.getByRole('dialog', { name: '分配「filesystem」给智能体' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: '取消' }));

    await user.click(screen.getByRole('button', { name: '归档' }));
    await waitFor(() => expect(api.archiveResource).toHaveBeenCalledWith(mcpId, 3));
    expect(onReload).toHaveBeenCalled();
    confirm.mockRestore();
  });

  it('filters archived MCP services as read-only without assignment', async () => {
    const user = userEvent.setup();
    render(
      <ConnectionsMcpPanel
        resources={[mcpResource({ archived: true })]}
        credentials={[credential]}
        roles={[role]}
      />
    );
    await user.click(screen.getByRole('tab', { name: /已归档/ }));
    expect(screen.getByText('filesystem')).toBeVisible();
    expect(screen.getByText('只读')).toBeVisible();
    expect(screen.queryByRole('button', { name: /打开分配/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '编辑' })).not.toBeInTheDocument();
  });

  it('probes every visible MCP service from the toolbar', async () => {
    const user = userEvent.setup();
    const second = mcpResource({
      resourceId: '66666666-6666-4666-8666-666666666666',
      name: 'remote',
      package: {
        format: 'workbench-mcp-v1',
        transport: 'http',
        enabled: true,
        digest: 'digest-http',
        credentialIds: []
      }
    });
    render(
      <ConnectionsMcpPanel
        resources={[mcpResource(), second]}
        credentials={[credential]}
        roles={[role]}
      />
    );
    await screen.findByText('filesystem');
    await user.click(screen.getByRole('button', { name: /全部测试连接/ }));
    await waitFor(() => expect(api.probeMcp).toHaveBeenCalledTimes(2));
    expect(await screen.findAllByText(/✓ 1 个工具 · 12 ms/)).toHaveLength(2);
  });

  it('aborts in-flight probes on unmount and stops the batch loop', async () => {
    const user = userEvent.setup();
    const second = mcpResource({
      resourceId: '66666666-6666-4666-8666-666666666666',
      name: 'remote'
    });
    api.probeMcp.mockImplementation(
      (_body: unknown, signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')));
        })
    );
    const { unmount } = render(
      <ConnectionsMcpPanel
        resources={[mcpResource(), second]}
        credentials={[credential]}
        roles={[role]}
      />
    );
    await screen.findByText('filesystem');
    await user.click(screen.getByRole('button', { name: /全部测试连接/ }));
    await waitFor(() => expect(api.probeMcp).toHaveBeenCalledTimes(1));
    const signal = api.probeMcp.mock.calls[0]?.[1] as AbortSignal;
    expect(signal.aborted).toBe(false);
    unmount();
    expect(signal.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(api.probeMcp).toHaveBeenCalledTimes(1);
  });

  it('scopes probe results by resource revision', async () => {
    const user = userEvent.setup();
    api.probeMcp.mockResolvedValueOnce({
      ok: false,
      transport: 'stdio',
      latencyMs: 0,
      tools: [],
      error: { code: 'probe_failed', message: '旧修订失败' }
    });
    const { rerender } = render(
      <ConnectionsMcpPanel resources={[mcpResource()]} credentials={[credential]} roles={[role]} />
    );
    await screen.findByText('filesystem');
    await user.click(screen.getByRole('button', { name: '测试连接' }));
    expect(await screen.findByText('旧修订失败')).toBeVisible();
    rerender(
      <ConnectionsMcpPanel
        resources={[mcpResource({ revision: 4 })]}
        credentials={[credential]}
        roles={[role]}
      />
    );
    await waitFor(() => expect(screen.queryByText('旧修订失败')).not.toBeInTheDocument());
    expect(
      await screen.findByText('npx -y @modelcontextprotocol/server-filesystem .')
    ).toBeVisible();
  });

  it('retries a transient definition read after resources refresh', async () => {
    api.getMcpDefinition.mockReset();
    api.getMcpDefinition
      .mockRejectedValueOnce(new Error('瞬态读取失败'))
      .mockResolvedValue({
        definition: mcpDefinition,
        digest: 'digest-3',
        credentialIds: [credentialId]
      });
    const { rerender } = render(
      <ConnectionsMcpPanel
        resources={[mcpResource({ revision: 5 })]}
        credentials={[credential]}
        roles={[role]}
      />
    );
    await screen.findByText('瞬态读取失败');
    rerender(
      <ConnectionsMcpPanel
        resources={[mcpResource({ revision: 5 })]}
        credentials={[credential]}
        roles={[role]}
      />
    );
    await waitFor(() => expect(api.getMcpDefinition).toHaveBeenCalledTimes(2));
    expect(
      await screen.findByText('npx -y @modelcontextprotocol/server-filesystem .')
    ).toBeVisible();
  });

  it('hides assignment when the role list is not verified', async () => {
    render(
      <ConnectionsMcpPanel
        resources={[mcpResource()]}
        credentials={[credential]}
        roles={[role]}
        rolesError="角色列表不可用"
      />
    );
    expect(await screen.findByText('角色列表不可用', { exact: false })).toBeVisible();
    expect(screen.getByText('1 个智能体')).toBeVisible();
    expect(screen.queryByRole('button', { name: /打开分配/ })).not.toBeInTheDocument();
  });

  it('surfaces a non-blocking warning when mounted-agent sync fails after save', async () => {
    const user = userEvent.setup();
    api.updateRole.mockRejectedValueOnce(new Error('sync failed'));
    render(
      <ConnectionsMcpPanel
        resources={[mcpResource()]}
        credentials={[credential]}
        roles={[role]}
      />
    );
    await screen.findByText('filesystem');
    await user.click(screen.getByRole('button', { name: '编辑' }));
    const dialog = await screen.findByRole('dialog');
    const command = await within(dialog).findByLabelText('启动命令');
    fireEvent.change(command, { target: { value: 'npx -y updated' } });
    await user.click(within(dialog).getByRole('button', { name: '保存' }));
    expect(
      await screen.findByText(/MCP 服务已保存，但部分已挂载智能体未能自动升级/)
    ).toBeVisible();
  });

  it('shows an unverified reference count when resources fail to load', async () => {
    const user = userEvent.setup();
    window.history.replaceState({}, '', '/connections?view=credentials');
    render(
      <ConnectionsPage
        credentials={[credential]}
        configs={[config]}
        resources={[]}
        resourcesError="资源加载失败"
        loading={false}
        error={null}
        onRetry={() => undefined}
        onChanged={() => undefined}
      />
    );
    await screen.findByText('mcp-token');
    expect(screen.getByText('引用未核验')).toBeVisible();
    expect(screen.queryByText('未被引用')).not.toBeInTheDocument();
    await user.type(screen.getByRole('searchbox', { name: '搜索连接' }), 'MCP 专属');
    expect(screen.getByText('mcp-token')).toBeVisible();
  });

  it('invalidates a stale JSON preview request after switching to the form tab', async () => {
    const user = userEvent.setup();
    let resolvePreview:
      | ((value: {
          servers: readonly { name: string; definition: McpDefinition; formattedJson: string }[];
        }) => void)
      | undefined;
    api.parseMcpJson
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePreview = resolve;
          })
      )
      .mockResolvedValue({
        servers: [{ name: 'alpha', definition: mcpDefinition, formattedJson: '{}' }]
      });
    render(
      <McpServerDialog
        credentials={[credential]}
        roles={[role]}
        onClose={() => undefined}
        onSaved={() => undefined}
      />
    );
    await user.click(screen.getByRole('tab', { name: 'JSON 配置' }));
    fireEvent.change(screen.getByLabelText('MCP JSON 配置'), {
      target: {
        value: JSON.stringify({
          mcpServers: {
            alpha: { command: 'npx', args: ['alpha'] },
            beta: { url: 'https://example.com/mcp' }
          }
        })
      }
    });
    await waitFor(() => expect(api.parseMcpJson).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole('tab', { name: '表单配置' }));
    await waitFor(() => expect(api.parseMcpJson).toHaveBeenCalledTimes(2));
    await act(async () => {
      resolvePreview?.({
        servers: [
          { name: 'alpha', definition: mcpDefinition, formattedJson: '{}' },
          { name: 'beta', definition: httpDefinition, formattedJson: '{}' }
        ]
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText('已识别 2 个 MCP 服务')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(api.createResource).toHaveBeenCalledTimes(1));
  });

  it('keeps multi-service probe results visible after switching to the form tab', async () => {
    const user = userEvent.setup();
    render(
      <McpServerDialog
        credentials={[credential]}
        roles={[role]}
        onClose={() => undefined}
        onSaved={() => undefined}
      />
    );
    await user.click(screen.getByRole('tab', { name: 'JSON 配置' }));
    fireEvent.change(screen.getByLabelText('MCP JSON 配置'), {
      target: {
        value: JSON.stringify({
          mcpServers: {
            alpha: { command: 'npx', args: ['alpha'] },
            beta: { url: 'https://example.com/mcp' }
          }
        })
      }
    });
    expect(await screen.findByText('已识别 2 个 MCP 服务')).toBeVisible();
    await user.click(screen.getByRole('tab', { name: '表单配置' }));
    expect(screen.getByText('已识别 2 个 MCP 服务')).toBeVisible();
    await user.click(screen.getByRole('button', { name: /测试连接/ }));
    await waitFor(() =>
      expect(screen.getAllByText(/✓ 1 个工具 · 12 ms/)).toHaveLength(2)
    );
    expect(api.probeMcp).toHaveBeenCalledTimes(2);
  });

  it('previews, probes and batch-creates multiple JSON MCP services', async () => {
    const user = userEvent.setup();
    const onSaved = vi.fn();
    render(
      <McpServerDialog
        credentials={[credential]}
        roles={[role]}
        onClose={() => undefined}
        onSaved={onSaved}
      />
    );
    await user.click(screen.getByRole('tab', { name: 'JSON 配置' }));
    fireEvent.change(screen.getByLabelText('MCP JSON 配置'), {
      target: {
        value: JSON.stringify({
          mcpServers: {
            alpha: { command: 'npx', args: ['alpha'] },
            beta: { url: 'https://example.com/mcp' }
          }
        })
      }
    });
    expect(await screen.findByText('已识别 2 个 MCP 服务')).toBeVisible();
    expect(screen.getByText('alpha')).toBeVisible();
    expect(screen.getByText('beta')).toBeVisible();
    expect(screen.getAllByText('https://example.com/mcp').length).toBeGreaterThan(0);
    await user.click(screen.getByRole('button', { name: /测试连接/ }));
    await waitFor(() =>
      expect(screen.getAllByText(/✓ 1 个工具 · 12 ms/)).toHaveLength(2)
    );
    expect(api.probeMcp).toHaveBeenCalledTimes(2);
    await user.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(api.createResource).toHaveBeenCalledTimes(2));
    expect(api.saveMcpDefinition).toHaveBeenCalledTimes(2);
    expect(onSaved).toHaveBeenCalledWith(
      expect.objectContaining({ resources: expect.any(Array) })
    );
  });

  it('syncs mounted agents after editing an existing shared MCP definition', async () => {
    const user = userEvent.setup();
    const onSaved = vi.fn();
    const editingRole = { ...role, resources: [{ resourceId: mcpId, revision: 2 }] };
    render(
      <McpServerDialog
        resource={mcpResource()}
        credentials={[credential]}
        roles={[editingRole]}
        onClose={() => undefined}
        onSaved={onSaved}
      />
    );
    await screen.findByRole('button', { name: '保存' });
    await waitFor(() => expect(api.getMcpDefinition).toHaveBeenCalled());
    const command = screen.getByLabelText('启动命令');
    fireEvent.change(command, { target: { value: 'npx -y server updated' } });
    await user.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(api.saveMcpDefinition).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(api.updateRole).toHaveBeenCalledWith(role.roleId, role.revision, {
        resources: [{ resourceId: mcpId, revision: 4 }]
      })
    );
    expect(onSaved).toHaveBeenCalled();
  });

  it('excludes the current role from MCP revision sync in a single-agent context', async () => {
    const user = userEvent.setup();
    const otherRole = {
      ...role,
      roleId: '88888888-8888-4888-8888-888888888888',
      name: '其他挂载智能体',
      resources: [{ resourceId: mcpId, revision: 2 }]
    };
    api.updateRole.mockResolvedValue({ ...otherRole, revision: 2 });
    render(
      <McpServerDialog
        role={role}
        resource={mcpResource()}
        credentials={[credential]}
        roles={[role, otherRole]}
        onClose={() => undefined}
        onSaved={() => undefined}
      />
    );
    await screen.findByRole('button', { name: '保存并挂载' });
    await waitFor(() => expect(api.getMcpDefinition).toHaveBeenCalled());
    fireEvent.change(screen.getByLabelText('启动命令'), {
      target: { value: 'npx -y server updated' }
    });
    await user.click(screen.getByRole('button', { name: '保存并挂载' }));
    await waitFor(() =>
      expect(api.updateRole).toHaveBeenCalledWith(otherRole.roleId, otherRole.revision, {
        resources: [{ resourceId: mcpId, revision: 4 }]
      })
    );
    expect(api.updateRole).not.toHaveBeenCalledWith(
      role.roleId,
      expect.anything(),
      expect.anything()
    );
  });
});

describe('NCS-M2 runtimes studio', () => {
  it('shows ready dots, agent counts, linked agents, preset creation and model search without config-directory link', async () => {
    const user = userEvent.setup();
    window.history.replaceState({}, '', '/runtimes');
    const onCreate = vi.fn();
    const onOpenRole = vi.fn();
    render(
      <RuntimesPage
        runtimes={[runtime]}
        configs={[config]}
        roles={[role]}
        runtimeStatuses={{ [runtimeId]: nativeStatus() }}
        onRuntimeStatusUpdated={() => undefined}
        onCreateAgentForRuntime={onCreate}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onOpenRuntime={() => undefined}
        onOpenRole={onOpenRole}
        onChanged={() => undefined}
      />
    );
    expect(screen.getByLabelText('已就绪')).toBeVisible();
    expect(screen.getByText('1 个智能体')).toBeVisible();
    expect(screen.getByText('使用此运行环境的智能体')).toBeVisible();
    expect(screen.getByText('工作室智能体')).toBeVisible();
    await user.click(screen.getByRole('button', { name: /用此 CLI 新建智能体/ }));
    expect(onCreate).toHaveBeenCalledWith(runtimeId);
    await user.click(screen.getByRole('button', { name: /工作室智能体/ }));
    expect(onOpenRole).toHaveBeenCalledWith(roleId);

    await user.click(screen.getByRole('button', { name: /诊断与安装能力/ }));
    expect(screen.queryByRole('button', { name: '全部运行配置' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '检查账号与配额' }));
    expect(await screen.findByText('本机模型目录')).toBeVisible();
    expect(screen.getByText('8 个模型')).toBeVisible();
    const search = screen.getByRole('searchbox', { name: '搜索模型' });
    await user.type(search, 'Model 7');
    expect(screen.getByText('Model 7')).toBeVisible();
    expect(screen.queryByText('Model 1')).not.toBeInTheDocument();
  });

  it('does not fabricate an empty linked-agent card when roles are omitted', async () => {
    render(
      <RuntimeWorkspacePane
        runtime={runtime}
        configs={[config]}
        credentials={[]}
      />
    );
    await screen.findByRole('button', { name: '检查账号与配额' });
    expect(screen.queryByText('使用此运行环境的智能体')).not.toBeInTheDocument();
    expect(screen.queryByText(/还没有智能体绑定/)).not.toBeInTheDocument();
  });

  it('renders custom actor avatars in the chat mini rail and agent-grouped sidebar', () => {
    const { container } = render(
      <ChatLeftMiniRail
        roles={[role]}
        configs={[config]}
        runtimes={[runtime]}
        onExpand={() => undefined}
      />
    );
    expect(container.querySelector('.actor-avatar')?.textContent).toBe('🛠️');
    cleanup();
    const sidebar = render(
      <WorkbenchSidebar
        active="chats"
        roles={[role]}
        configs={[config]}
        runtimes={[runtime]}
        grouping="by-agent"
        onOpenChats={() => undefined}
        onOpenRoles={() => undefined}
        onOpenSkills={() => undefined}
        onOpenRuntimes={() => undefined}
        onOpenConnections={() => undefined}
      />
    );
    expect(sidebar.container.querySelector('.actor-avatar')?.textContent).toBe('🛠️');
  });

  it('renders terminal rows without a bare table or horizontal layout assumptions', async () => {
    api.listInteractiveTerminals.mockResolvedValue([
      {
        terminalId: '99999999-9999-4999-8999-999999999999',
        runtimeId,
        runtimeKind: 'codex',
        workspaceDirectory: '/tmp/wb-project',
        generation: 1,
        identity: { coreId: 'core-1', address: 't1', pid: 41001, createdMs: 1700000000000 },
        state: 'live',
        cols: 100,
        rows: 30,
        nativeStatus: 'idle',
        turn: 0,
        exitCode: null,
        signal: null,
        exitReason: null,
        control: null,
        createdAt: now,
        closedAt: null
      }
    ]);
    render(
      <TerminalsListPage
        runtimes={[runtime]}
        onOpenTerminal={() => undefined}
        onOpenRuntimes={() => undefined}
      />
    );
    expect((await screen.findAllByText(/wb-project/)).length).toBeGreaterThan(0);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '打开' })).toBeVisible();
  });
});
