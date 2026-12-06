// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  CredentialSummary,
  ResourceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeDiscoveryResult,
  RuntimeInstallation,
  RuntimeNativeStatus
} from '../src/features/chat/types.js';
import { clearAllDrafts, draftKey, writeDraft } from '../src/app/objectDrafts.js';
import { beginObjectSave, clearAllObjectSaves } from '../src/app/objectSave.js';

const api = vi.hoisted(() => ({
  nativeStatus: vi.fn(),
  startAgentBuilderTurn: vi.fn(),
  getAgentBuilderTurn: vi.fn(),
  interruptAgentBuilderTurn: vi.fn(),
  createResource: vi.fn(),
  saveMcpDefinition: vi.fn(),
  resolveRole: vi.fn(),
  getRole: vi.fn(),
  updateRole: vi.fn(),
  inspectModel: vi.fn(),
  createRuntimeConfig: vi.fn(),
  openRuntimeLogin: vi.fn(),
  getResource: vi.fn()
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

const { NewAgentDialog } = await import('../src/features/roles/NewAgentDialog.js');
const { RoleOverview } = await import('../src/features/roles/RoleOverview.js');
const { RoleSettings } = await import('../src/features/roles/RoleSettings.js');
const { RoleDetailPage } = await import('../src/features/roles/RoleDetailPage.js');
const { McpDefinitionEditor } = await import(
  '../src/features/roles/resources/McpDefinitionEditor.js'
);
const { RoleResourcesPanel } = await import(
  '../src/features/roles/resources/RoleResourcesPanel.js'
);
const { ConnectionsPage } = await import('../src/features/connections/ConnectionsPage.js');
const { SkillsPage } = await import('../src/features/skills/SkillsPage.js');

const runtime = (
  runtimeId: string,
  kind: RuntimeInstallation['kind'],
  builderReadOnly = false
): RuntimeInstallation => ({
  runtimeId,
  kind,
  executablePath: `/opt/${kind}`,
  version: 'v2.0.0',
  brand: { name: kind },
  capabilities: {
    metadata: { status: 'supported', reasonCode: 'ok', constraints: {} },
    execution: {
      status: 'supported',
      reasonCode: 'ok',
      constraints: builderReadOnly ? { builderReadOnly: true } : {}
    }
  },
  registeredAt: '2026-12-06T00:00:00.000Z'
});

const opencode = runtime('11111111-1111-4111-8111-111111111111', 'opencode');
const codex = runtime('22222222-2222-4222-8222-222222222222', 'codex', true);
const claude = runtime('33333333-3333-4333-8333-333333333333', 'claude', true);

function status(
  installation: RuntimeInstallation,
  providerId: string,
  modelId: string,
  displayName: string
): RuntimeNativeStatus {
  return {
    runtimeId: installation.runtimeId,
    executablePath: installation.executablePath,
    executableVersion: installation.version,
    checkedAt: '2026-12-06T00:00:00.000Z',
    nativeStore: { status: 'ready' },
    models: [{ providerId, modelId, displayName, isDefault: true }],
    auth: { providerId, status: 'present', reasonCode: 'native_account_present' }
  };
}

const opencodeStatus = status(opencode, 'opencode-go', 'deepseek-v4.1-flash', 'DeepSeek');
const codexStatus = status(codex, 'openai', 'gpt-5', 'GPT-5');
const claudeStatus = status(claude, 'anthropic', 'claude-sonnet', 'Claude Sonnet');

const emptyDiscovery: RuntimeDiscoveryResult = {
  observedAt: '2026-12-06T00:00:00.000Z',
  status: 'complete',
  candidates: []
};

const workbenchCredential: CredentialSummary = {
  credentialId: '66666666-6666-4666-8666-666666666666',
  alias: 'OpenAI 工作台 Key',
  usage: 'model-provider',
  providerId: 'openai',
  source: 'macos_keychain',
  status: 'active',
  version: 1,
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T00:00:00.000Z'
};

const baseRole: RoleSummary = {
  roleId: '44444444-4444-4444-8444-444444444444',
  name: '代码助手',
  description: '',
  instructions: '',
  revision: 1,
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T00:00:00.000Z',
  archived: false,
  resources: [],
  missing: [],
  runnable: true
};

const baseConfig: RuntimeConfigSummary = {
  runtimeConfigId: '55555555-5555-4555-8555-555555555555',
  name: '配置',
  description: '',
  runtimeId: opencode.runtimeId,
  model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
  authSource: 'native_current',
  credentialIds: [],
  revision: 1,
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T00:00:00.000Z',
  archived: false,
  missing: [],
  runnable: true
};

function renderDialog() {
  return render(
    <NewAgentDialog
      runtimes={[opencode, codex, claude]}
      runtimeStatuses={{
        [opencode.runtimeId]: opencodeStatus,
        [codex.runtimeId]: codexStatus,
        [claude.runtimeId]: claudeStatus
      }}
      resources={[]}
      discovery={emptyDiscovery}
      discoveryLoading={false}
      discoveryError={null}
      credentials={[]}
      onClose={() => undefined}
      onCreated={() => undefined}
      onRefreshDiscovery={() => undefined}
      onRuntimeRegistered={() => undefined}
      onOpenConnections={() => undefined}
      onOpenRuntimes={() => undefined}
      onOpenRuntimeConfigs={() => undefined}
    />
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  clearAllDrafts();
  clearAllObjectSaves();
  window.history.replaceState({}, '', '/roles');
  api.nativeStatus.mockImplementation(async (runtimeId: string) =>
    runtimeId === codex.runtimeId
      ? codexStatus
      : runtimeId === claude.runtimeId
        ? claudeStatus
        : opencodeStatus
  );
  api.resolveRole.mockResolvedValue({
    role: { roleId: baseRole.roleId, revision: 1 },
    scopeId: baseRole.roleId,
    settings: { model: baseConfig.model },
    fieldSources: { model: 'runtime_config', thinking: 'unset' },
    runnable: true,
    missing: []
  });
  api.getRole.mockResolvedValue(baseRole);
  api.createRuntimeConfig.mockResolvedValue(baseConfig);
  api.openRuntimeLogin.mockResolvedValue({ status: 'opened' });
  api.getResource.mockImplementation(async (resourceId: string) => ({
    ...baseRole,
    resourceId,
    kind: 'mcp',
    name: 'Existing MCP',
    description: '',
    revision: 1,
    archived: false,
    missing: [],
    runnable: true,
    ownership: { kind: 'shared' },
    configuration: {},
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z'
  }));
  api.updateRole.mockResolvedValue({ ...baseRole, revision: 2 });
});

afterEach(() => {
  cleanup();
  clearAllDrafts();
  clearAllObjectSaves();
});

describe('UXR1-M3 agents and pages redesign', () => {
  it('defaults NewAgentDialog to AI mode and exposes a generation CLI picker', async () => {
    const user = userEvent.setup();
    renderDialog();

    expect(screen.getByRole('button', { name: '✦ AI 帮我写' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    expect(screen.getByRole('button', { name: '自定义表单' })).toBeVisible();
    const builder = screen.getByRole('textbox', { name: '告诉 AI 你想构建什么智能体' });
    await waitFor(() => expect(builder).toHaveFocus());
    const picker = screen.getByRole('combobox', { name: '生成助手' });
    expect(withinOptions(picker)).toEqual(
      expect.arrayContaining([codex.runtimeId, claude.runtimeId])
    );

    await user.selectOptions(picker, claude.runtimeId);
    expect(picker).toHaveValue(claude.runtimeId);
  });

  it('keeps the prompt after generation failure and offers three recovery exits without a blank bubble', async () => {
    const user = userEvent.setup();
    api.startAgentBuilderTurn.mockRejectedValueOnce(new Error('provider timeout'));
    renderDialog();
    const builder = screen.getByRole('textbox', { name: '告诉 AI 你想构建什么智能体' });
    await user.type(builder, '创建一个严格的前端审查专家');
    await user.click(screen.getByRole('button', { name: '生成草稿' }));

    expect(await screen.findByText('AI 生成没有完成')).toBeVisible();
    expect(builder).toHaveValue('创建一个严格的前端审查专家');
    expect(
      document.querySelectorAll('.create-builder-msg--assistant .create-builder-msg__bubble')
    ).toHaveLength(0);
    expect(screen.getByRole('button', { name: '重试生成' })).toBeVisible();
    expect(
      screen.getByRole('button', { name: '切换生成助手并重试' })
    ).toBeVisible();
    await user.click(
      screen.getByRole('button', { name: '带入描述直接手动填写 →' })
    );
    expect(screen.getByRole('textbox', { name: '简介（可选）' })).toHaveValue(
      '创建一个严格的前端审查专家'
    );
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: '名称' })).toHaveFocus()
    );
  });

  it('keeps role overview columns structurally aligned with no ready pill', () => {
    render(
      <RoleOverview role={baseRole} configs={[]} runtimes={[]} chats={[]} onOpenChat={vi.fn()} />
    );
    expect(screen.getByRole('complementary', { name: '当前配置' })).toBeVisible();
    expect(screen.getByRole('heading', { name: '最近对话' })).toBeVisible();
    expect(screen.queryByText('已就绪')).not.toBeInTheDocument();
    expect(document.querySelector('.role-overview__main')).not.toBeNull();
    expect(document.querySelector('.role-overview__aside')).not.toBeNull();
  });

  it('keeps RoleSettings advanced options usable without a conflict lock', async () => {
    const user = userEvent.setup();
    render(
      <RoleSettings
        role={{ ...baseRole, runtimeConfigId: baseConfig.runtimeConfigId }}
        configs={[baseConfig]}
        roles={[baseRole]}
        runtimes={[]}
        credentials={[]}
        onChanged={() => undefined}
      />
    );
    await user.click(
      await screen.findByText('高级选项：复用共享运行配置、手动覆写与模型检查')
    );
    await user.click(screen.getByRole('checkbox', { name: /显式覆盖思考 variant/ }));
    await user.type(screen.getByLabelText('Thinking variant'), 'max');
    expect(screen.queryByText(/同时存在未保存修改/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保存角色设置' })).toBeEnabled();
    expect(document.querySelector('.settings-advanced__chevron')).not.toBeNull();
  });

  it('saves an MCP definition and binds it to the current agent in one step', async () => {
    const user = userEvent.setup();
    const created: ResourceSummary = {
      resourceId: '66666666-6666-4666-8666-666666666666',
      kind: 'mcp',
      name: 'D3 stdio probe',
      description: '',
      revision: 1,
      archived: false,
      missing: [],
      runnable: true,
      ownership: { kind: 'shared' },
      configuration: {},
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z'
    };
    const saved = { ...created, revision: 2 };
    api.createResource.mockResolvedValue(created);
    api.saveMcpDefinition.mockResolvedValue(saved);
    const onSaved = vi.fn();
    const onSaveAndBind = vi.fn();

    render(
      <McpDefinitionEditor
        role={baseRole}
        credentials={[]}
        onClose={vi.fn()}
        onSaved={onSaved}
        onSaveAndBind={onSaveAndBind}
      />
    );
    await user.type(screen.getByLabelText('显示名称'), 'D3 stdio probe');
    await user.type(screen.getByLabelText('命令参数 1'), '/usr/bin/env');
    await user.click(
      screen.getByRole('button', { name: '保存并绑定到当前智能体' })
    );
    await waitFor(() => expect(onSaveAndBind).toHaveBeenCalledWith(saved));
    expect(onSaved).toHaveBeenCalledWith(saved, true);
    expect(document.querySelector('.mcp-transport-switch')).not.toBeNull();
  });

  it('cleans up duplicate primary CTAs and legacy copy on connections and skills pages', () => {
    render(
      <ConnectionsPage
        credentials={[]}
        runtimes={[]}
        configs={[]}
        loading={false}
        error={null}
        onRetry={vi.fn()}
        onChanged={vi.fn()}
      />
    );
    expect(screen.getAllByRole('button', { name: '新建凭据' })).toHaveLength(1);
    expect(
      screen.getByText(/已在终端完成登录的本机 CLI 可在智能体中直接沿用账号/)
    ).toBeVisible();
    expect(screen.queryByText(/integration 级/)).not.toBeInTheDocument();
    cleanup();

    render(
      <SkillsPage
        resources={[]}
        roles={[]}
        loading={false}
        error={null}
        onRetry={vi.fn()}
        onOpenSkill={vi.fn()}
        onChanged={vi.fn()}
      />
    );
    expect(screen.getAllByRole('button', { name: '新建技能' })).toHaveLength(1);
    expect(
      screen.getByText(/管理可挂载给智能体的本地技能包/)
    ).toBeVisible();
    expect(screen.queryByText(/kind=skill/)).not.toBeInTheDocument();
    expect(screen.queryByText('新建 Skill')).not.toBeInTheDocument();
  });

  it('offers in-place native login and recheck from RoleSettings', async () => {
    const user = userEvent.setup();
    api.nativeStatus.mockResolvedValue({
      ...opencodeStatus,
      auth: { providerId: 'opencode-go', status: 'absent', reasonCode: 'auth_absent' },
      login: {
        executablePath: opencode.executablePath,
        argv: ['auth', 'login'],
        display: "'/opt/opencode' auth login",
        hint: '在终端完成登录后重新检查'
      },
      loginAction: { available: true, label: '打开官方登录' }
    });
    render(
      <RoleSettings
        role={{ ...baseRole, runtimeConfigId: baseConfig.runtimeConfigId }}
        configs={[baseConfig]}
        roles={[baseRole]}
        runtimes={[opencode]}
        credentials={[]}
        onChanged={() => undefined}
      />
    );
    expect(await screen.findByText('本机账号需要处理')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '打开官方登录' }));
    expect(api.openRuntimeLogin).toHaveBeenCalledWith(
      opencode.runtimeId,
      'opencode-go'
    );
    expect(await screen.findByText(/打开登录向导不等于登录成功/)).toBeVisible();
    expect(screen.getByRole('button', { name: '复制登录命令' })).toBeVisible();
    expect(screen.getByRole('button', { name: '已登录，重新检查' })).toBeVisible();
  });

  it('allows a workbench API key to power the AI builder for the selected CLI', async () => {
    const user = userEvent.setup();
    const absentCodexStatus = {
      ...codexStatus,
      auth: { providerId: 'openai', status: 'absent', reasonCode: 'auth_absent' },
      login: {
        executablePath: codex.executablePath,
        argv: ['login'],
        display: "'/opt/codex' login"
      },
      loginAction: { available: true, label: '打开官方登录' }
    };
    api.startAgentBuilderTurn.mockResolvedValueOnce({
      executionId: '77777777-7777-4777-8777-777777777777',
      sessionId: 'ses-builder-key',
      state: 'preparing'
    });
    api.getAgentBuilderTurn.mockResolvedValue({
      executionId: '77777777-7777-4777-8777-777777777777',
      sessionId: 'ses-builder-key',
      state: 'running',
      replyText: '',
      draft: null,
      draftParseFailed: false
    });
    render(
      <NewAgentDialog
        runtimes={[codex, opencode]}
        runtimeStatuses={{
          [codex.runtimeId]: absentCodexStatus,
          [opencode.runtimeId]: opencodeStatus
        }}
        resources={[]}
        discovery={emptyDiscovery}
        discoveryLoading={false}
        discoveryError={null}
        credentials={[workbenchCredential]}
        onClose={() => undefined}
        onCreated={() => undefined}
        onRefreshDiscovery={() => undefined}
        onRuntimeRegistered={() => undefined}
        onOpenConnections={() => undefined}
        onOpenRuntimes={() => undefined}
        onOpenRuntimeConfigs={() => undefined}
      />
    );
    await user.click(screen.getByRole('radio', { name: /Codex/ }));
    await user.click(screen.getByRole('button', { name: '改用工作台 API Key' }));
    await user.selectOptions(
      screen.getByLabelText('工作台模型凭据'),
      workbenchCredential.credentialId
    );
    await user.type(
      screen.getByRole('textbox', { name: '告诉 AI 你想构建什么智能体' }),
      '用工作台 Key 生成一个审查助手'
    );
    await user.click(screen.getByRole('button', { name: '生成草稿' }));
    await waitFor(() =>
      expect(api.startAgentBuilderTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimeId: codex.runtimeId,
          authSource: 'workbench_credential',
          credentialId: workbenchCredential.credentialId
        })
      )
    );
  });

  it('restores the prompt and removes the empty placeholder on builder 404', async () => {
    const user = userEvent.setup();
    const { ApiError } = await import('../src/shared/api/client.js');
    api.startAgentBuilderTurn.mockResolvedValueOnce({
      executionId: '88888888-8888-4888-8888-888888888888',
      sessionId: 'ses-404',
      state: 'preparing'
    });
    api.getAgentBuilderTurn.mockRejectedValueOnce(
      new ApiError(404, 'builder_turn_not_found', 'missing turn')
    );
    renderDialog();
    await user.type(
      screen.getByRole('textbox', { name: '告诉 AI 你想构建什么智能体' }),
      '保留这段描述以重试'
    );
    await user.click(screen.getByRole('button', { name: '生成草稿' }));
    await waitFor(() =>
      expect(
        screen.getByRole('textbox', { name: '告诉 AI 你想构建什么智能体' })
      ).toHaveValue('保留这段描述以重试')
    );
    expect(
      document.querySelectorAll('.create-builder-msg--assistant .create-builder-msg__bubble')
    ).toHaveLength(0);
    expect(
      screen.getByRole('button', { name: '生成草稿' })
    ).toHaveClass('quiet-button');
  });

  it('keeps the saved definition revision and allows retrying a failed MCP bind', async () => {
    const user = userEvent.setup();
    const created: ResourceSummary = {
      resourceId: '99999999-9999-4999-8999-999999999999',
      kind: 'mcp',
      name: '绑定重试 MCP',
      description: '',
      revision: 1,
      archived: false,
      missing: [],
      runnable: true,
      ownership: { kind: 'shared' },
      configuration: {},
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z'
    };
    const saved = { ...created, revision: 2 };
    api.createResource.mockResolvedValue(created);
    api.saveMcpDefinition.mockResolvedValue(saved);
    const onSaved = vi.fn();
    const onSaveAndBind = vi
      .fn()
      .mockRejectedValueOnce(new Error('role revision conflict'))
      .mockResolvedValueOnce(undefined);
    const onDefinitionSaved = vi.fn();

    render(
      <McpDefinitionEditor
        role={baseRole}
        credentials={[]}
        onClose={vi.fn()}
        onSaved={onSaved}
        onSaveAndBind={onSaveAndBind}
        onDefinitionSaved={onDefinitionSaved}
      />
    );
    await user.type(screen.getByLabelText('显示名称'), '绑定重试 MCP');
    await user.type(screen.getByLabelText('命令参数 1'), '/usr/bin/env');
    await user.click(
      screen.getByRole('button', { name: '保存并绑定到当前智能体' })
    );
    expect(
      await screen.findByText('重试绑定到当前智能体')
    ).toBeVisible();
    expect(screen.getByText(/MCP 定义已保存（修订 2）/)).toBeVisible();
    expect(api.saveMcpDefinition).toHaveBeenCalledTimes(1);
    expect(onDefinitionSaved).toHaveBeenCalledWith(saved);
    expect(screen.queryByText(/绑定到当前智能体。$/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '重试绑定到当前智能体' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(saved, true));
    expect(api.saveMcpDefinition).toHaveBeenCalledTimes(1);
  });

  it('preserves other unsaved resource bindings when saving and binding a new MCP', async () => {
    const user = userEvent.setup();
    const existingRef = {
      resourceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      revision: 1
    };
    const created: ResourceSummary = {
      resourceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      kind: 'mcp',
      name: '新绑定 MCP',
      description: '',
      revision: 1,
      archived: false,
      missing: [],
      runnable: true,
      ownership: { kind: 'shared' },
      configuration: {},
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z'
    };
    const saved = { ...created, revision: 2 };
    api.createResource.mockResolvedValueOnce(created);
    api.saveMcpDefinition.mockResolvedValueOnce(saved);
    api.updateRole.mockResolvedValueOnce({
      ...baseRole,
      resources: [existingRef, { resourceId: created.resourceId, revision: 2 }],
      revision: 2
    });
    writeDraft(draftKey('role', baseRole.roleId, 'resources'), {
      refs: [existingRef],
      dirty: true,
      baseRefs: [],
      baseRevision: 1
    });

    render(
      <RoleResourcesPanel
        view="mcp"
        role={{ ...baseRole, resources: [] }}
        resources={[]}
        resourcesError={null}
        credentials={[]}
        onRoleChanged={vi.fn()}
        onReloadRole={vi.fn(async () => baseRole)}
      />
    );
    await user.click(screen.getByRole('button', { name: '新建 MCP' }));
    await user.type(screen.getByLabelText('显示名称'), '新绑定 MCP');
    await user.type(screen.getByLabelText('命令参数 1'), '/usr/bin/env');
    await user.click(
      screen.getByRole('button', { name: '保存并绑定到当前智能体' })
    );
    await waitFor(() =>
      expect(api.updateRole).toHaveBeenCalledWith(
        baseRole.roleId,
        1,
        expect.objectContaining({
          resources: [
            existingRef,
            { resourceId: created.resourceId, revision: 2 }
          ]
        })
      )
    );
  });

  it('recovers a real role 409 through RoleResourcesPanel and retries the bind with the latest revision', async () => {
    const user = userEvent.setup();
    const created: ResourceSummary = {
      resourceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      kind: 'mcp',
      name: '409 恢复 MCP',
      description: '',
      revision: 1,
      archived: false,
      missing: [],
      runnable: true,
      ownership: { kind: 'shared' },
      configuration: {},
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z'
    };
    const saved = { ...created, revision: 2 };
    const latestRole = { ...baseRole, revision: 2 };
    const finalRole = {
      ...baseRole,
      revision: 3,
      resources: [{ resourceId: created.resourceId, revision: 2 }]
    };
    const { ApiError } = await import('../src/shared/api/client.js');
    const onRoleChanged = vi.fn();
    const onReloadRole = vi.fn(async () => latestRole);
    api.getRole.mockResolvedValueOnce(latestRole);
    api.createResource.mockResolvedValueOnce(created);
    api.saveMcpDefinition.mockResolvedValueOnce(saved);
    api.updateRole
      .mockRejectedValueOnce(new ApiError(409, 'revision_conflict', '角色修订冲突'))
      .mockResolvedValueOnce(finalRole);

    render(
      <RoleResourcesPanel
        view="mcp"
        role={baseRole}
        resources={[]}
        resourcesError={null}
        credentials={[]}
        onRoleChanged={onRoleChanged}
        onReloadRole={onReloadRole}
      />
    );
    await user.click(screen.getByRole('button', { name: '新建 MCP' }));
    await user.type(screen.getByLabelText('显示名称'), '409 恢复 MCP');
    await user.type(screen.getByLabelText('命令参数 1'), '/usr/bin/env');
    await user.click(
      screen.getByRole('button', { name: '保存并绑定到当前智能体' })
    );

    expect(
      await screen.findByText('重试绑定到当前智能体')
    ).toBeVisible();
    expect(api.getRole).toHaveBeenCalledWith(baseRole.roleId);
    expect(api.getRole).toHaveBeenCalledTimes(1);
    expect(onReloadRole).not.toHaveBeenCalled();
    expect(onRoleChanged).toHaveBeenCalledWith(latestRole);
    expect(
      (await screen.findAllByText(/角色修订冲突已刷新到 2/)).length
    ).toBeGreaterThan(0);

    await user.click(screen.getByRole('button', { name: '重试绑定到当前智能体' }));
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(2));
    expect(api.updateRole.mock.calls[1]?.[1]).toBe(2);
    expect(api.updateRole.mock.calls[1]?.[2]).toEqual({
      resources: [{ resourceId: created.resourceId, revision: 2 }]
    });
    await waitFor(() => expect(onRoleChanged).toHaveBeenCalledWith(finalRole));
  });

  it('keeps the MCP dialog mounted through a real RoleDetailPage 409 recovery and retries with revision 2', async () => {
    const user = userEvent.setup();
    window.history.replaceState(
      {},
      '',
      `/roles/${baseRole.roleId}?view=mcp`
    );
    const created: ResourceSummary = {
      resourceId: 'abababab-abab-4bab-8bab-abababababab',
      kind: 'mcp',
      name: '真实宿主 409 MCP',
      description: '',
      revision: 1,
      archived: false,
      missing: [],
      runnable: true,
      ownership: { kind: 'shared' },
      configuration: {},
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z'
    };
    const saved = { ...created, revision: 2 };
    const latestRole = { ...baseRole, revision: 2 };
    const finalRole = {
      ...baseRole,
      revision: 3,
      resources: [{ resourceId: created.resourceId, revision: 2 }]
    };
    const { ApiError } = await import('../src/shared/api/client.js');
    let roleReads = 0;
    api.getRole.mockImplementation(async () => {
      roleReads += 1;
      return roleReads === 1 ? baseRole : latestRole;
    });
    api.createResource.mockResolvedValueOnce(created);
    api.saveMcpDefinition.mockResolvedValueOnce(saved);
    api.updateRole
      .mockRejectedValueOnce(new ApiError(409, 'revision_conflict', '角色修订冲突'))
      .mockResolvedValueOnce(finalRole);
    const onRoleChanged = vi.fn();

    render(
      <RoleDetailPage
        roleId={baseRole.roleId}
        configs={[]}
        roles={[]}
        runtimes={[]}
        credentials={[]}
        resources={[]}
        resourcesError={null}
        chats={[]}
        onBack={() => undefined}
        onOpenChat={() => undefined}
        onChatWithRole={() => undefined}
        onRoleChanged={onRoleChanged}
        onObjectTitle={() => undefined}
      />
    );
    expect(
      await screen.findByRole('heading', { name: baseRole.name })
    ).toBeVisible();
    await user.click(screen.getByRole('button', { name: '新建 MCP' }));
    await user.type(screen.getByLabelText('显示名称'), '真实宿主 409 MCP');
    await user.type(screen.getByLabelText('命令参数 1'), '/usr/bin/env');
    await user.click(
      screen.getByRole('button', { name: '保存并绑定到当前智能体' })
    );

    expect(await screen.findByRole('dialog')).toBeVisible();
    expect(
      await screen.findByRole('button', { name: '重试绑定到当前智能体' })
    ).toBeVisible();
    expect(api.getRole).toHaveBeenCalledTimes(2);
    expect(onRoleChanged).toHaveBeenCalledWith(latestRole);
    expect(screen.getByRole('dialog')).toBeVisible();
    expect(screen.getAllByText(/角色修订冲突已刷新到 2/).length).toBeGreaterThan(0);

    await user.click(screen.getByRole('button', { name: '重试绑定到当前智能体' }));
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(2));
    expect(api.updateRole.mock.calls[1]?.[1]).toBe(2);
    expect(api.updateRole.mock.calls[1]?.[2]).toEqual({
      resources: [{ resourceId: created.resourceId, revision: 2 }]
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(api.getRole).toHaveBeenCalledTimes(2);
  });

  it('rejects save-and-bind while another object save owns the resources fence', async () => {
    const user = userEvent.setup();
    const created: ResourceSummary = {
      resourceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      kind: 'mcp',
      name: '忙碌 MCP',
      description: '',
      revision: 1,
      archived: false,
      missing: [],
      runnable: true,
      ownership: { kind: 'shared' },
      configuration: {},
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z'
    };
    api.createResource.mockResolvedValueOnce(created);
    api.saveMcpDefinition.mockResolvedValueOnce({ ...created, revision: 2 });
    beginObjectSave(draftKey('role', baseRole.roleId, 'resources'));

    render(
      <RoleResourcesPanel
        view="mcp"
        role={baseRole}
        resources={[]}
        resourcesError={null}
        credentials={[]}
        onRoleChanged={vi.fn()}
        onReloadRole={vi.fn(async () => baseRole)}
      />
    );
    await user.click(screen.getByRole('button', { name: '新建 MCP' }));
    await user.type(screen.getByLabelText('显示名称'), '忙碌 MCP');
    await user.type(screen.getByLabelText('命令参数 1'), '/usr/bin/env');
    await user.click(
      screen.getByRole('button', { name: '保存并绑定到当前智能体' })
    );

    expect(
      await screen.findByText(/资源绑定保存正在进行中/)
    ).toBeVisible();
    expect(api.updateRole).not.toHaveBeenCalled();
  });

  it('blocks save-and-bind while unresolved resource conflicts remain', async () => {
    const user = userEvent.setup();
    const existingRef = {
      resourceId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      revision: 1
    };
    const created: ResourceSummary = {
      resourceId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      kind: 'mcp',
      name: '冲突中的 MCP',
      description: '',
      revision: 1,
      archived: false,
      missing: [],
      runnable: true,
      ownership: { kind: 'shared' },
      configuration: {},
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z'
    };
    api.createResource.mockResolvedValueOnce(created);
    api.saveMcpDefinition.mockResolvedValueOnce({ ...created, revision: 2 });
    writeDraft(draftKey('role', baseRole.roleId, 'resources'), {
      refs: [existingRef],
      dirty: true,
      baseRefs: [existingRef],
      baseRevision: 1,
      conflicts: [
        {
          resourceId: existingRef.resourceId,
          base: existingRef,
          local: { ...existingRef, revision: 2 },
          latest: { ...existingRef, revision: 3 }
        }
      ]
    });

    render(
      <RoleResourcesPanel
        view="mcp"
        role={{ ...baseRole, resources: [existingRef] }}
        resources={[]}
        resourcesError={null}
        credentials={[]}
        onRoleChanged={vi.fn()}
        onReloadRole={vi.fn(async () => baseRole)}
      />
    );
    await user.click(screen.getByRole('button', { name: '新建 MCP' }));
    await user.type(screen.getByLabelText('显示名称'), '冲突中的 MCP');
    await user.type(screen.getByLabelText('命令参数 1'), '/usr/bin/env');
    await user.click(
      screen.getByRole('button', { name: '保存并绑定到当前智能体' })
    );

    expect(
      await screen.findByText(/请先在能力页处理未解决的资源冲突后再绑定/)
    ).toBeVisible();
    expect(api.updateRole).not.toHaveBeenCalled();
  });

  it('saves a new definition revision before binding after a failed bind', async () => {
    const user = userEvent.setup();
    const created: ResourceSummary = {
      resourceId: '12121212-1212-4212-8212-121212121212',
      kind: 'mcp',
      name: '二次编辑 MCP',
      description: '',
      revision: 1,
      archived: false,
      missing: [],
      runnable: true,
      ownership: { kind: 'shared' },
      configuration: {},
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z'
    };
    const saved = { ...created, revision: 2 };
    const savedAgain = { ...created, revision: 3 };
    const onSaved = vi.fn();
    const onSaveAndBind = vi
      .fn()
      .mockRejectedValueOnce(new Error('role revision conflict'))
      .mockResolvedValueOnce(undefined);
    api.createResource.mockResolvedValueOnce(created);
    api.saveMcpDefinition
      .mockResolvedValueOnce(saved)
      .mockResolvedValueOnce(savedAgain);

    render(
      <McpDefinitionEditor
        role={baseRole}
        credentials={[]}
        onClose={vi.fn()}
        onSaved={onSaved}
        onSaveAndBind={onSaveAndBind}
      />
    );
    await user.type(screen.getByLabelText('显示名称'), '二次编辑 MCP');
    await user.type(screen.getByLabelText('命令参数 1'), '/usr/bin/env');
    await user.click(
      screen.getByRole('button', { name: '保存并绑定到当前智能体' })
    );
    expect(
      await screen.findByText('重试绑定到当前智能体')
    ).toBeVisible();

    const command = screen.getByLabelText('命令参数 1');
    await user.clear(command);
    await user.type(command, '/usr/bin/env node');
    const saveAndBind = screen.getByRole('button', {
      name: '保存新修订并绑定'
    });
    await user.click(saveAndBind);

    await waitFor(() => expect(api.saveMcpDefinition).toHaveBeenCalledTimes(2));
    expect(api.saveMcpDefinition.mock.calls[1]?.[0]).toBe(created.resourceId);
    expect(api.saveMcpDefinition.mock.calls[1]?.[1]).toBe(2);
    expect(api.saveMcpDefinition.mock.calls[1]?.[2]).toEqual(
      expect.objectContaining({
        definition: expect.objectContaining({ command: ['/usr/bin/env node'] })
      })
    );
    await waitFor(() => expect(onSaveAndBind).toHaveBeenCalledWith(savedAgain));
    expect(onSaved).toHaveBeenCalledWith(savedAgain, true);
  });

  it('keeps the save-new-revision action when the definition save itself fails', async () => {
    const user = userEvent.setup();
    const created: ResourceSummary = {
      resourceId: '34343434-3434-4434-8434-343434343434',
      kind: 'mcp',
      name: '定义保存失败 MCP',
      description: '',
      revision: 1,
      archived: false,
      missing: [],
      runnable: true,
      ownership: { kind: 'shared' },
      configuration: {},
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z'
    };
    const saved = { ...created, revision: 2 };
    const onSaveAndBind = vi
      .fn()
      .mockRejectedValueOnce(new Error('role revision conflict'));
    api.createResource.mockResolvedValueOnce(created);
    api.saveMcpDefinition
      .mockResolvedValueOnce(saved)
      .mockRejectedValueOnce(new Error('definition write failed'));

    render(
      <McpDefinitionEditor
        role={baseRole}
        credentials={[]}
        onClose={vi.fn()}
        onSaved={vi.fn()}
        onSaveAndBind={onSaveAndBind}
      />
    );
    await user.type(screen.getByLabelText('显示名称'), '定义保存失败 MCP');
    await user.type(screen.getByLabelText('命令参数 1'), '/usr/bin/env');
    await user.click(
      screen.getByRole('button', { name: '保存并绑定到当前智能体' })
    );
    expect(
      await screen.findByText('重试绑定到当前智能体')
    ).toBeVisible();

    const command = screen.getByLabelText('命令参数 1');
    await user.clear(command);
    await user.type(command, '/usr/bin/env node');
    await user.click(
      screen.getByRole('button', { name: '保存新修订并绑定' })
    );

    expect(await screen.findByText('definition write failed')).toBeVisible();
    expect(
      screen.getByRole('button', { name: '保存新修订并绑定' })
    ).toBeVisible();
    expect(api.saveMcpDefinition).toHaveBeenCalledTimes(2);
    expect(onSaveAndBind).toHaveBeenCalledTimes(1);
  });
});

function withinOptions(select: HTMLElement): string[] {
  return [...select.querySelectorAll('option')].map(
    (option) => (option as HTMLOptionElement).value
  );
}
