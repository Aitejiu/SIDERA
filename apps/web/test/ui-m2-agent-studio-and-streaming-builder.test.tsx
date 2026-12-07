// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  AgentBuilderTurnSnapshot,
  ResourceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeStatus
} from '../src/features/chat/types.js';
import { EMPTY_AGENT_DRAFT, type AgentCreateDraft } from '../src/features/roles/agentCreateTypes.js';

const api = vi.hoisted(() => ({
  getRole: vi.fn(),
  updateRole: vi.fn(),
  nativeStatus: vi.fn(),
  startAgentBuilderTurn: vi.fn(),
  getAgentBuilderTurn: vi.fn(),
  interruptAgentBuilderTurn: vi.fn(),
  listMemoryConnections: vi.fn(),
  getMcpDefinition: vi.fn(),
  probeMcp: vi.fn(),
  openRuntimeLogin: vi.fn(),
  createRuntimeConfig: vi.fn(),
  createRole: vi.fn(),
  createChat: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: { ...actual.chatApi, ...api }
  };
});

const { AiBuilderAgentPane } = await import(
  '../src/features/roles/AiBuilderAgentPane.js'
);
const { QuickCreateAgentPane } = await import(
  '../src/features/roles/QuickCreateAgentPane.js'
);
const { RoleDetailPage } = await import('../src/features/roles/RoleDetailPage.js');
const { RoleInstructionsTab } = await import(
  '../src/features/roles/RoleInstructionsTab.js'
);
const { RoleSkillsTab } = await import('../src/features/roles/RoleSkillsTab.js');
const { RoleMcpTab } = await import('../src/features/roles/RoleMcpTab.js');
const { NewAgentDialog } = await import('../src/features/roles/NewAgentDialog.js');

const now = '2026-12-07T00:00:00.000Z';
const roleId = '11111111-1111-4111-8111-111111111111';
const configId = '22222222-2222-4222-8222-222222222222';
const targetRuntimeId = '33333333-3333-4333-8333-333333333333';
const builderRuntimeId = '44444444-4444-4444-8444-444444444444';
const skillId = '55555555-5555-4555-8555-555555555555';
const secondSkillId = '66666666-6666-4666-8666-666666666666';

function runtime(
  id: string,
  kind: string,
  version: string,
  builderReadOnly = false
): RuntimeInstallation {
  return {
    runtimeId: id,
    kind,
    executablePath: `/usr/local/bin/${kind}`,
    version,
    capabilities: {
      execution: {
        status: 'supported',
        reasonCode: 'ok',
        constraints: builderReadOnly ? { builderReadOnly: true } : {}
      },
      resources: {
        status: 'supported',
        reasonCode: 'ok',
        constraints: {}
      }
    },
    registeredAt: now
  };
}

function status(
  runtimeId: string,
  version: string,
  efforts: readonly string[] = []
): RuntimeNativeStatus {
  return {
    runtimeId,
    executablePath: `/usr/local/bin/${runtimeId}`,
    executableVersion: version,
    checkedAt: now,
    models: [
      {
        providerId: 'openai',
        modelId: 'gpt-6.2-sol',
        displayName: 'GPT 6.2 Sol',
        isDefault: true,
        ...(efforts.length === 0 ? {} : { efforts })
      }
    ],
    auth: { providerId: 'openai', status: 'present' }
  };
}

function skill(id: string, name: string): ResourceSummary {
  return {
    resourceId: id,
    kind: 'skill',
    name,
    description: `${name} 说明`,
    revision: 1,
    createdAt: now,
    updatedAt: now,
    archived: false,
    ownership: { kind: 'shared' },
    configuration: {},
    package: undefined,
    missing: [],
    runnable: true
  };
}

const targetRuntime = runtime(targetRuntimeId, 'opencode', 'v1.21.0');
const builderRuntime = runtime(builderRuntimeId, 'codex', 'v6.2.0', true);
const targetStatus = status(targetRuntimeId, 'v1.21.0', ['low', 'medium']);
const builderStatus = status(builderRuntimeId, 'v6.2.0', ['low', 'minimal', 'medium']);
const sharedSkill = skill(skillId, 'Release Audit');
const secondSkill = skill(secondSkillId, 'Regression Guard');

const config: RuntimeConfigSummary = {
  runtimeConfigId: configId,
  name: '默认配置',
  description: '',
  runtimeId: targetRuntimeId,
  revision: 1,
  createdAt: now,
  updatedAt: now,
  archived: false,
  model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
  credentialIds: [],
  missing: [],
  runnable: true
};

const role: RoleSummary = {
  roleId,
  name: '审查助手',
  description: '排查回归风险',
  instructions: '',
  avatar: undefined,
  revision: 1,
  createdAt: now,
  updatedAt: now,
  archived: false,
  runtimeConfigId: configId,
  resources: [{ resourceId: skillId, revision: 1 }],
  missing: [],
  runnable: true
};

beforeEach(() => {
  api.getRole.mockResolvedValue(role);
  api.updateRole.mockImplementation(async (_id: string, _revision: number, draft: object) => ({
    ...role,
    ...draft,
    revision: 2
  }));
  api.nativeStatus.mockResolvedValue(targetStatus);
  api.listMemoryConnections.mockResolvedValue([]);
  api.getMcpDefinition.mockResolvedValue({ definition: undefined });
  api.probeMcp.mockRejectedValue(new Error('not used'));
  api.openRuntimeLogin.mockResolvedValue({});
  api.createRuntimeConfig.mockResolvedValue(config);
  api.createRole.mockResolvedValue(role);
  api.createChat.mockResolvedValue({
    chatId: '77777777-7777-4777-8777-777777777777',
    roleId,
    title: '新对话',
    status: 'active',
    queuePaused: false,
    settings: {},
    revision: 1,
    createdAt: now,
    updatedAt: now
  });
  api.startAgentBuilderTurn.mockResolvedValue({ executionId: 'exec-1' });
  api.getAgentBuilderTurn.mockResolvedValue({
    executionId: 'exec-1',
    sessionId: 'session-1',
    state: 'running',
    replyText: '',
    draftStreaming: false,
    draft: null,
    draftParseFailed: false
  });
  api.interruptAgentBuilderTurn.mockResolvedValue({});
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function AiHarness() {
  const [draft, setDraft] = useState<AgentCreateDraft>({
    ...EMPTY_AGENT_DRAFT,
    runtimeId: targetRuntimeId,
    providerId: 'openai',
    modelId: 'gpt-6.2-sol'
  });
  return (
    <AiBuilderAgentPane
      draft={draft}
      onChange={(patch) => setDraft((current) => ({ ...current, ...patch }))}
      runtimes={[builderRuntime, targetRuntime]}
      runtimeStatuses={{
        [builderRuntimeId]: builderStatus,
        [targetRuntimeId]: targetStatus
      }}
      resources={[sharedSkill, secondSkill]}
      onRefreshStatus={() => undefined}
      onSwitchToForm={() => undefined}
    />
  );
}

describe('AI builder real streaming and live preview', () => {
  it('renders running reply text, draft streaming, low thinking, and applies the final draft', async () => {
    const user = userEvent.setup();
    const running: AgentBuilderTurnSnapshot = {
      executionId: 'exec-1',
      sessionId: 'session-1',
      state: 'running',
      replyText: '正在分析你的需求。',
      draftStreaming: false,
      draft: null,
      draftParseFailed: false
    };
    const draftStreaming: AgentBuilderTurnSnapshot = {
      ...running,
      replyText: '正在分析你的需求。\n\n已整理名称与技能。',
      draftStreaming: true
    };
    const succeeded: AgentBuilderTurnSnapshot = {
      ...running,
      state: 'succeeded',
      replyText: '已整理名称与技能。',
      draftStreaming: false,
      draft: {
        name: '流式审查员',
        description: '实时生成',
        instructions: '## 流式指令',
        skillIds: [skillId]
      }
    };
    api.getAgentBuilderTurn
      .mockResolvedValueOnce(running)
      .mockResolvedValueOnce(draftStreaming)
      .mockResolvedValueOnce(succeeded);

    render(<AiHarness />);
    await user.click(screen.getByRole('button', { name: /代码审查专家/ }));

    await waitFor(() =>
      expect(api.startAgentBuilderTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          thinking: { variant: 'low' },
          userRequest: '代码审查专家：严格排查回归风险、测试缺失与边界漏洞'
        })
      )
    );
    await screen.findByText('正在分析你的需求。');
    expect((await screen.findAllByText('正在同步右侧配置草稿…')).length).toBeGreaterThan(0);
    await waitFor(
      () =>
        expect(screen.getByRole('textbox', { name: '预览名称' })).toHaveValue(
          '流式审查员'
        ),
      { timeout: 4_000 }
    );
    expect(screen.getByRole('textbox', { name: '预览简介' })).toHaveValue('实时生成');
    expect(screen.getByText('Release Audit')).toBeVisible();
  });

  it('sends with Enter, keeps Shift+Enter as a newline, and edits the preview card in place', async () => {
    const user = userEvent.setup();
    render(<AiHarness />);
    const composer = screen.getByRole('textbox', {
      name: '告诉 AI 你想构建什么智能体'
    });
    await user.type(composer, '第一行');
    await user.keyboard('{Shift>}{Enter}{/Shift}');
    await user.type(composer, '第二行');
    expect(composer).toHaveValue('第一行\n第二行');
    expect(api.startAgentBuilderTurn).not.toHaveBeenCalled();

    await user.clear(composer);
    await user.type(composer, '创建一个审查员');
    await user.keyboard('{Enter}');
    await waitFor(() =>
      expect(api.startAgentBuilderTurn).toHaveBeenCalledWith(
        expect.objectContaining({ userRequest: '创建一个审查员' })
      )
    );

    const name = screen.getByRole('textbox', { name: '预览名称' });
    await user.type(name, '新名字');
    expect(name).toHaveValue('新名字');
    const description = screen.getByRole('textbox', { name: '预览简介' });
    await user.type(description, '新简介');
    expect(description).toHaveValue('新简介');

    await user.click(screen.getByRole('button', { name: '添加技能' }));
    await user.click(screen.getByRole('button', { name: /Regression Guard/ }));
    expect(screen.getAllByText('Regression Guard').length).toBeGreaterThan(0);
    await user.click(screen.getByRole('button', { name: '添加技能' }));
    await user.click(screen.getByRole('button', { name: '移除技能 Regression Guard' }));
    expect(screen.queryByText('Regression Guard')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /系统指令/ }));
    const instructions = screen.getByRole('textbox', { name: '预览系统指令' });
    await user.type(instructions, '## 新指令');
    expect(instructions).toHaveValue('## 新指令');

    await user.click(screen.getByRole('button', { name: '选择头像' }));
    const emoji = screen.getAllByRole('button', { name: /使用表情/ })[0]!;
    await user.click(emoji);
    expect(emoji).toHaveAttribute('aria-pressed', 'true');
  });

  it('does not apply a late poll result after the pane unmounts', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    let resolvePoll: ((snapshot: AgentBuilderTurnSnapshot) => void) | undefined;
    api.getAgentBuilderTurn.mockReturnValue(
      new Promise<AgentBuilderTurnSnapshot>((resolve) => {
        resolvePoll = resolve;
      })
    );
    const view = render(
      <AiBuilderAgentPane
        draft={{
          ...EMPTY_AGENT_DRAFT,
          runtimeId: targetRuntimeId,
          providerId: 'openai',
          modelId: 'gpt-6.2-sol'
        }}
        onChange={onChange}
        runtimes={[builderRuntime, targetRuntime]}
        runtimeStatuses={{
          [builderRuntimeId]: builderStatus,
          [targetRuntimeId]: targetStatus
        }}
        resources={[sharedSkill]}
        onRefreshStatus={() => undefined}
        onSwitchToForm={() => undefined}
      />
    );
    await user.click(screen.getByRole('button', { name: /代码审查专家/ }));
    await waitFor(() => expect(api.getAgentBuilderTurn).toHaveBeenCalled());
    view.unmount();
    resolvePoll?.({
      executionId: 'exec-1',
      sessionId: 'session-1',
      state: 'succeeded',
      replyText: '迟到的回复',
      draftStreaming: false,
      draft: {
        name: '迟到草稿',
        description: '',
        instructions: '',
        skillIds: []
      },
      draftParseFailed: false
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('Quick create compact one-screen layout', () => {
  function QuickHarness({ initial }: { readonly initial?: Partial<AgentCreateDraft> }) {
    const [draft, setDraft] = useState<AgentCreateDraft>({
      ...EMPTY_AGENT_DRAFT,
      ...initial
    });
    return (
      <QuickCreateAgentPane
        draft={draft}
        onChange={(patch) => setDraft((current) => ({ ...current, ...patch }))}
        runtimes={[targetRuntime, builderRuntime]}
        runtimePreferences={{}}
        runtimeStatuses={{
          [targetRuntimeId]: {
            ...targetStatus,
            executablePath: targetRuntime.executablePath,
            executableVersion: targetRuntime.version
          }
        }}
        resources={[sharedSkill, secondSkill]}
        discovery={null}
        registeringRuntimeKey={null}
        onSelectRuntime={() => undefined}
        onRefreshStatus={() => undefined}
      />
    );
  }

  it('uses compact StudioSelects and folds instructions and skills until opened', async () => {
    const user = userEvent.setup();
    render(<QuickHarness />);
    expect(screen.getByRole('combobox', { name: '运行环境' })).toBeVisible();
    expect(screen.queryByRole('textbox', { name: '角色指令' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Release Audit/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^角色指令/ }));
    expect(screen.getByRole('textbox', { name: '角色指令' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: /^挂载技能/ }));
    expect(screen.getByRole('button', { name: /Release Audit/ })).toBeVisible();
    expect(document.querySelectorAll('select')).toHaveLength(0);
  });

  it('auto-expands prefilled instructions and skills', async () => {
    render(
      <QuickHarness
        initial={{
          instructions: '预填指令',
          skillIds: [skillId]
        }}
      />
    );
    expect(await screen.findByRole('textbox', { name: '角色指令' })).toHaveValue(
      '预填指令'
    );
    expect(await screen.findByRole('button', { name: /Release Audit/ })).toBeVisible();
  });

  it('offers 跟随默认 thinking and omits thinking when creating with it', async () => {
    const user = userEvent.setup();
    const onCreated = vi.fn();
    render(
      <NewAgentDialog
        runtimes={[targetRuntime]}
        runtimeStatuses={{
          [targetRuntimeId]: {
            ...targetStatus,
            executablePath: targetRuntime.executablePath,
            executableVersion: targetRuntime.version
          }
        }}
        resources={[]}
        discovery={null}
        discoveryLoading={false}
        discoveryError={null}
        credentials={[]}
        onClose={() => undefined}
        onCreated={onCreated}
        onRefreshDiscovery={() => undefined}
        onRuntimeRegistered={() => undefined}
        onOpenConnections={() => undefined}
        onOpenRuntimes={() => undefined}
      />
    );
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: '默认模型' })).toHaveTextContent(
        'GPT 6.2 Sol'
      )
    );
    const followDefault = screen.getByRole('button', { name: '跟随默认' });
    await user.click(followDefault);
    expect(followDefault).toHaveAttribute('aria-pressed', 'true');
    await user.type(screen.getByRole('textbox', { name: '名称' }), '跟随默认助手');
    await user.click(screen.getByRole('button', { name: '仅创建' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    const draft = api.createRuntimeConfig.mock.calls[0]![0] as Record<string, unknown>;
    expect('thinking' in draft).toBe(false);
  });
});

describe('Role detail inspector, skills filter and memory card', () => {
  it('renders horizontal key/value rows, live preview, and editable identity', async () => {
    const user = userEvent.setup();
    render(
      <RoleDetailPage
        roleId={roleId}
        configs={[config]}
        roles={[role]}
        runtimes={[targetRuntime]}
        runtimeStatuses={{
          [targetRuntimeId]: {
            ...targetStatus,
            executablePath: targetRuntime.executablePath,
            executableVersion: targetRuntime.version
          }
        }}
        credentials={[]}
        resources={[sharedSkill, secondSkill]}
        resourcesError={null}
        chats={[]}
        onBack={() => undefined}
        onOpenChat={() => undefined}
        onChatWithRole={() => undefined}
        onRoleChanged={() => undefined}
        onObjectTitle={() => undefined}
      />
    );

    await screen.findByRole('heading', { name: '审查助手' });
    expect(screen.getByRole('heading', { name: '身份信息' })).toBeVisible();
    expect(screen.getByRole('heading', { name: '运行与权限' })).toBeVisible();
    expect(screen.getByRole('combobox', { name: '运行环境' })).toHaveTextContent(
      'OpenCode'
    );
    expect(screen.getByRole('combobox', { name: '默认模型' })).toHaveTextContent(
      'GPT 6.2 Sol'
    );
    expect(screen.getByText('1 技能 · 0 MCP')).toBeVisible();

    const name = screen.getByRole('textbox', { name: '名称' });
    await user.clear(name);
    await user.type(name, '新审查员');
    await waitFor(() =>
      expect(screen.getAllByText('新审查员').length).toBeGreaterThan(0)
    );
  });

  it('filters role skills between all and enabled', async () => {
    const user = userEvent.setup();
    render(
      <RoleSkillsTab
        role={role}
        runtime={targetRuntime}
        resources={[sharedSkill, secondSkill]}
        resourcesError={null}
        onRoleChanged={() => undefined}
        setResourceEnabled={() => undefined}
      />
    );
    expect(screen.getByRole('button', { name: /全部 2/ })).toBeVisible();
    expect(screen.getByRole('button', { name: /已启用 1/ })).toBeVisible();
    expect(screen.getByText('Regression Guard')).toBeVisible();
    await user.click(screen.getByRole('button', { name: /已启用 1/ }));
    expect(screen.queryByText('Regression Guard')).not.toBeInTheDocument();
    expect(screen.getByText('Release Audit')).toBeVisible();
  });

  it('wraps memory connections in a normal settings card', async () => {
    const user = userEvent.setup();
    const onOpenMemoryConnections = vi.fn();
    render(
      <RoleMcpTab
        role={role}
        roles={[role]}
        runtime={targetRuntime}
        resources={[]}
        resourcesError={null}
        credentials={[]}
        onOpenMemoryConnections={onOpenMemoryConnections}
        setResourceEnabled={() => undefined}
      />
    );
    expect(await screen.findByRole('heading', { name: '记忆连接' })).toBeVisible();
    const manage = screen.getByRole('button', { name: '管理记忆连接' });
    await user.click(manage);
    expect(onOpenMemoryConnections).toHaveBeenCalledTimes(1);
  });

  it('inserts a role template through the compact StudioSelect', async () => {
    const user = userEvent.setup();
    const patch = vi.fn();
    render(
      <RoleInstructionsTab
        role={role}
        patch={patch}
        flush={vi.fn(async () => role)}
      />
    );
    await user.click(screen.getByRole('combobox', { name: '插入角色模板' }));
    await user.click(await screen.findByRole('option', { name: /严谨代码审查员/ }));
    expect(patch).toHaveBeenCalledWith({
      instructions: expect.stringContaining('严谨的代码审查员')
    });
  });

  it('serializes avatar reset as null through the autosave queue', async () => {
    const user = userEvent.setup();
    const avatarRole = { ...role, avatar: 'emoji:🛡️:blue' };
    api.getRole.mockResolvedValue(avatarRole);
    api.updateRole.mockClear();
    render(
      <RoleDetailPage
        roleId={roleId}
        configs={[config]}
        roles={[avatarRole]}
        runtimes={[targetRuntime]}
        runtimeStatuses={{
          [targetRuntimeId]: {
            ...targetStatus,
            executablePath: targetRuntime.executablePath,
            executableVersion: targetRuntime.version
          }
        }}
        credentials={[]}
        resources={[]}
        resourcesError={null}
        chats={[]}
        onBack={() => undefined}
        onOpenChat={() => undefined}
        onChatWithRole={() => undefined}
        onRoleChanged={() => undefined}
        onObjectTitle={() => undefined}
      />
    );
    await screen.findByRole('heading', { name: '审查助手' });
    const identity = screen
      .getByRole('heading', { name: '身份信息' })
      .closest('section')!;
    await user.click(within(identity).getByRole('button', { name: '选择头像' }));
    await user.click(screen.getByRole('button', { name: '恢复默认首字' }));
    await waitFor(() => expect(api.updateRole).toHaveBeenCalled());
    expect(api.updateRole.mock.calls[0]?.[2]).toMatchObject({ avatar: null });
  });

  it('shows 待补充内容 instead of 缺包 for missing skill bodies', () => {
    render(
      <RoleSkillsTab
        role={role}
        runtime={targetRuntime}
        resources={[
          {
            ...sharedSkill,
            missing: ['body'],
            runnable: false
          }
        ]}
        resourcesError={null}
        onRoleChanged={() => undefined}
        setResourceEnabled={() => undefined}
      />
    );
    expect(screen.getByText('待补充内容')).toBeVisible();
    expect(screen.queryByText('缺包')).not.toBeInTheDocument();
  });
});
