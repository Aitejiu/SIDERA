// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../src/shared/api/client.js';
import { placeRuntimeHandoffs } from '../src/features/chat/chatRecords.js';
import type {
  ChatRecord,
  ResourceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeStatus
} from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  getRole: vi.fn(),
  updateRole: vi.fn(),
  createRole: vi.fn(),
  createRuntimeConfig: vi.fn(),
  nativeStatus: vi.fn(),
  listHostDiscoveredSkills: vi.fn(),
  importHostSkills: vi.fn(),
  probeMcp: vi.fn(),
  parseMcpJson: vi.fn(),
  formatMcpJson: vi.fn(),
  createResource: vi.fn(),
  updateResource: vi.fn(),
  saveMcpDefinition: vi.fn(),
  getMcpDefinition: vi.fn(),
  listMemoryConnections: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      ...api
    }
  };
});

const { useRoleAutoSaveQueue } = await import(
  '../src/features/roles/useRoleAutoSaveQueue.js'
);
const { RoleDetailPage } = await import('../src/features/roles/RoleDetailPage.js');
const { RoleSkillsTab } = await import('../src/features/roles/RoleSkillsTab.js');
const { RoleMcpTab } = await import('../src/features/roles/RoleMcpTab.js');
const { NewAgentDialog } = await import('../src/features/roles/NewAgentDialog.js');
const { HostSkillsImportDialog } = await import(
  '../src/features/roles/HostSkillsImportDialog.js'
);
const { McpServerDialog } = await import('../src/features/roles/McpServerDialog.js');
const { RuntimeBrandIcon } = await import('../src/features/runtimes/RuntimeBrandIcon.js');
const { setGlobalRuntimeBrands, setGlobalRuntimeTheme } = await import(
  '../src/features/runtimes/runtimeCatalog.js'
);
const { ChatTrajectoryView } = await import('../src/features/chat/ChatTrajectoryView.js');

const at = '2026-12-07T00:00:00.000Z';

const skill: ResourceSummary = {
  resourceId: '11111111-1111-4111-8111-111111111111',
  kind: 'skill',
  name: 'Release Audit',
  description: '发布审查清单',
  revision: 3,
  createdAt: at,
  updatedAt: at,
  archived: false,
  ownership: { kind: 'shared' },
  configuration: {},
  missing: [],
  runnable: true
};

function role(overrides: Partial<RoleSummary> = {}): RoleSummary {
  return {
    roleId: '22222222-2222-4222-8222-222222222222',
    name: '审查助手',
    description: '找回归风险',
    instructions: '',
    revision: 1,
    createdAt: at,
    updatedAt: at,
    archived: false,
    runtimeConfigId: '33333333-3333-4333-8333-333333333333',
    model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
    thinking: { variant: 'high' },
    resources: [],
    missing: [],
    runnable: true,
    ...overrides
  };
}

const config: RuntimeConfigSummary = {
  runtimeConfigId: '33333333-3333-4333-8333-333333333333',
  name: '默认配置',
  description: '',
  runtimeId: '44444444-4444-4444-8444-444444444444',
  revision: 1,
  createdAt: at,
  updatedAt: at,
  archived: false,
  authSource: 'native_current',
  credentialIds: [],
  missing: [],
  runnable: true
};

const openCodeRuntime: RuntimeInstallation = {
  runtimeId: config.runtimeId!,
  kind: 'opencode',
  executablePath: '/opt/opencode',
  version: 'v2.3.2',
  capabilities: {
    execution: { status: 'supported', reasonCode: 'ok', constraints: {} },
    resources: {
      status: 'supported',
      reasonCode: 'ok',
      constraints: { mcpTransports: ['stdio', 'http'] }
    }
  },
  registeredAt: at
};

const codexRuntime: RuntimeInstallation = {
  runtimeId: '55555555-5555-4555-8555-555555555555',
  kind: 'codex',
  executablePath: '/opt/codex',
  version: 'v6.2.0',
  capabilities: {
    execution: { status: 'supported', reasonCode: 'ok', constraints: {} },
    resources: {
      status: 'supported',
      reasonCode: 'ok',
      constraints: { mcpTransports: ['stdio', 'http'] }
    }
  },
  registeredAt: at
};

const status = (runtimeId: string): RuntimeNativeStatus => ({
  runtimeId,
  executablePath: runtimeId === openCodeRuntime.runtimeId ? '/opt/opencode' : '/opt/codex',
  executableVersion: runtimeId === openCodeRuntime.runtimeId ? 'v2.3.2' : 'v6.2.0',
  checkedAt: at,
  models: [{ providerId: 'p', modelId: 'm', isDefault: true }],
  auth: { providerId: 'p', status: 'present' }
});

beforeEach(() => {
  api.getRole.mockResolvedValue(role());
  api.updateRole.mockImplementation(async (_roleId: string, _revision: number, draft: Partial<RoleSummary>) => ({
    ...role(),
    ...draft,
    revision: 2
  }));
  api.nativeStatus.mockImplementation(async (runtimeId: string) => status(runtimeId));
  api.createRuntimeConfig.mockResolvedValue({
    ...config,
    runtimeConfigId: '66666666-6666-4666-8666-666666666666',
    runtimeId: codexRuntime.runtimeId,
    revision: 1
  });
  api.createRole.mockResolvedValue(role());
  api.listHostDiscoveredSkills.mockResolvedValue([
    {
      key: 'host:release-audit',
      name: 'Release Audit',
      skillSlug: 'release-audit',
      description: '发布审查清单',
      sources: ['/Users/test/.agents/skills/release-audit'],
      fileCount: 2,
      totalBytes: 1024,
      packageHash: 'hash',
      importable: true,
      status: 'new'
    }
  ]);
  api.importHostSkills.mockResolvedValue({
    imported: [skill],
    role: role({ resources: [{ resourceId: skill.resourceId, revision: skill.revision }] })
  });
  api.parseMcpJson.mockResolvedValue({
    servers: [
      {
        name: 'filesystem',
        definition: {
          format: 'sidera-mcp-v1',
          transport: 'stdio',
          enabled: true,
          command: ['npx', '-y', '@modelcontextprotocol/server-filesystem', '.']
        },
        formattedJson: '{}'
      }
    ]
  });
  api.formatMcpJson.mockResolvedValue({ json: '{"mcpServers":{}}' });
  api.probeMcp.mockResolvedValue({
    ok: true,
    transport: 'stdio',
    latencyMs: 12,
    protocolVersion: '2025-03-26',
    tools: [{ name: 'read_file', description: '读取文件' }]
  });
  api.createResource.mockResolvedValue({
    ...skill,
    resourceId: '77777777-7777-4777-8777-777777777777',
    kind: 'mcp',
    name: 'filesystem',
    description: ''
  });
  api.updateResource.mockImplementation(
    async (resourceId: string, _revision: number, draft: { name?: string }) => ({
      ...skill,
      resourceId,
      kind: 'mcp',
      name: draft.name ?? 'filesystem',
      revision: 4
    })
  );
  api.saveMcpDefinition.mockResolvedValue({
    ...skill,
    resourceId: '77777777-7777-4777-8777-777777777777',
    kind: 'mcp',
    name: 'filesystem',
    revision: 2
  });
  api.listMemoryConnections.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function QueueHarness({ initial }: { readonly initial: RoleSummary }) {
  const queue = useRoleAutoSaveQueue({
    role: initial,
    debounceMs: 1_000,
    onRoleChanged: () => undefined
  });
  return (
    <div>
      <span data-testid="name">{queue.role.name}</span>
      <span data-testid="description">{queue.role.description}</span>
      <span data-testid="resources">
        {queue.role.resources.map((ref) => ref.resourceId).join(',')}
      </span>
      <button type="button" onClick={() => queue.patch({ name: '新名字' })}>
        rename
      </button>
      <button type="button" onClick={() => queue.patch({ name: '最新名字' })}>
        renameV2
      </button>
      <button type="button" onClick={() => queue.patch({ description: '新简介' })}>
        describe
      </button>
      <button
        type="button"
        onClick={() =>
          queue.setResourceEnabled({ resourceId: skill.resourceId, revision: skill.revision }, true)
        }
      >
        toggle
      </button>
      <button type="button" onClick={() => void queue.flush()}>
        flush
      </button>
      <button type="button" onClick={() => queue.retry()}>
        retry
      </button>
      <button
        type="button"
        onClick={() =>
          queue.adoptRole({ ...initial, description: '外部刷新', revision: 5 })
        }
      >
        adopt
      </button>
      <span data-testid="status">{queue.status}</span>
    </div>
  );
}

describe('useRoleAutoSaveQueue', () => {
  it('serializes a debounced rename and an immediate skill toggle through the same revision lane', async () => {
    const user = userEvent.setup();
    render(<QueueHarness initial={role()} />);
    await user.click(screen.getByRole('button', { name: 'rename' }));
    await user.click(screen.getByRole('button', { name: 'toggle' }));
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(1));
    expect(api.updateRole).toHaveBeenNthCalledWith(
      1,
      role().roleId,
      1,
      expect.objectContaining({
        name: '新名字',
        resources: [{ resourceId: skill.resourceId, revision: skill.revision }]
      })
    );
    expect(screen.getByTestId('name')).toHaveTextContent('新名字');
    expect(screen.getByTestId('resources')).toHaveTextContent(skill.resourceId);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('saved'));
  });

  it('retries a 409 from the latest revision without rolling back the optimistic field', async () => {
    const user = userEvent.setup();
    api.updateRole
      .mockRejectedValueOnce(new ApiError(409, 'revision_conflict', 'conflict'))
      .mockResolvedValueOnce(role({ name: '新名字', description: '外部改动', revision: 3 }));
    api.getRole.mockResolvedValue(role({ revision: 2, description: '外部改动' }));
    render(<QueueHarness initial={role()} />);
    await user.click(screen.getByRole('button', { name: 'rename' }));
    await user.click(screen.getByRole('button', { name: 'flush' }));
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(2));
    expect(api.getRole).toHaveBeenCalledWith(role().roleId);
    expect(api.updateRole).toHaveBeenNthCalledWith(
      2,
      role().roleId,
      2,
      expect.objectContaining({ name: '新名字' })
    );
    expect(screen.getByTestId('description')).toHaveTextContent('外部改动');
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('saved'));
  });

  it('keeps a later edit that arrives while the first save is in flight', async () => {
    const user = userEvent.setup();
    let resolveFirst: (value: RoleSummary) => void = () => undefined;
    api.updateRole
      .mockImplementationOnce(
        () =>
          new Promise<RoleSummary>((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockResolvedValueOnce(role({ name: '新名字', description: '新简介', revision: 3 }));
    render(<QueueHarness initial={role()} />);
    await user.click(screen.getByRole('button', { name: 'rename' }));
    await user.click(screen.getByRole('button', { name: 'toggle' }));
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole('button', { name: 'describe' }));
    expect(screen.getByTestId('description')).toHaveTextContent('新简介');
    resolveFirst(role({ name: '新名字', revision: 2 }));
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(2));
    expect(api.updateRole).toHaveBeenNthCalledWith(
      2,
      role().roleId,
      2,
      expect.objectContaining({ description: '新简介' })
    );
    expect(screen.getByTestId('name')).toHaveTextContent('新名字');
  });

  it('rolls back a failed field, keeps it visible, and retries it on demand', async () => {
    const user = userEvent.setup();
    api.updateRole
      .mockRejectedValueOnce(new ApiError(500, 'internal_error', '保存失败'))
      .mockResolvedValueOnce(role({ name: '新名字', revision: 2 }));
    render(<QueueHarness initial={role()} />);
    await user.click(screen.getByRole('button', { name: 'rename' }));
    await user.click(screen.getByRole('button', { name: 'flush' }));
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('error'));
    expect(screen.getByTestId('name')).toHaveTextContent('审查助手');
    await user.click(screen.getByRole('button', { name: 'retry' }));
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(2));
    expect(api.updateRole).toHaveBeenNthCalledWith(
      2,
      role().roleId,
      1,
      expect.objectContaining({ name: '新名字' })
    );
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('saved'));
    expect(screen.getByTestId('name')).toHaveTextContent('新名字');
  });

  it('does not fake a saving state when retry has no pending work', async () => {
    const user = userEvent.setup();
    render(<QueueHarness initial={role()} />);
    await user.click(screen.getByRole('button', { name: 'retry' }));
    expect(screen.getByTestId('status')).toHaveTextContent('idle');
    expect(api.updateRole).not.toHaveBeenCalled();
  });

  it('keeps the in-flight optimistic patch visible across an external adoptRole', async () => {
    const user = userEvent.setup();
    let resolveFirst: (value: RoleSummary) => void = () => undefined;
    api.updateRole.mockImplementationOnce(
      () =>
        new Promise<RoleSummary>((resolve) => {
          resolveFirst = resolve;
        })
    );
    render(<QueueHarness initial={role()} />);
    await user.click(screen.getByRole('button', { name: 'rename' }));
    await user.click(screen.getByRole('button', { name: 'toggle' }));
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole('button', { name: 'adopt' }));
    expect(screen.getByTestId('name')).toHaveTextContent('新名字');
    expect(screen.getByTestId('description')).toHaveTextContent('外部刷新');
    resolveFirst(role({ name: '新名字', revision: 2 }));
    await waitFor(() =>
      expect(screen.getByTestId('status')).toHaveTextContent('saved')
    );
  });

  it('retries with the newest edit after two consecutive save failures', async () => {
    const user = userEvent.setup();
    let rejectFirst: (error: unknown) => void = () => undefined;
    api.updateRole
      .mockImplementationOnce(
        () =>
          new Promise<RoleSummary>((_resolve, reject) => {
            rejectFirst = reject;
          })
      )
      .mockRejectedValueOnce(new Error('第二次保存失败'))
      .mockResolvedValueOnce(role({ name: '最新名字', revision: 3 }));
    render(<QueueHarness initial={role()} />);
    await user.click(screen.getByRole('button', { name: 'rename' }));
    await user.click(screen.getByRole('button', { name: 'toggle' }));
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole('button', { name: 'renameV2' }));
    rejectFirst(new Error('第一次保存失败'));
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(2), {
      timeout: 3_000
    });
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('error'));
    await user.click(screen.getByRole('button', { name: 'retry' }));
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(3));
    expect(api.updateRole.mock.calls[2]![2]).toEqual(
      expect.objectContaining({ name: '最新名字' })
    );
    await waitFor(() =>
      expect(screen.getByTestId('status')).toHaveTextContent('saved')
    );
    expect(screen.getByTestId('name')).toHaveTextContent('最新名字');
  });
});

describe('RoleDetailPage four surfaces', () => {
  const props = {
    configs: [config],
    roles: [role()],
    runtimes: [openCodeRuntime, codexRuntime],
    credentials: [],
    resources: [skill],
    resourcesError: null,
    chats: [],
    onBack: () => undefined,
    onOpenChat: () => undefined,
    onChatWithRole: () => undefined,
    onRoleChanged: () => undefined,
    onObjectTitle: () => undefined
  };

  it('shows four intent tabs and no revision numbers or manual save bar', async () => {
    render(<RoleDetailPage roleId={role().roleId} {...props} />);
    expect(await screen.findByRole('heading', { name: '审查助手' })).toBeVisible();
    for (const name of [/通用与模型/, /角色指令/, /^技能/, /MCP 服务/]) {
      expect(screen.getByRole('tab', { name })).toBeVisible();
    }
    expect(screen.queryByText(/r1|r2|修订/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /保存/ })).not.toBeInTheDocument();
  });

  it('switches runtime, creates a dedicated config and clears the old model/thinking', async () => {
    const user = userEvent.setup();
    const updated = role({
      revision: 2,
      runtimeConfigId: '66666666-6666-4666-8666-666666666666',
      model: { providerId: 'p', modelId: 'm' },
      thinking: undefined
    });
    api.updateRole.mockResolvedValue(updated);
    render(<RoleDetailPage roleId={role().roleId} {...props} />);
    await screen.findByRole('heading', { name: '审查助手' });
    await user.click(screen.getByRole('combobox', { name: '运行环境' }));
    await user.click(await screen.findByRole('option', { name: /Codex/ }));
    await waitFor(() => expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1));
    expect(api.createRuntimeConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeId: codexRuntime.runtimeId,
        authSource: 'native_current'
      })
    );
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(1));
    expect(api.updateRole).toHaveBeenCalledWith(
      role().roleId,
      1,
      expect.objectContaining({
        runtimeConfigId: '66666666-6666-4666-8666-666666666666',
        thinking: null
      })
    );
  });

  it('rolls the name input back with the header after a failed save and retries from the inline action', async () => {
    const user = userEvent.setup();
    api.getRole.mockResolvedValue(role());
    api.updateRole
      .mockRejectedValueOnce(new ApiError(500, 'internal_error', '保存失败'))
      .mockResolvedValueOnce(role({ name: '新名字', revision: 2 }));
    render(<RoleDetailPage roleId={role().roleId} {...props} />);
    const input = await screen.findByRole('textbox', { name: '名称' });
    await user.clear(input);
    await user.type(input, '新名字');
    await user.tab();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /保存失败/ })).toBeVisible()
    );
    expect(screen.getByRole('heading', { name: '审查助手' })).toBeVisible();
    expect(screen.getByRole('textbox', { name: '名称' })).toHaveValue('审查助手');
    await user.click(screen.getByRole('button', { name: /保存失败/ }));
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(2));
    expect(api.updateRole).toHaveBeenNthCalledWith(
      2,
      role().roleId,
      1,
      expect.objectContaining({ name: '新名字' })
    );
    expect(await screen.findByRole('heading', { name: '新名字' })).toBeVisible();
    await waitFor(() => expect(screen.getByText('✓ 已保存')).toBeVisible());
  });

  it('duplicates with the template config and respects 仅创建 without opening a chat', async () => {
    const user = userEvent.setup();
    const onRoleCreated = vi.fn();
    const onChatWithRole = vi.fn();
    render(
      <RoleDetailPage
        roleId={role().roleId}
        {...props}
        onRoleCreated={onRoleCreated}
        onChatWithRole={onChatWithRole}
      />
    );
    await screen.findByRole('heading', { name: '审查助手' });
    await user.click(screen.getByRole('button', { name: '更多操作 审查助手' }));
    await user.click(screen.getByRole('menuitem', { name: '复制智能体' }));
    expect(await screen.findByRole('heading', { name: '复制智能体' })).toBeVisible();
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('textbox', { name: '名称' })).toHaveValue('审查助手 副本');
    await user.click(within(dialog).getByRole('button', { name: '仅创建' }));
    await waitFor(() => expect(onRoleCreated).toHaveBeenCalledTimes(1));
    expect(onRoleCreated).toHaveBeenCalledWith(
      expect.objectContaining({ name: '审查助手' }),
      expect.objectContaining({
        startChat: false,
        config: expect.objectContaining({
          runtimeConfigId: '66666666-6666-4666-8666-666666666666'
        })
      })
    );
    expect(onChatWithRole).not.toHaveBeenCalled();
  });
});

describe('RoleSkillsTab host import and switches', () => {
  it('imports host skills with the role id and mounts them through the queue', async () => {
    const user = userEvent.setup();
    const onRoleChanged = vi.fn();
    const setResourceEnabled = vi.fn();
    render(
      <RoleSkillsTab
        role={role()}
        runtime={openCodeRuntime}
        resources={[skill]}
        resourcesError={null}
        onRoleChanged={onRoleChanged}
        setResourceEnabled={setResourceEnabled}
      />
    );
    await user.click(screen.getByRole('button', { name: '从本机导入技能' }));
    expect((await screen.findAllByText('Release Audit')).length).toBeGreaterThan(1);
    expect(screen.getByText('已选 0 个')).toBeVisible();
    await user.click(screen.getByRole('checkbox', { name: /Release Audit/ }));
    expect(screen.getByText('已选 1 个')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '导入所选技能' }));
    await waitFor(() =>
      expect(api.importHostSkills).toHaveBeenCalledWith({
        keys: ['host:release-audit'],
        roleId: role().roleId
      })
    );
    expect(onRoleChanged).toHaveBeenCalledWith(
      expect.objectContaining({ roleId: role().roleId })
    );
  });

  it('toggles a bound skill through the shared serial queue', async () => {
    const user = userEvent.setup();
    const setResourceEnabled = vi.fn();
    render(
      <RoleSkillsTab
        role={role()}
        runtime={openCodeRuntime}
        resources={[skill]}
        resourcesError={null}
        onRoleChanged={() => undefined}
        setResourceEnabled={setResourceEnabled}
      />
    );
    await user.click(screen.getByRole('switch', { name: /挂载技能 Release Audit/ }));
    expect(setResourceEnabled).toHaveBeenCalledWith(
      { resourceId: skill.resourceId, revision: skill.revision },
      true
    );
  });
});

describe('McpServerDialog form/JSON duality', () => {
  it('still switches to JSON with an incomplete HTTP form and keeps the placeholder', async () => {
    const user = userEvent.setup();
    render(
      <McpServerDialog
        role={role()}
        credentials={[]}
        onClose={() => undefined}
        onSaved={() => undefined}
      />
    );
    await user.click(screen.getByRole('button', { name: 'HTTP' }));
    await user.click(screen.getByRole('tab', { name: 'JSON 配置' }));
    expect(screen.getByRole('tab', { name: 'JSON 配置' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    const editor = screen.getByRole('textbox', { name: 'MCP JSON 配置' });
    expect(editor).toHaveValue('');
    expect(editor).toHaveAttribute('placeholder', expect.stringContaining('"mcpServers"'));
  });

  it('persists a renamed existing MCP before saving the new definition revision', async () => {
    const user = userEvent.setup();
    const onSaved = vi.fn();
    const existing: ResourceSummary = {
      ...skill,
      resourceId: '88888888-8888-4888-8888-888888888888',
      kind: 'mcp',
      name: 'Old Name',
      revision: 3,
      package: {
        format: 'sidera-mcp-v1',
        transport: 'stdio',
        enabled: true,
        digest: 'sha256:old',
        credentialIds: []
      }
    };
    api.getMcpDefinition.mockResolvedValue({
      definition: {
        format: 'sidera-mcp-v1',
        transport: 'stdio',
        enabled: true,
        command: ['npx', '-y', 'server']
      },
      digest: 'sha256:old',
      credentialIds: []
    });
    api.saveMcpDefinition.mockResolvedValue({ ...existing, name: 'Renamed', revision: 5 });
    render(
      <McpServerDialog
        role={role()}
        resource={existing}
        credentials={[]}
        onClose={() => undefined}
        onSaved={onSaved}
      />
    );
    const nameInput = await screen.findByRole('textbox', { name: '服务名称' });
    await waitFor(() => expect(nameInput).toHaveValue('Old Name'));
    await user.clear(nameInput);
    await user.type(nameInput, 'Renamed');
    await user.click(screen.getByRole('button', { name: '保存并挂载' }));
    await waitFor(() => expect(api.updateResource).toHaveBeenCalledWith(
      existing.resourceId,
      3,
      { name: 'Renamed' }
    ));
    expect(api.saveMcpDefinition).toHaveBeenCalledWith(
      existing.resourceId,
      4,
      expect.objectContaining({
        definition: expect.objectContaining({ transport: 'stdio' })
      })
    );
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  });

  it('reuses the updated MCP revision after a failed definition save without re-sending the old name revision', async () => {
    const user = userEvent.setup();
    const onSaved = vi.fn();
    const existing: ResourceSummary = {
      ...skill,
      resourceId: '88888888-8888-4888-8888-888888888889',
      kind: 'mcp',
      name: 'Old Name',
      revision: 3,
      package: {
        format: 'sidera-mcp-v1',
        transport: 'stdio',
        enabled: true,
        digest: 'sha256:old',
        credentialIds: []
      }
    };
    const renamed = { ...existing, name: 'Renamed', revision: 4 };
    api.getMcpDefinition.mockResolvedValue({
      definition: {
        format: 'sidera-mcp-v1',
        transport: 'stdio',
        enabled: true,
        command: ['npx', '-y', 'server']
      },
      digest: 'sha256:old',
      credentialIds: []
    });
    api.updateResource.mockResolvedValue(renamed);
    api.saveMcpDefinition
      .mockRejectedValueOnce(new Error('definition write failed'))
      .mockResolvedValueOnce({ ...renamed, revision: 5 });
    render(
      <McpServerDialog
        role={role()}
        resource={existing}
        credentials={[]}
        onClose={() => undefined}
        onSaved={onSaved}
      />
    );
    const nameInput = await screen.findByRole('textbox', { name: '服务名称' });
    await waitFor(() => expect(nameInput).toHaveValue('Old Name'));
    await user.clear(nameInput);
    await user.type(nameInput, 'Renamed');
    await user.click(screen.getByRole('button', { name: '保存并挂载' }));
    await waitFor(() =>
      expect(screen.getByText(/definition write failed/)).toBeVisible()
    );
    expect(api.updateResource).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: '保存并挂载' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(api.updateResource).toHaveBeenCalledTimes(1);
    expect(api.saveMcpDefinition).toHaveBeenLastCalledWith(
      existing.resourceId,
      4,
      expect.objectContaining({
        definition: expect.objectContaining({ transport: 'stdio' })
      })
    );
  });

  it('persists a server key rename made directly in the JSON tab', async () => {
    const user = userEvent.setup();
    const existing: ResourceSummary = {
      ...skill,
      resourceId: '88888888-8888-4888-8888-888888888890',
      kind: 'mcp',
      name: 'Old Name',
      revision: 3,
      package: {
        format: 'sidera-mcp-v1',
        transport: 'stdio',
        enabled: true,
        digest: 'sha256:old',
        credentialIds: []
      }
    };
    api.getMcpDefinition.mockResolvedValue({
      definition: {
        format: 'sidera-mcp-v1',
        transport: 'stdio',
        enabled: true,
        command: ['npx', '-y', 'server']
      },
      digest: 'sha256:old',
      credentialIds: []
    });
    api.parseMcpJson.mockResolvedValue({
      servers: [
        {
          name: 'JSON Renamed',
          definition: {
            format: 'sidera-mcp-v1',
            transport: 'stdio',
            enabled: true,
            command: ['npx', '-y', 'server']
          },
          formattedJson: '{}'
        }
      ]
    });
    api.updateResource.mockResolvedValue({ ...existing, name: 'JSON Renamed', revision: 4 });
    api.saveMcpDefinition.mockResolvedValue({ ...existing, name: 'JSON Renamed', revision: 5 });
    render(
      <McpServerDialog
        role={role()}
        resource={existing}
        credentials={[]}
        onClose={() => undefined}
        onSaved={() => undefined}
      />
    );
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: '服务名称' })).toHaveValue('Old Name')
    );
    await user.click(screen.getByRole('tab', { name: 'JSON 配置' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'MCP JSON 配置' }), {
      target: {
        value: '{"mcpServers":{"JSON Renamed":{"command":"npx","args":["-y","server"]}}}'
      }
    });
    await user.click(screen.getByRole('button', { name: '保存并挂载' }));
    await waitFor(() =>
      expect(api.updateResource).toHaveBeenCalledWith(
        existing.resourceId,
        3,
        { name: 'JSON Renamed' }
      )
    );
    expect(api.saveMcpDefinition).toHaveBeenCalledWith(
      existing.resourceId,
      4,
      expect.any(Object)
    );
  });

  it('parses pasted JSON, probes the draft and saves then mounts the server', async () => {
    const user = userEvent.setup();
    const onSaved = vi.fn();
    render(
      <McpServerDialog
        role={role()}
        credentials={[]}
        onClose={() => undefined}
        onSaved={onSaved}
      />
    );
    await user.click(screen.getByRole('tab', { name: 'JSON 配置' }));
    const editor = screen.getByRole('textbox', { name: 'MCP JSON 配置' });
    expect(editor).toHaveValue('');
    fireEvent.change(editor, {
      target: {
        value:
          '{"mcpServers":{"filesystem":{"command":"npx","args":["-y","@modelcontextprotocol/server-filesystem","."]}}}'
      }
    });
    await user.click(screen.getByRole('button', { name: '测试连接' }));
    await waitFor(() => expect(api.probeMcp).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('✓ 1 个工具可用')).toBeVisible();
    expect(screen.getByText('read_file')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '保存并挂载' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(api.createResource).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'mcp', name: 'filesystem' })
    );
    expect(api.saveMcpDefinition).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Number),
      expect.objectContaining({
        definition: expect.objectContaining({
          format: 'sidera-mcp-v1',
          transport: 'stdio'
        })
      })
    );
  });
});

describe('RuntimeBrandIcon theme store', () => {
  it('re-renders with the official dark SVG when the brand catalog and theme update', async () => {
    setGlobalRuntimeTheme('light');
    const lightSvg = '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="#111111"/></svg>';
    const darkSvg = '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="#eeeeee"/></svg>';
    const brand = {
      name: 'OpenCode',
      icon: lightSvg,
      light: lightSvg,
      dark: darkSvg
    };
    render(<RuntimeBrandIcon kind="opencode" />);
    expect(document.querySelector('.runtime-brand-icon__img')).toBeNull();
    act(() => setGlobalRuntimeBrands({ opencode: brand }));
    const lightImg = await waitFor(() => {
      const img = document.querySelector('.runtime-brand-icon__img');
      expect(img).not.toBeNull();
      return img!;
    });
    expect(lightImg.getAttribute('src')).toContain(encodeURIComponent('#111111'));
    act(() => setGlobalRuntimeTheme('dark'));
    await waitFor(() =>
      expect(
        document.querySelector('.runtime-brand-icon__img')?.getAttribute('src')
      ).toContain(encodeURIComponent('#eeeeee'))
    );
    act(() => {
      setGlobalRuntimeTheme('light');
      setGlobalRuntimeBrands({});
    });
  });
});

describe('RoleMcpTab memory ownership', () => {
  it('hides another role private memory connection while keeping shared ones', async () => {
    api.listMemoryConnections.mockResolvedValue([
      {
        connectionId: 'shared-memory',
        resourceRef: { resourceId: 'shared-memory', revision: 1 },
        name: 'Shared Memory',
        description: '',
        ownership: { kind: 'shared' },
        archived: false,
        engine: { name: 'server-memory', version: '2.1.1', transport: 'stdio' },
        location: {
          scope: 'product-data',
          relativeDirectory: 'memory-connections/shared',
          fileName: 'memory.jsonl'
        },
        status: 'ready',
        missing: []
      },
      {
        connectionId: 'private-memory',
        resourceRef: { resourceId: 'private-memory', revision: 1 },
        name: 'Private Memory',
        description: '',
        ownership: { kind: 'role', roleId: 'other-role' },
        archived: false,
        engine: { name: 'server-memory', version: '2.1.1', transport: 'stdio' },
        location: {
          scope: 'product-data',
          relativeDirectory: 'memory-connections/private',
          fileName: 'memory.jsonl'
        },
        status: 'ready',
        missing: []
      }
    ]);
    render(
      <RoleMcpTab
        role={role()}
        runtime={openCodeRuntime}
        resources={[]}
        resourcesError={null}
        credentials={[]}
        setResourceEnabled={() => undefined}
      />
    );
    expect(await screen.findByText('Shared Memory')).toBeVisible();
    expect(screen.queryByText('Private Memory')).not.toBeInTheDocument();
  });
});

describe('UX-R2 polish regressions', () => {
  it('keeps NewAgentDialog open when Escape closes only the avatar picker', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <NewAgentDialog
        runtimes={[openCodeRuntime]}
        runtimeStatuses={{ [openCodeRuntime.runtimeId]: status(openCodeRuntime.runtimeId) }}
        discovery={null}
        discoveryLoading={false}
        discoveryError={null}
        credentials={[]}
        onClose={onClose}
        onCreated={() => undefined}
        onRefreshDiscovery={() => undefined}
        onRuntimeRegistered={() => undefined}
        onOpenConnections={() => undefined}
        onOpenRuntimes={() => undefined}
      />
    );
    expect(screen.getByRole('heading', { name: '新建智能体' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: '选择头像' }));
    expect(screen.getByRole('dialog', { name: '选择智能体头像' })).toBeVisible();
    await user.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: '选择智能体头像' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '新建智能体' })).toBeVisible();
    expect(screen.getByRole('button', { name: '选择头像' })).toHaveFocus();
  });

  it('shows readable Chinese reasons for unimportable host skills', async () => {
    api.listHostDiscoveredSkills.mockResolvedValue([
      {
        key: 'missing-md',
        name: 'Broken Skill',
        skillSlug: 'broken-skill',
        description: '',
        sources: ['/Users/test/.agents/skills/broken'],
        fileCount: 1,
        totalBytes: 12,
        importable: false,
        skipReason: 'missing_skill_md',
        status: 'new'
      },
      {
        key: 'symlink',
        name: 'Linked Skill',
        skillSlug: 'linked-skill',
        description: '',
        sources: ['/Users/test/.claude/skills/linked'],
        fileCount: 2,
        totalBytes: 24,
        importable: false,
        skipReason: 'symlink_inside_skill_not_allowed',
        status: 'new'
      }
    ]);
    render(
      <HostSkillsImportDialog onClose={() => undefined} onImported={() => undefined} />
    );
    expect(await screen.findByText(/缺少 SKILL\.md 入口文件/)).toBeVisible();
    expect(
      screen.getByText(/技能目录内含软链接/)
    ).toBeVisible();
    expect(screen.queryByText('missing_skill_md')).not.toBeInTheDocument();
  });
});

describe('ChatTrajectoryView runtime handoff divider', () => {
  const handoffRecord = (reason: string): ChatRecord => ({
    chatId: 'chat-1',
    sequence: 1,
    kind: 'chat.runtime_handoff',
    data: { handoffId: 'h1', reason, fromRuntimeId: openCodeRuntime.runtimeId, toRuntimeId: codexRuntime.runtimeId },
    createdAt: at
  });

  function renderTrajectory(records: readonly ChatRecord[]) {
    render(
      <ChatTrajectoryView
        chatId="chat-1"
        roleName="审查助手"
        directory={undefined}
        hasWorkspaceDirectory={false}
        turns={[]}
        records={records}
        executionModels={{}}
        runtimes={[openCodeRuntime, codexRuntime]}
        onOpenDiffInDrawer={() => undefined}
      />
    );
  }

  it('renders a quiet single-line handoff notice in time order', async () => {
    renderTrajectory([handoffRecord('runtime_switched')]);
    expect(
      await screen.findByText('已切换至 Codex CLI · 已自动衔接前序对话')
    ).toBeVisible();
  });

  it('explains a lost native session without an alarm box', async () => {
    renderTrajectory([handoffRecord('session_lost')]);
    expect(
      await screen.findByText(
        '原 CLI 会话缓存已过期，已从工作台历史自动恢复上下文'
      )
    ).toBeVisible();
  });

  it('anchors a handoff appended after Turn 2 by inputId before Turn 2', () => {
    const input = (
      inputId: string,
      queueOrder: number
    ) => ({
      inputId,
      chatId: 'chat-1',
      kind: 'message' as const,
      text: inputId,
      status: 'succeeded' as const,
      queueOrder,
      revision: 1,
      createdAt: at,
      updatedAt: at
    });
    const turns = [
      { input: input('turn-1', 1) },
      { input: input('turn-2', 2) }
    ];
    const records: ChatRecord[] = [
      {
        chatId: 'chat-1',
        sequence: 10,
        kind: 'input.submitted',
        data: { inputId: 'turn-1' },
        createdAt: at
      },
      {
        chatId: 'chat-1',
        sequence: 20,
        kind: 'input.submitted',
        data: { inputId: 'turn-2' },
        createdAt: at
      },
      {
        chatId: 'chat-1',
        sequence: 30,
        kind: 'chat.runtime_handoff',
        data: {
          reason: 'runtime_switched',
          inputId: 'turn-2',
          coveredThroughInputId: 'turn-1',
          fromRuntimeId: openCodeRuntime.runtimeId,
          toRuntimeId: codexRuntime.runtimeId
        },
        createdAt: at
      }
    ];
    const placed = placeRuntimeHandoffs(turns, records, 'chat-1');
    expect(placed.beforeInput.get('turn-2')).toHaveLength(1);
    expect(placed.beforeInput.get('turn-2')?.[0]?.inputId).toBe('turn-2');
    expect(placed.beforeInput.get('turn-1')).toBeUndefined();
    expect(placed.trailing).toHaveLength(0);
  });
});
