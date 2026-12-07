// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearAllDrafts } from '../src/app/objectDrafts.js';
import { clearAllObjectSaves } from '../src/app/objectSave.js';
import {
  clearCreateAgentSession,
  patchCreateAgentSave
} from '../src/features/roles/createAgentSession.js';
import type {
  AgentBuilderTurnSnapshot,
  ResourceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeStatus
} from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  registerRuntime: vi.fn(),
  nativeStatus: vi.fn(),
  openRuntimeLogin: vi.fn(),
  createRuntimeConfig: vi.fn(),
  createRole: vi.fn(),
  startAgentBuilderTurn: vi.fn(),
  getAgentBuilderTurn: vi.fn(),
  interruptAgentBuilderTurn: vi.fn()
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

const at = '2026-12-07T00:00:00.000Z';

const runtime: RuntimeInstallation = {
  runtimeId: '11111111-1111-4111-8111-111111111111',
  kind: 'opencode',
  executablePath: '/Users/test/.opencode/bin/opencode',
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

const brewRuntime: RuntimeInstallation = {
  ...runtime,
  runtimeId: '77777777-7777-4777-8777-777777777777',
  executablePath: '/opt/homebrew/bin/opencode',
  version: 'v1.19.5'
};

const builderRuntime: RuntimeInstallation = {
  runtimeId: '22222222-2222-4222-8222-222222222222',
  kind: 'codex',
  executablePath: '/Users/test/.codex/bin/codex',
  version: 'v6.2.0',
  capabilities: {
    execution: {
      status: 'supported',
      reasonCode: 'ok',
      constraints: { builderReadOnly: true }
    }
  },
  registeredAt: at
};

const unsupportedRuntime: RuntimeInstallation = {
  ...runtime,
  runtimeId: '99999999-9999-4999-8999-999999999999',
  kind: 'antigravity',
  capabilities: {
    execution: { status: 'supported', reasonCode: 'ok', constraints: {} },
    resources: {
      status: 'supported',
      reasonCode: 'ok',
      constraints: { appendSystemPromptRefused: true }
    }
  }
};

function status(runtimeId: string, version: string, models: RuntimeNativeStatus['models']): RuntimeNativeStatus {
  return {
    runtimeId,
    executablePath:
      runtimeId === runtime.runtimeId ? runtime.executablePath : builderRuntime.executablePath,
    executableVersion: version,
    checkedAt: at,
    models,
    auth: { providerId: models[0]?.providerId ?? 'provider', status: 'present' }
  };
}

const openCodeStatus = status(runtime.runtimeId, runtime.version, [
  { providerId: 'opencode-go', modelId: 'glm-5', displayName: 'GLM-5' },
  {
    providerId: 'opencode-go',
    modelId: 'deepseek-v4.1-flash',
    displayName: 'DeepSeek V4.1 Flash',
    isDefault: true,
    efforts: ['low', 'high']
  }
]);
const codexStatus = status(builderRuntime.runtimeId, builderRuntime.version, [
  { providerId: 'openai', modelId: 'gpt-6.2-sol', displayName: 'GPT 6.2 Sol', isDefault: true },
  { providerId: 'workbuddy-ai', modelId: 'deepseek-v4.1-flash', displayName: 'DeepSeek V4.1 Flash' }
]);

const skill: ResourceSummary = {
  resourceId: '33333333-3333-4333-8333-333333333333',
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

const sharedMcp: ResourceSummary = {
  ...skill,
  resourceId: '99999999-9999-4999-8999-999999999999',
  kind: 'mcp',
  name: 'Shared MCP',
  revision: 2,
  package: {
    format: 'workbench-mcp-v1',
    transport: 'stdio',
    enabled: true,
    digest: 'sha256:shared',
    credentialIds: []
  }
};

const privateMcp: ResourceSummary = {
  ...sharedMcp,
  resourceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  name: 'Private MCP',
  revision: 1,
  ownership: { kind: 'role', roleId: 'other-role' }
};

const createdConfig: RuntimeConfigSummary = {
  runtimeConfigId: '44444444-4444-4444-8444-444444444444',
  name: '新助手',
  description: '',
  runtimeId: runtime.runtimeId,
  revision: 1,
  createdAt: at,
  updatedAt: at,
  archived: false,
  authSource: 'native_current',
  credentialIds: [],
  missing: [],
  runnable: true
};

const createdRole: RoleSummary = {
  roleId: '55555555-5555-4555-8555-555555555555',
  name: '新助手',
  description: '',
  instructions: '',
  revision: 1,
  createdAt: at,
  updatedAt: at,
  archived: false,
  runtimeConfigId: createdConfig.runtimeConfigId,
  resources: [],
  missing: [],
  runnable: true
};

function renderDialog(overrides: Partial<Parameters<typeof NewAgentDialog>[0]> = {}) {
  const onCreated = vi.fn();
  render(
    <NewAgentDialog
      runtimes={[runtime, builderRuntime]}
      runtimePreferences={{}}
      runtimeStatuses={{
        [runtime.runtimeId]: openCodeStatus,
        [builderRuntime.runtimeId]: codexStatus
      }}
      resources={[skill]}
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
      {...overrides}
    />
  );
  return onCreated;
}

beforeEach(() => {
  api.registerRuntime.mockResolvedValue(runtime);
  api.nativeStatus.mockResolvedValue(openCodeStatus);
  api.createRuntimeConfig.mockResolvedValue(createdConfig);
  api.createRole.mockResolvedValue(createdRole);
  api.openRuntimeLogin.mockResolvedValue({ status: 'opened', runtimeId: runtime.runtimeId });
  api.startAgentBuilderTurn.mockResolvedValue({
    executionId: '66666666-6666-4666-8666-666666666666',
    sessionId: 'builder-session',
    state: 'preparing'
  });
  api.interruptAgentBuilderTurn.mockResolvedValue({});
});

afterEach(() => {
  cleanup();
  clearAllDrafts();
  clearAllObjectSaves();
  vi.clearAllMocks();
});

describe('NewAgentDialog quick create', () => {
  it('preselects an explicitly requested runtime id', async () => {
    renderDialog({ initialRuntimeId: builderRuntime.runtimeId });
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: '运行环境' })).toHaveTextContent(
        'Codex CLI'
      )
    );
  });

  it('highlights a non-preferred version of a multi-version CLI', async () => {
    renderDialog({
      runtimes: [runtime, brewRuntime],
      runtimePreferences: { opencode: runtime.runtimeId },
      runtimeStatuses: { [runtime.runtimeId]: openCodeStatus },
      initialRuntimeId: brewRuntime.runtimeId
    });
    await waitFor(() => {
      expect(screen.getByRole('combobox', { name: '运行环境' })).toHaveTextContent(
        'OpenCode'
      );
      expect(screen.getByRole('combobox', { name: '已安装版本' })).toHaveTextContent(
        'v1.19.5'
      );
    });
  });

  it('auto-selects the first ready CLI and creates the config, role and mounted skill in one flow', async () => {
    const user = userEvent.setup();
    const onCreated = renderDialog();

    expect(screen.getByRole('heading', { name: '新建智能体' })).toBeVisible();
    expect(screen.getByRole('tab', { name: '快速创建' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: '运行环境' })).toHaveTextContent(
        'OpenCode'
      )
    );
    expect(screen.getByRole('combobox', { name: '默认模型' })).toHaveTextContent(
      'DeepSeek V4.1 Flash'
    );

    await user.type(screen.getByRole('textbox', { name: '名称' }), '审查助手');
    await user.type(screen.getByRole('textbox', { name: '一句话简介' }), '找回归风险');
    await user.click(screen.getByRole('button', { name: /^角色指令/ }));
    await user.type(screen.getByRole('textbox', { name: '角色指令' }), '先给结论');
    await user.click(screen.getByRole('button', { name: /^挂载技能/ }));
    await user.click(
      screen.getByRole('button', { name: /Release Audit/ })
    );
    await user.click(screen.getByRole('button', { name: '创建并开始对话' }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(api.createRuntimeConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeId: runtime.runtimeId,
        model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
        authSource: 'native_current'
      })
    );
    expect(api.createRole).toHaveBeenCalledWith(
      expect.objectContaining({
        name: '审查助手',
        description: '找回归风险',
        instructions: '先给结论',
        runtimeConfigId: createdConfig.runtimeConfigId,
        resources: [{ resourceId: skill.resourceId, revision: skill.revision }]
      })
    );
    expect(onCreated).toHaveBeenCalledWith(createdRole, {
      startChat: true,
      config: createdConfig
    });
  });

  it('keeps name mandatory and supports creating without starting a chat', async () => {
    const user = userEvent.setup();
    const onCreated = renderDialog();
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: '运行环境' })).toHaveTextContent(
        'OpenCode'
      )
    );
    expect(screen.getByRole('button', { name: '仅创建' })).toBeDisabled();
    await user.type(screen.getByRole('textbox', { name: '名称' }), '只建不聊');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '仅创建' })).toBeEnabled()
    );
    await user.click(screen.getByRole('button', { name: '仅创建' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(onCreated).toHaveBeenCalledWith(createdRole, {
      startChat: false,
      config: createdConfig
    });
  });

  it('clones a template name, avatar, model and shared skill', async () => {
    const user = userEvent.setup();
    const templateConfig: RuntimeConfigSummary = {
      ...createdConfig,
      runtimeConfigId: '77777777-7777-4777-8777-777777777777',
      model: { providerId: 'opencode-go', modelId: 'glm-5' }
    };
    const template: RoleSummary = {
      ...createdRole,
      name: '原件',
      description: '原简介',
      instructions: '原指令',
      avatar: 'emoji:🚀:blue',
      runtimeConfigId: templateConfig.runtimeConfigId,
      resources: [{ resourceId: skill.resourceId, revision: skill.revision }]
    };
    const onCreated = renderDialog({
      template,
      configs: [templateConfig]
    });
    expect(screen.getByRole('heading', { name: '复制智能体' })).toBeVisible();
    expect(screen.getByRole('textbox', { name: '名称' })).toHaveValue('原件 副本');
    await user.click(screen.getByRole('button', { name: '仅创建' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(api.createRole).toHaveBeenCalledWith(
      expect.objectContaining({
        name: '原件 副本',
        avatar: 'emoji:🚀:blue',
        instructions: '原指令',
        resources: [{ resourceId: skill.resourceId, revision: skill.revision }]
      })
    );
  });

  it('clones only shared non-skill resources and honors unchecking a template skill', async () => {
    const user = userEvent.setup();
    const templateConfig: RuntimeConfigSummary = {
      ...createdConfig,
      runtimeConfigId: '77777777-7777-4777-8777-777777777777',
      model: { providerId: 'opencode-go', modelId: 'glm-5' }
    };
    const template: RoleSummary = {
      ...createdRole,
      name: '原件',
      runtimeConfigId: templateConfig.runtimeConfigId,
      resources: [
        { resourceId: skill.resourceId, revision: skill.revision },
        { resourceId: sharedMcp.resourceId, revision: sharedMcp.revision },
        { resourceId: privateMcp.resourceId, revision: privateMcp.revision }
      ]
    };
    const onCreated = renderDialog({
      template,
      configs: [templateConfig],
      resources: [skill, sharedMcp, privateMcp]
    });
    const skillPill = screen.getByRole('button', { name: /Release Audit/ });
    expect(skillPill).toHaveAttribute('aria-pressed', 'true');
    await user.click(skillPill);
    expect(skillPill).toHaveAttribute('aria-pressed', 'false');
    await user.click(screen.getByRole('button', { name: '仅创建' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(api.createRole).toHaveBeenCalledWith(
      expect.objectContaining({
        resources: [{ resourceId: sharedMcp.resourceId, revision: sharedMcp.revision }]
      })
    );
    const createdResources = api.createRole.mock.calls[0]![0].resources ?? [];
    expect(createdResources).not.toContainEqual(
      expect.objectContaining({ resourceId: skill.resourceId })
    );
    expect(createdResources).not.toContainEqual(
      expect.objectContaining({ resourceId: privateMcp.resourceId })
    );
  });

  it('allows 仅创建 when the chosen CLI is logged out and has no model yet', async () => {
    const user = userEvent.setup();
    api.nativeStatus.mockResolvedValue({
      ...openCodeStatus,
      models: [],
      auth: { providerId: 'opencode-go', status: 'absent' }
    });
    const onCreated = renderDialog({
      runtimeStatuses: {
        [runtime.runtimeId]: {
          ...openCodeStatus,
          models: [],
          auth: { providerId: 'opencode-go', status: 'absent' }
        }
      }
    });
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: '运行环境' })).toHaveTextContent(
        'OpenCode'
      )
    );
    await user.type(screen.getByRole('textbox', { name: '名称' }), '未登录助手');
    expect(screen.getByRole('button', { name: '仅创建' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '创建并开始对话' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '仅创建' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1);
    const configDraft = api.createRuntimeConfig.mock.calls[0]![0] as Record<string, unknown>;
    expect('model' in configDraft).toBe(false);
  });

  it('offers an explicit unlock after an uncertain create write', async () => {
    const user = userEvent.setup();
    patchCreateAgentSave({ writeUncertain: 'config', error: 'response lost' });
    renderDialog();
    expect(screen.getByText(/运行配置写入结果未确认/)).toBeVisible();
    expect(screen.getByRole('button', { name: '仅创建' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '我已核对目录，重新开始创建' }));
    expect(screen.queryByText(/运行配置写入结果未确认/)).not.toBeInTheDocument();
    await user.type(screen.getByRole('textbox', { name: '名称' }), '重新开始');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '仅创建' })).toBeEnabled()
    );
    clearCreateAgentSession();
  });
});

describe('NewAgentDialog AI builder', () => {
  it('auto-selects a ready read-only CLI, merges the generated draft and updates the preview', async () => {
    const user = userEvent.setup();
    const onCreated = renderDialog();
    await user.click(screen.getByRole('tab', { name: /AI 帮我创建/ }));
    const builderCli = screen.getByRole('combobox', { name: '生成助手 CLI' });
    expect(builderCli).toHaveTextContent('Codex CLI');
    expect(builderCli).toHaveTextContent('v6.2.0');

    await user.click(screen.getByRole('button', { name: /代码审查专家/ }));
    expect(api.startAgentBuilderTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeId: builderRuntime.runtimeId,
        model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
        userRequest: '代码审查专家：严格排查回归风险、测试缺失与边界漏洞',
        targetRuntime: expect.objectContaining({
          kind: 'opencode',
          supportsSkills: true
        })
      })
    );

    const succeeded: AgentBuilderTurnSnapshot = {
      executionId: '66666666-6666-4666-8666-666666666666',
      sessionId: 'builder-session',
      state: 'succeeded',
      replyText: '已拟好草案。',
      draftParseFailed: false,
      draft: {
        name: '架构审查员',
        description: '排查边界漏洞',
        instructions: '## 检查列表',
        skillIds: [skill.resourceId]
      }
    };
    api.getAgentBuilderTurn.mockResolvedValue(succeeded);
    await waitFor(
      () =>
        expect(screen.getByRole('textbox', { name: '预览名称' })).toHaveValue(
          '架构审查员'
        ),
      { timeout: 3_000 }
    );
    expect(screen.getByRole('textbox', { name: '预览简介' })).toHaveValue('排查边界漏洞');
    expect(screen.getByText('Release Audit')).toBeVisible();

    await user.click(screen.getByRole('button', { name: '展开完整表单' }));
    expect(screen.getByRole('tab', { name: '快速创建' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(screen.getByRole('textbox', { name: '名称' })).toHaveValue('架构审查员');
    expect(screen.getByRole('textbox', { name: '角色指令' })).toHaveValue(
      '## 检查列表'
    );
  });

  it('lets the user choose a non-default builder model for the turn', async () => {
    const user = userEvent.setup();
    renderDialog();
    await user.click(screen.getByRole('tab', { name: /AI 帮我创建/ }));
    const modelSelect = await screen.findByRole('combobox', {
      name: 'AI 构建助手模型'
    });
    await user.click(modelSelect);
    const workbuddyOption = (await screen.findAllByRole('option')).find((option) =>
      option.textContent?.includes('workbuddy-ai')
    );
    expect(workbuddyOption).toBeDefined();
    await user.click(workbuddyOption!);
    await user.click(screen.getByRole('button', { name: /代码审查专家/ }));
    expect(api.startAgentBuilderTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        model: { providerId: 'workbuddy-ai', modelId: 'deepseek-v4.1-flash' }
      })
    );
    expect(
      api.startAgentBuilderTurn.mock.calls[0]![0].nativeSessionRef
    ).toBeUndefined();
  });

  it('reports supportsSkills=false when the target runtime refuses appended prompts', async () => {    const user = userEvent.setup();
    renderDialog({
      runtimes: [unsupportedRuntime, builderRuntime],
      runtimeStatuses: {
        [unsupportedRuntime.runtimeId]: status(
          unsupportedRuntime.runtimeId,
          unsupportedRuntime.version,
          [{ providerId: 'google', modelId: 'gemini', isDefault: true }]
        ),
        [builderRuntime.runtimeId]: {
          ...codexStatus,
          auth: { providerId: 'openai', status: 'absent' }
        }
      }
    });
    await user.click(screen.getByRole('combobox', { name: '运行环境' }));
    await user.click(await screen.findByRole('option', { name: /Antigravity/ }));
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: '运行环境' })).toHaveTextContent(
        'Antigravity'
      )
    );
    await user.click(screen.getByRole('tab', { name: /AI 帮我创建/ }));
    await user.click(screen.getByRole('button', { name: /代码审查专家/ }));
    expect(api.startAgentBuilderTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        targetRuntime: expect.objectContaining({
          kind: 'antigravity',
          supportsSkills: false
        })
      })
    );
  });

  it('stops an active builder turn', async () => {    const user = userEvent.setup();
    renderDialog();
    await user.click(screen.getByRole('tab', { name: /AI 帮我创建/ }));
    api.getAgentBuilderTurn.mockResolvedValue({
      executionId: '66666666-6666-4666-8666-666666666666',
      sessionId: 'builder-session',
      state: 'running',
      replyText: '生成中…',
      draft: null,
      draftParseFailed: false
    });
    await user.click(screen.getByRole('button', { name: /代码审查专家/ }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '停止' })).toBeVisible()
    );
    await user.click(screen.getByRole('button', { name: '停止' }));
    expect(api.interruptAgentBuilderTurn).toHaveBeenCalledWith(
      '66666666-6666-4666-8666-666666666666',
      expect.any(String)
    );
  });
});
