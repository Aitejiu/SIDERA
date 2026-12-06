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
import { clearAllDrafts } from '../src/app/objectDrafts.js';
import { clearAllObjectSaves } from '../src/app/objectSave.js';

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
  createRuntimeConfig: vi.fn()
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
const { McpDefinitionEditor } = await import(
  '../src/features/roles/resources/McpDefinitionEditor.js'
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
});

function withinOptions(select: HTMLElement): string[] {
  return [...select.querySelectorAll('option')].map(
    (option) => (option as HTMLOptionElement).value
  );
}
