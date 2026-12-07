// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { StrictMode } from 'react';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../src/shared/api/client.js';
import { clearAllDrafts } from '../src/app/objectDrafts.js';
import { clearAllObjectSaves } from '../src/app/objectSave.js';
import type {
  ChatSummary,
  CredentialSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeStatus
} from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  listChats: vi.fn(),
  listRoles: vi.fn(),
  listRuntimeConfigs: vi.fn(),
  listRuntimesWithPreferences: vi.fn(),
  discoverRuntimes: vi.fn(),
  listCredentials: vi.fn(),
  listResources: vi.fn(),
  getRole: vi.fn(),
  resolveRole: vi.fn(),
  registerRuntime: vi.fn(),
  nativeStatus: vi.fn(),
  getRuntimeConfig: vi.fn(),
  createRuntimeConfig: vi.fn(),
  updateRuntimeConfig: vi.fn(),
  createRole: vi.fn(),
  updateRole: vi.fn(),
  createChat: vi.fn(),
  getChat: vi.fn(),
  listAllRecords: vi.fn(),
  listAllInputs: vi.fn(),
  getChatProjectContext: vi.fn(),
  listChatTerminals: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    listAllRecords: api.listAllRecords,
    listAllInputs: api.listAllInputs,
    chatApi: {
      ...actual.chatApi,
      ...api
    }
  };
});

const { NewAgentDialog } = await import('../src/features/roles/NewAgentDialog.js');
const { RoleSettings } = await import('../src/features/roles/RoleSettings.js');
const { RoleDetailPage } = await import('../src/features/roles/RoleDetailPage.js');
const { NewChat } = await import('../src/features/chat/NewChat.js');
const { ChatWorkspace } = await import('../src/features/chat/ChatWorkspace.js');
const { App } = await import('../src/App.js');

const opencodeRuntime: RuntimeInstallation = {
  runtimeId: '11111111-1111-4111-8111-111111111111',
  kind: 'opencode',
  executablePath: '/opt/homebrew/bin/opencode',
  version: 'v1.4.2',
  capabilities: { execution: { status: 'supported', reasonCode: 'ok', constraints: {} } },
  registeredAt: '2026-12-04T00:00:00.000Z'
};

const agyRuntime: RuntimeInstallation = {
  runtimeId: '22222222-2222-4222-8222-222222222222',
  kind: 'antigravity',
  executablePath: '/usr/local/bin/agy',
  version: 'v2.0.1',
  capabilities: { execution: { status: 'supported', reasonCode: 'ok', constraints: {} } },
  registeredAt: '2026-12-04T00:00:00.000Z'
};

const opencodeStatus = (providerId?: string): RuntimeNativeStatus => ({
  runtimeId: opencodeRuntime.runtimeId,
  executablePath: opencodeRuntime.executablePath,
  executableVersion: opencodeRuntime.version,
  checkedAt: '2026-12-04T00:00:00.000Z',
  nativeStore: { status: 'ready' },
  models: [
    {
      providerId: 'opencode-go',
      modelId: 'glm-5',
      displayName: 'GLM-5'
    },
    {
      providerId: 'opencode-go',
      modelId: 'deepseek-v4.1-flash',
      displayName: 'DeepSeek V4.1 Flash',
      isDefault: true
    }
  ],
  ...(providerId === undefined
    ? {}
    : {
        auth: {
          providerId,
          status: 'present',
          reasonCode: 'native_account_present'
        }
      })
});

const agyStatus = (providerId?: string): RuntimeNativeStatus => ({
  runtimeId: agyRuntime.runtimeId,
  executablePath: agyRuntime.executablePath,
  executableVersion: agyRuntime.version,
  checkedAt: '2026-12-04T00:00:00.000Z',
  nativeStore: { status: 'ready' },
  models: [
    {
      providerId: 'google',
      modelId: 'gemini-4-neon',
      displayName: 'Gemini 4 Neon',
      defaultEffort: 'high',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      isDefault: true
    },
    {
      providerId: 'google',
      modelId: 'gemini-4-flash',
      displayName: 'Gemini 4 Flash',
      defaultEffort: 'medium',
      efforts: ['low', 'medium']
    }
  ],
  ...(providerId === undefined
    ? {}
    : {
        auth: {
          providerId,
          status: 'present',
          reasonCode: 'native_account_present'
        }
      })
});

const baseConfig: RuntimeConfigSummary = {
  runtimeConfigId: '33333333-3333-4333-8333-333333333333',
  name: '代码助手配置',
  description: '',
  runtimeId: opencodeRuntime.runtimeId,
  model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
  authSource: 'native_current',
  credentialIds: [],
  revision: 1,
  createdAt: '2026-12-04T00:00:00.000Z',
  updatedAt: '2026-12-04T00:00:00.000Z',
  archived: false,
  missing: [],
  runnable: true
};

const baseRole: RoleSummary = {
  roleId: '44444444-4444-4444-8444-444444444444',
  name: '代码助手',
  description: '负责架构与审查',
  instructions: '先读文档再动手',
  runtimeConfigId: baseConfig.runtimeConfigId,
  revision: 1,
  createdAt: '2026-12-04T00:00:00.000Z',
  updatedAt: '2026-12-04T00:00:00.000Z',
  archived: false,
  resources: [],
  missing: [],
  runnable: true
};

const emptyDiscovery = {
  observedAt: '2026-12-04T00:00:00.000Z',
  status: 'complete' as const,
  candidates: []
};

beforeEach(() => {
  window.sessionStorage.clear();
  window.history.replaceState({}, '', '/');
  api.registerRuntime.mockImplementation(async (_path: string, kind: string) =>
    kind === 'antigravity' ? agyRuntime : opencodeRuntime
  );
  api.nativeStatus.mockImplementation(async (runtimeId: string, providerId?: string) =>
    runtimeId === agyRuntime.runtimeId ? agyStatus(providerId) : opencodeStatus(providerId)
  );
  api.listChats.mockResolvedValue([]);
  api.listRoles.mockResolvedValue([baseRole]);
  api.listRuntimeConfigs.mockResolvedValue([baseConfig]);
  api.listRuntimesWithPreferences.mockResolvedValue({
    installations: [opencodeRuntime, agyRuntime],
    preferences: {}
  });
  api.discoverRuntimes.mockResolvedValue(emptyDiscovery);
  api.listCredentials.mockResolvedValue([]);
  api.listResources.mockResolvedValue([]);
  api.getRole.mockResolvedValue(baseRole);
  api.getRuntimeConfig.mockResolvedValue(baseConfig);
  api.resolveRole.mockResolvedValue({
    role: { roleId: baseRole.roleId, revision: baseRole.revision },
    scopeId: baseRole.roleId,
    settings: {
      model: baseConfig.model,
      thinking: baseConfig.thinking
    },
    fieldSources: { model: 'runtime-config' },
    runnable: true,
    missing: []
  });
  api.listAllRecords.mockResolvedValue([]);
  api.listAllInputs.mockResolvedValue([]);
  api.getChatProjectContext.mockResolvedValue({ authorizedRoots: [] });
  api.listChatTerminals.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  clearAllDrafts();
  clearAllObjectSaves();
  window.sessionStorage.clear();
  window.history.replaceState({}, '', '/');
  vi.clearAllMocks();
});

describe('RUX-4B Agent UX Redesign', () => {
  it('auto-preselects isDefault models on brand click, filters models by search, links real efforts, and supports 创建并开始对话', async () => {
    const user = userEvent.setup();
    const createdConfig: RuntimeConfigSummary = {
      ...baseConfig,
      runtimeConfigId: '55555555-5555-4555-8555-555555555555',
      runtimeId: agyRuntime.runtimeId,
      model: { providerId: 'google', modelId: 'gemini-4-neon' },
      thinking: { variant: 'xhigh' }
    };
    const createdRole: RoleSummary = {
      ...baseRole,
      roleId: '66666666-6666-4666-8666-666666666666',
      name: 'Neon 专家',
      runtimeConfigId: createdConfig.runtimeConfigId
    };
    api.createRuntimeConfig.mockResolvedValue(createdConfig);
    api.createRole.mockResolvedValue(createdRole);
    const onCreated = vi.fn();

    render(
      <NewAgentDialog
        runtimes={[opencodeRuntime, agyRuntime]}
        runtimePreferences={{}}
        discovery={emptyDiscovery}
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

    // Pick OpenCode -> auto-preselects isDefault=true model and hides empty efforts.
    await user.click(screen.getByRole('combobox', { name: '运行环境' }));
    await user.click(await screen.findByRole('option', { name: /OpenCode/ }));
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: '默认模型' })).toHaveTextContent(
        'DeepSeek V4.1 Flash'
      )
    );
    expect(screen.queryByRole('radiogroup', { name: '思考强度' })).not.toBeInTheDocument();

    // Searchable model filter narrows the StudioSelect listbox.
    await user.click(screen.getByRole('combobox', { name: '默认模型' }));
    await user.type(screen.getByRole('searchbox', { name: '搜索选项' }), 'glm');
    await user.click(await screen.findByRole('option', { name: /GLM-5/ }));

    // Switch runtime to Antigravity -> auto-preselects Gemini 4 Neon + shows thinking pills.
    await user.click(screen.getByRole('combobox', { name: '运行环境' }));
    await user.click(await screen.findByRole('option', { name: /Antigravity/ }));
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: '默认模型' })).toHaveTextContent(
        /Gemini 4 Neon/
      )
    );
    expect(screen.getByRole('radio', { name: /高\s*high/ })).toHaveAttribute('aria-checked', 'true');
    await user.click(screen.getByRole('radio', { name: /超高\s*xhigh/ }));

    // Fill name -> primary CTA "创建并开始对话" enables immediately even with empty instructions, and passes startChat: true
    await user.type(screen.getByRole('textbox', { name: '名称' }), 'Neon 专家');
    expect(screen.getByRole('button', { name: '创建并开始对话' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: /^角色指令/ }));
    await user.type(screen.getByRole('textbox', { name: '角色指令' }), '专注架构审查。');
    expect(screen.getByRole('button', { name: '创建并开始对话' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: '创建并开始对话' }));

    await waitFor(() =>
      expect(onCreated).toHaveBeenCalledWith(createdRole, {
        startChat: true,
        config: createdConfig
      })
    );
    expect(api.createRuntimeConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeId: agyRuntime.runtimeId,
        model: { providerId: 'google', modelId: 'gemini-4-neon' },
        thinking: { variant: 'xhigh' },
        authSource: 'native_current'
      })
    );
  });

  it('R1-01: always creates a dedicated RuntimeConfig and optimistically rebinds the role on cross-brand switch without in-place PATCH', async () => {
    const user = userEvent.setup();
    const roleWithLegacyOverride: RoleSummary = {
      ...baseRole,
      model: { providerId: 'opencode-go', modelId: 'glm-5' },
      thinking: { variant: 'low' }
    };
    const clonedCfg: RuntimeConfigSummary = {
      ...baseConfig,
      runtimeConfigId: '77770000-0000-4000-8000-000000000001',
      runtimeId: agyRuntime.runtimeId,
      model: { providerId: 'google', modelId: 'gemini-4-flash' },
      thinking: { variant: 'medium' },
      revision: 1
    };
    const updatedRole: RoleSummary = {
      ...roleWithLegacyOverride,
      runtimeConfigId: clonedCfg.runtimeConfigId,
      model: undefined,
      thinking: undefined,
      revision: 2
    };
    api.listRoles.mockResolvedValue([roleWithLegacyOverride]);
    api.createRuntimeConfig.mockResolvedValue(clonedCfg);
    api.updateRole.mockResolvedValue(updatedRole);
    const onChanged = vi.fn();
    const onConfigChanged = vi.fn();

    render(
      <RoleSettings
        role={roleWithLegacyOverride}
        configs={[baseConfig]}
        roles={[roleWithLegacyOverride]}
        runtimes={[opencodeRuntime, agyRuntime]}
        runtimePreferences={{}}
        credentials={[]}
        onChanged={onChanged}
        onConfigChanged={onConfigChanged}
      />
    );

    await waitFor(() =>
      expect(screen.getByRole('radio', { name: /OpenCode/ })).toHaveAttribute('aria-checked', 'true')
    );

    // Switch cross-brand to Antigravity
    await user.click(screen.getByRole('radio', { name: /Antigravity/ }));
    await waitFor(() =>
      expect(screen.getByRole('option', { name: /Gemini 4 Neon.*默认/ })).toHaveAttribute(
        'aria-selected',
        'true'
      )
    );

    // Select xhigh, then switch to Gemini 4 Flash (only supports low/medium -> reconciles to defaultEffort=medium)
    await user.click(screen.getByRole('radio', { name: /超高\s*xhigh/ }));
    expect(screen.getByRole('radio', { name: /超高\s*xhigh/ })).toHaveAttribute('aria-checked', 'true');
    await user.click(screen.getByRole('option', { name: /Gemini 4 Flash/ }));
    expect(screen.getByRole('radio', { name: /中\s*medium/ })).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByRole('radio', { name: /超高\s*xhigh/ })).not.toBeInTheDocument();

    // Save: two-stage pre-write check -> always createRuntimeConfig + optimistic updateRole (never updateRuntimeConfig)
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));
    await waitFor(() => expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1));
    expect(api.updateRuntimeConfig).not.toHaveBeenCalled();
    expect(api.listChats).toHaveBeenCalled();
    expect(api.listRoles).toHaveBeenCalledWith(true);
    expect(api.getRuntimeConfig).toHaveBeenCalledWith(baseConfig.runtimeConfigId);
    expect(api.createRuntimeConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeId: agyRuntime.runtimeId,
        model: { providerId: 'google', modelId: 'gemini-4-flash' },
        thinking: { variant: 'medium' }
      })
    );
    await waitFor(() =>
      expect(api.updateRole).toHaveBeenCalledWith(
        roleWithLegacyOverride.roleId,
        roleWithLegacyOverride.revision,
        expect.objectContaining({
          runtimeConfigId: clonedCfg.runtimeConfigId,
          model: null,
          thinking: null
        })
      )
    );
    expect(onConfigChanged).toHaveBeenCalledWith(clonedCfg);
    expect(onChanged).toHaveBeenCalledWith(updatedRole);
  });

  it('auto-clones RuntimeConfig without mutating sibling role when switching Runtime on a shared config', async () => {
    const user = userEvent.setup();
    const siblingRole: RoleSummary = {
      ...baseRole,
      roleId: '77777777-7777-4777-8777-777777777777',
      name: '共享同一配置的兄弟角色'
    };
    const clonedCfg: RuntimeConfigSummary = {
      ...baseConfig,
      runtimeConfigId: '88888888-8888-4888-8888-888888888888',
      runtimeId: agyRuntime.runtimeId,
      model: { providerId: 'google', modelId: 'gemini-4-neon' },
      thinking: { variant: 'high' }
    };
    api.listRoles.mockResolvedValue([baseRole, siblingRole]);
    api.createRuntimeConfig.mockResolvedValue(clonedCfg);
    api.updateRole.mockResolvedValue({
      ...baseRole,
      runtimeConfigId: clonedCfg.runtimeConfigId,
      revision: 2
    });

    render(
      <RoleSettings
        role={baseRole}
        configs={[baseConfig]}
        roles={[baseRole, siblingRole]}
        runtimes={[opencodeRuntime, agyRuntime]}
        runtimePreferences={{}}
        credentials={[]}
        onChanged={() => undefined}
        onConfigChanged={() => undefined}
      />
    );

    await waitFor(() => expect(screen.getByRole('radio', { name: /Antigravity/ })).toBeVisible());
    await user.click(screen.getByRole('radio', { name: /Antigravity/ }));
    await waitFor(() =>
      expect(screen.getByRole('option', { name: /Gemini 4 Neon/ })).toHaveAttribute(
        'aria-selected',
        'true'
      )
    );
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));

    await waitFor(() => expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1));
    expect(api.updateRuntimeConfig).not.toHaveBeenCalled();
    expect(api.updateRole).toHaveBeenCalledWith(
      baseRole.roleId,
      baseRole.revision,
      expect.objectContaining({ runtimeConfigId: clonedCfg.runtimeConfigId })
    );
  });

  it('blocks Runtime switch in RoleSettings when the role has an active running chat', async () => {
    const user = userEvent.setup();
    const runningChat: ChatSummary = {
      chatId: '99999999-9999-4999-8999-999999999999',
      roleId: baseRole.roleId,
      title: '进行中的对话',
      status: 'active',
      queuePaused: false,
      settings: {},
      revision: 1,
      currentExecutionId: 'exec-1',
      currentExecutionState: 'running',
      createdAt: '2026-12-04T00:00:00.000Z',
      updatedAt: '2026-12-04T00:00:00.000Z'
    };
    api.listChats.mockResolvedValue([runningChat]);

    render(
      <RoleSettings
        role={baseRole}
        configs={[baseConfig]}
        roles={[baseRole]}
        runtimes={[opencodeRuntime, agyRuntime]}
        runtimePreferences={{}}
        credentials={[]}
        onChanged={() => undefined}
      />
    );

    await waitFor(() => expect(screen.getByRole('radio', { name: /Antigravity/ })).toBeVisible());
    await user.click(screen.getByRole('radio', { name: /Antigravity/ }));
    await waitFor(() =>
      expect(screen.getByRole('option', { name: /Gemini 4 Neon/ })).toHaveAttribute(
        'aria-selected',
        'true'
      )
    );
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/进行中|忙碌|排队/);
    expect(api.updateRuntimeConfig).not.toHaveBeenCalled();
    expect(api.createRuntimeConfig).not.toHaveBeenCalled();
  });

  it('blocks workbench_credential save fail-closed while credentialsError is active', async () => {
    const user = userEvent.setup();
    const codexRuntime: RuntimeInstallation = {
      ...opencodeRuntime,
      runtimeId: 'eeee5555-5555-4555-8555-555555555555',
      kind: 'codex',
      executablePath: '/opt/homebrew/bin/codex',
      version: 'v0.170.0'
    };
    const codexConfig: RuntimeConfigSummary = {
      ...baseConfig,
      runtimeId: codexRuntime.runtimeId,
      model: { providerId: 'openai', modelId: 'gpt-6.2-sol' }
    };
    api.nativeStatus.mockResolvedValue({
      runtimeId: codexRuntime.runtimeId,
      executablePath: codexRuntime.executablePath,
      executableVersion: codexRuntime.version,
      checkedAt: '2026-12-04T00:00:00.000Z',
      nativeStore: { status: 'ready' },
      models: [{ providerId: 'openai', modelId: 'gpt-6.2-sol', efforts: ['low', 'high'] }],
      auth: { providerId: 'openai', status: 'present', reasonCode: 'native_account_present' }
    });
    api.getRuntimeConfig.mockResolvedValue(codexConfig);
    render(
      <RoleSettings
        role={baseRole}
        configs={[codexConfig]}
        roles={[baseRole]}
        runtimes={[codexRuntime]}
        runtimePreferences={{}}
        credentials={[]}
        credentialsError="凭据目录读取失败"
        onChanged={() => undefined}
      />
    );

    await waitFor(() =>
      expect(screen.getByRole('radio', { name: '使用工作台 API Key' })).toBeVisible()
    );
    await user.click(screen.getByRole('radio', { name: '使用工作台 API Key' }));
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));

    await waitFor(() =>
      expect(
        screen.getAllByRole('alert').some((el) => /凭据|加载失败/.test(el.textContent ?? ''))
      ).toBe(true)
    );
    expect(api.updateRuntimeConfig).not.toHaveBeenCalled();
  });

  it('renders distilled RoleDetailPage header, flat 5 tabs, real effective config, and empty-state CTA', async () => {
    const user = userEvent.setup();
    const onChatWithRole = vi.fn();
    const cfgWithThinking: RuntimeConfigSummary = {
      ...baseConfig,
      runtimeId: agyRuntime.runtimeId,
      model: { providerId: 'google', modelId: 'gemini-4-neon' },
      thinking: { variant: 'xhigh' }
    };

    render(
      <RoleDetailPage
        roleId={baseRole.roleId}
        configs={[cfgWithThinking]}
        roles={[baseRole]}
        runtimes={[agyRuntime]}
        credentials={[]}
        resources={[]}
        resourcesError={null}
        chats={[]}
        onBack={() => undefined}
        onOpenChat={() => undefined}
        onChatWithRole={onChatWithRole}
        onRoleChanged={() => undefined}
        onObjectTitle={() => undefined}
      />
    );

    await screen.findByRole('heading', { name: '代码助手' });
    // Single-line effective config in the header
    expect(screen.getAllByText(/Antigravity/).length).toBeGreaterThan(0);

    // Four intent tabs, no legacy 7-tab surface
    const nav = screen.getByRole('tablist', { name: '智能体配置' });
    for (const pattern of [/^通用与模型/, /^角色指令/, /^技能/, /^MCP 服务/]) {
      expect(within(nav).getByRole('tab', { name: pattern })).toBeVisible();
    }
    expect(screen.queryByRole('tab', { name: '概览' })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: '工作队列' })).not.toBeInTheDocument();
    expect(screen.queryByText(/r1|r2|修订/)).not.toBeInTheDocument();

    // One-click start chat from the real header action
    await user.click(screen.getByRole('button', { name: '开始对话' }));
    expect(onChatWithRole).toHaveBeenCalledWith(baseRole.roleId);
  });

  it('shows real effective Runtime, model, and thinking in NewChat without 模型未核验', () => {
    const cfgWithThinking: RuntimeConfigSummary = {
      ...baseConfig,
      runtimeId: agyRuntime.runtimeId,
      model: { providerId: 'google', modelId: 'gemini-4-neon' },
      thinking: { variant: 'xhigh' }
    };
    render(
      <NewChat
        roles={[baseRole]}
        configs={[cfgWithThinking]}
        runtimes={[agyRuntime]}
        loading={false}
        error={null}
        busy={false}
        submitError={null}
        onCreate={async () => undefined}
        onCancel={() => undefined}
      />
    );

    const radio = screen.getByRole('radio', { name: /代码助手/ });
    expect(radio).toHaveTextContent('Antigravity');
    expect(radio).toHaveTextContent('google / gemini-4-neon');
    expect(radio).toHaveTextContent('思考：超高');
    expect(screen.queryByText('模型未核验')).not.toBeInTheDocument();
  });

  it('creates an agent with 创建并开始对话 in App and navigates straight into /chats/<chatId>', async () => {
    const user = userEvent.setup();
    window.history.replaceState({}, '', '/roles');
    const createdConfig: RuntimeConfigSummary = {
      ...baseConfig,
      runtimeConfigId: 'aaaa1111-1111-4111-8111-111111111111'
    };
    const createdRole: RoleSummary = {
      ...baseRole,
      roleId: 'bbbb2222-2222-4222-8222-222222222222',
      name: '直达对话助手',
      runtimeConfigId: createdConfig.runtimeConfigId
    };
    const createdChat: ChatSummary = {
      chatId: 'cccc3333-3333-4333-8333-333333333333',
      roleId: createdRole.roleId,
      title: '新对话',
      status: 'active',
      queuePaused: false,
      settings: {},
      revision: 1,
      createdAt: '2026-12-04T00:00:00.000Z',
      updatedAt: '2026-12-04T00:00:00.000Z'
    };
    api.createRuntimeConfig.mockResolvedValue(createdConfig);
    api.createRole.mockResolvedValue(createdRole);
    api.createChat.mockResolvedValue(createdChat);
    api.getChat.mockResolvedValue(createdChat);

    render(<App />);
    await user.click(await screen.findByRole('button', { name: '新建智能体' }));
    await user.click(screen.getByRole('combobox', { name: '运行环境' }));
    await user.click(await screen.findByRole('option', { name: /OpenCode/ }));
    await user.type(await screen.findByRole('textbox', { name: '名称' }), '直达对话助手');
    await user.click(screen.getByRole('button', { name: /^角色指令/ }));
    await user.type(screen.getByRole('textbox', { name: '角色指令' }), '保持简洁回答。');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '创建并开始对话' })).toBeEnabled()
    );
    await user.click(screen.getByRole('button', { name: '创建并开始对话' }));

    await waitFor(() =>
      expect(api.createChat).toHaveBeenCalledWith({ roleId: createdRole.roleId })
    );
    await waitFor(() =>
      expect(window.location.pathname).toBe(`/chats/${createdChat.chatId}`)
    );
  });

  it('shows 调整智能体设置 shortcut on ChatWorkspace queuePaused banner for runtime/auth failures only', async () => {
    const user = userEvent.setup();
    const pausedChat: ChatSummary = {
      chatId: 'dddd4444-4444-4444-8444-444444444444',
      roleId: baseRole.roleId,
      title: '暂停的对话',
      status: 'active',
      queuePaused: true,
      settings: {},
      revision: 1,
      createdAt: '2026-12-04T00:00:00.000Z',
      updatedAt: '2026-12-04T00:00:00.000Z'
    };
    api.getChat.mockResolvedValue(pausedChat);
    api.listAllRecords.mockResolvedValue([
      {
        recordId: 'rec-1',
        chatId: pausedChat.chatId,
        sequence: 1,
        kind: 'queue.paused',
        data: { reasonCode: 'runnable_missing' },
        createdAt: '2026-12-04T00:00:00.000Z'
      }
    ]);
    const onOpenRoleSettings = vi.fn();

    render(
      <ChatWorkspace
        chat={pausedChat}
        role={baseRole}
        roles={[baseRole]}
        configs={[baseConfig]}
        runtimes={[opencodeRuntime]}
        onChatChanged={() => undefined}
        onArchive={async () => undefined}
        onOpenRoleSettings={onOpenRoleSettings}
      />
    );

    const shortcut = await screen.findByRole('button', { name: '调整智能体设置' });
    await user.click(shortcut);
    expect(onOpenRoleSettings).toHaveBeenCalledWith(baseRole.roleId);
  });

  it('does not show 调整智能体设置 on normal user_stop pause when role is runnable', async () => {
    const pausedChat: ChatSummary = {
      chatId: 'ffff5555-5555-4555-8555-555555555555',
      roleId: baseRole.roleId,
      title: '手动暂停的对话',
      status: 'active',
      queuePaused: true,
      settings: {},
      revision: 1,
      createdAt: '2026-12-04T00:00:00.000Z',
      updatedAt: '2026-12-04T00:00:00.000Z'
    };
    api.getChat.mockResolvedValue(pausedChat);
    api.listAllRecords.mockResolvedValue([
      {
        recordId: 'rec-2',
        chatId: pausedChat.chatId,
        sequence: 1,
        kind: 'queue.paused',
        data: { reasonCode: 'user_stop' },
        createdAt: '2026-12-04T00:00:00.000Z'
      }
    ]);

    render(
      <ChatWorkspace
        chat={pausedChat}
        role={baseRole}
        roles={[baseRole]}
        configs={[baseConfig]}
        runtimes={[opencodeRuntime]}
        onChatChanged={() => undefined}
        onArchive={async () => undefined}
        onOpenRoleSettings={() => undefined}
      />
    );

    await screen.findByText(/用户停止/);
    expect(screen.queryByRole('button', { name: '调整智能体设置' })).not.toBeInTheDocument();
  });

  // =========================================================================
  // RUX-4B R2 Mandatory Regression Tests (R1-02 .. R1-07)
  // =========================================================================

  it('R1-02: clears stale model/effort on Runtime switch, blocks save while catalog loads, and requires explicit manual fallback when catalog fails', async () => {
    const user = userEvent.setup();
    let rejectAgy: (err: Error) => void = () => undefined;
    api.nativeStatus.mockImplementation(async (runtimeId: string, providerId?: string) => {
      if (runtimeId === agyRuntime.runtimeId) {
        return new Promise<RuntimeNativeStatus>((_resolve, reject) => {
          rejectAgy = reject;
        });
      }
      return opencodeStatus(providerId);
    });

    render(
      <RoleSettings
        role={baseRole}
        configs={[baseConfig]}
        roles={[baseRole]}
        runtimes={[opencodeRuntime, agyRuntime]}
        runtimePreferences={{}}
        credentials={[]}
        onChanged={() => undefined}
      />
    );

    await waitFor(() =>
      expect(screen.getByRole('option', { name: /DeepSeek V4\.1 Flash/ })).toHaveAttribute(
        'aria-selected',
        'true'
      )
    );

    // Switch Runtime to Antigravity while catalog request is still pending
    await user.click(screen.getByRole('radio', { name: /Antigravity/ }));
    expect(screen.getByRole('button', { name: '保存角色设置' })).toBeDisabled();
    expect(api.createRuntimeConfig).not.toHaveBeenCalled();

    // Reject Antigravity catalog -> old OpenCode model was cleared, save button disabled with visible reason until explicit manual fallback
    await act(async () => {
      rejectAgy(new Error('目录探查失败'));
    });
    await waitFor(() => expect(screen.getByText('目录探查失败')).toBeVisible());
    expect(screen.getByRole('button', { name: '保存角色设置' })).toBeDisabled();
    expect(
      screen.getByText(/当前 Runtime 模型目录不可用或为空；请展开「手动填写模型 \/ 思考」/)
    ).toBeVisible();
    expect(api.createRuntimeConfig).not.toHaveBeenCalled();

    // Expand manual fallback -> verify old values are cleared (''), partial Provider-only stays disabled, full explicit input enables clean save
    await user.click(screen.getByRole('button', { name: '手动填写模型 / 思考' }));
    const providerInput = screen.getByLabelText('手动 Provider');
    const modelInput = screen.getByLabelText('手动 Model');
    expect(providerInput).toHaveValue('');
    expect(modelInput).toHaveValue('');

    const fallbackCfg: RuntimeConfigSummary = {
      ...baseConfig,
      runtimeConfigId: '77770000-0000-4000-8000-000000000002',
      runtimeId: agyRuntime.runtimeId,
      model: { providerId: 'google', modelId: 'gemini-4-custom' }
    };
    api.createRuntimeConfig.mockResolvedValue(fallbackCfg);
    api.updateRole.mockResolvedValue({
      ...baseRole,
      runtimeConfigId: fallbackCfg.runtimeConfigId,
      revision: 2
    });

    await user.type(providerInput, 'google');
    expect(screen.getByRole('button', { name: '保存角色设置' })).toBeDisabled();
    expect(screen.getByText(/请选择或填写当前 Runtime 有效的 Provider 与模型/)).toBeVisible();

    await user.type(modelInput, 'gemini-4-custom');
    expect(screen.getByRole('button', { name: '保存角色设置' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));

    await waitFor(() =>
      expect(api.createRuntimeConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimeId: agyRuntime.runtimeId,
          model: { providerId: 'google', modelId: 'gemini-4-custom' }
        })
      )
    );
  });

  it('R1-03: blocks legacy credential config under credentialsError and preserves legacy authSource/credentialIds when healthy', async () => {
    const user = userEvent.setup();
    const legacyConfig: RuntimeConfigSummary = {
      ...baseConfig,
      runtimeId: agyRuntime.runtimeId,
      model: { providerId: 'google', modelId: 'gemini-4-neon' },
      thinking: { variant: 'high' },
      authSource: undefined,
      credentialIds: ['cred-legacy-1']
    };
    const legacyCred: CredentialSummary = {
      credentialId: 'cred-legacy-1',
      alias: 'Legacy Google Key',
      usage: 'model-provider',
      providerId: 'google',
      source: 'macos_keychain',
      status: 'active',
      version: 1,
      createdAt: '2026-12-04T00:00:00.000Z',
      updatedAt: '2026-12-04T00:00:00.000Z'
    };
    api.getRuntimeConfig.mockResolvedValue(legacyConfig);

    // 1. Under credentialsError -> changing thinking MUST fail-closed
    const firstView = render(
      <RoleSettings
        role={baseRole}
        configs={[legacyConfig]}
        roles={[baseRole]}
        runtimes={[agyRuntime]}
        runtimePreferences={{}}
        credentials={[]}
        credentialsError="钥匙串不可用"
        onChanged={() => undefined}
      />
    );
    await waitFor(() => expect(screen.getByRole('radio', { name: /超高\s*xhigh/ })).toBeVisible());
    await user.click(screen.getByRole('radio', { name: /超高\s*xhigh/ }));
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/凭据元数据读取失败/);
    expect(api.createRuntimeConfig).not.toHaveBeenCalled();
    firstView.unmount();
    clearAllDrafts();

    // 2. When credentials metadata is healthy -> changing thinking preserves authSource=undefined & credentialIds=['cred-legacy-1']
    const createdLegacy: RuntimeConfigSummary = {
      ...legacyConfig,
      runtimeConfigId: '77770000-0000-4000-8000-000000000003',
      thinking: { variant: 'xhigh' }
    };
    api.createRuntimeConfig.mockResolvedValue(createdLegacy);
    api.updateRole.mockResolvedValue({
      ...baseRole,
      runtimeConfigId: createdLegacy.runtimeConfigId,
      revision: 2
    });

    render(
      <RoleSettings
        role={baseRole}
        configs={[legacyConfig]}
        roles={[baseRole]}
        runtimes={[agyRuntime]}
        runtimePreferences={{}}
        credentials={[legacyCred]}
        onChanged={() => undefined}
      />
    );
    await waitFor(() => expect(screen.getByRole('radio', { name: /超高\s*xhigh/ })).toBeVisible());
    await user.click(screen.getByRole('radio', { name: /超高\s*xhigh/ }));
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));

    await waitFor(() => expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1));
    const createdPayload = api.createRuntimeConfig.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(createdPayload).not.toHaveProperty('authSource');
    expect(createdPayload.credentialIds).toEqual(['cred-legacy-1']);
    expect(createdPayload.thinking).toEqual({ variant: 'xhigh' });
  });

  it('R1-03: blocks save and preserves draft when same-runtime liveConfig.revision drifted concurrently', async () => {
    const user = userEvent.setup();
    const driftedConfig: RuntimeConfigSummary = {
      ...baseConfig,
      runtimeId: agyRuntime.runtimeId,
      model: { providerId: 'google', modelId: 'gemini-4-neon' },
      thinking: { variant: 'high' },
      revision: 2
    };
    const savedAgyConfig: RuntimeConfigSummary = {
      ...driftedConfig,
      revision: 1
    };
    api.getRuntimeConfig.mockResolvedValue(driftedConfig);
    const onConfigChanged = vi.fn();

    render(
      <RoleSettings
        role={baseRole}
        configs={[savedAgyConfig]}
        roles={[baseRole]}
        runtimes={[agyRuntime]}
        runtimePreferences={{}}
        credentials={[]}
        onChanged={() => undefined}
        onConfigChanged={onConfigChanged}
      />
    );
    await waitFor(() => expect(screen.getByRole('radio', { name: /超高\s*xhigh/ })).toBeVisible());
    await user.click(screen.getByRole('radio', { name: /超高\s*xhigh/ }));
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/修订已变更/);
    expect(onConfigChanged).toHaveBeenCalledWith(driftedConfig);
    expect(api.createRuntimeConfig).not.toHaveBeenCalled();
    expect(screen.getByRole('radio', { name: /超高\s*xhigh/ })).toHaveAttribute('aria-checked', 'true');
  });

  it('R1-04: keeps 创建并开始对话 enabled when instructions are empty and falls back to role detail with dismissible error on createChat failure', async () => {
    const user = userEvent.setup();
    // Part A: Empty instructions in NewAgentDialog still enables 创建并开始对话
    const onCreated = vi.fn();
    const dialogView = render(
      <NewAgentDialog
        runtimes={[opencodeRuntime]}
        runtimePreferences={{}}
        discovery={emptyDiscovery}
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
      expect(screen.getByRole('button', { name: '仅创建' })).toBeInTheDocument()
    );
    await user.type(screen.getByRole('textbox', { name: '名称' }), '空指令助手');
    expect(screen.getByRole('button', { name: '创建并开始对话' })).toBeEnabled();
    dialogView.unmount();
    clearAllDrafts();

    // Part B: App handleRoleCreated opens role detail with dismissible error when createChat fails (never NewChat)
    window.history.replaceState({}, '', '/roles');
    const createdConfig: RuntimeConfigSummary = {
      ...baseConfig,
      runtimeConfigId: 'aaaa1111-1111-4111-8111-111111111119'
    };
    const createdRole: RoleSummary = {
      ...baseRole,
      roleId: 'bbbb2222-2222-4222-8222-222222222229',
      name: '建聊失败回退助手',
      instructions: '先给结论',
      runtimeConfigId: createdConfig.runtimeConfigId
    };
    api.createRuntimeConfig.mockResolvedValue(createdConfig);
    api.createRole.mockResolvedValue(createdRole);
    api.getRole.mockResolvedValue(createdRole);
    api.createChat.mockRejectedValueOnce(new Error('服务暂时不可用'));

    render(<App />);
    await user.click(await screen.findByRole('button', { name: '新建智能体' }));
    await user.click(screen.getByRole('combobox', { name: '运行环境' }));
    await user.click(await screen.findByRole('option', { name: /OpenCode/ }));
    await user.type(await screen.findByRole('textbox', { name: '名称' }), '建聊失败回退助手');
    await user.click(screen.getByRole('button', { name: /^角色指令/ }));
    await user.type(screen.getByRole('textbox', { name: '角色指令' }), '先给结论');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '创建并开始对话' })).toBeEnabled()
    );
    await user.click(screen.getByRole('button', { name: '创建并开始对话' }));

    await waitFor(() =>
      expect(window.location.pathname).toBe(`/roles/${createdRole.roleId}`)
    );
    expect(await screen.findByRole('heading', { name: '建聊失败回退助手' })).toBeVisible();
    expect(screen.queryByRole('heading', { name: '选择一个智能体' })).not.toBeInTheDocument();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/智能体已创建，但自动开始对话失败：服务暂时不可用/);
    await user.click(within(alert).getByRole('button', { name: '关闭' }));
    expect(screen.queryByText(/自动开始对话失败/)).not.toBeInTheDocument();
  });

  it('R1-05: finishes Step 2 updateRole across unmount and reuses Step 1 created config after Step 2 409', async () => {
    const user = userEvent.setup();

    // Part A: Unmount between Step 1 (createRuntimeConfig) and Step 2 (updateRole)
    let resolveCreate: (cfg: RuntimeConfigSummary) => void = () => undefined;
    api.createRuntimeConfig.mockImplementationOnce(
      () =>
        new Promise<RuntimeConfigSummary>((resolve) => {
          resolveCreate = resolve;
        })
    );
    const createdCfg: RuntimeConfigSummary = {
      ...baseConfig,
      runtimeConfigId: '77770000-0000-4000-8000-000000000005',
      runtimeId: agyRuntime.runtimeId,
      model: { providerId: 'google', modelId: 'gemini-4-neon' },
      thinking: { variant: 'high' }
    };
    const reboundRole: RoleSummary = {
      ...baseRole,
      runtimeConfigId: createdCfg.runtimeConfigId,
      revision: 2
    };
    api.updateRole.mockResolvedValueOnce(reboundRole);
    const onChanged = vi.fn();
    const onConfigChanged = vi.fn();

    const mounted = render(
      <RoleSettings
        role={baseRole}
        configs={[baseConfig]}
        roles={[baseRole]}
        runtimes={[opencodeRuntime, agyRuntime]}
        runtimePreferences={{}}
        credentials={[]}
        onChanged={onChanged}
        onConfigChanged={onConfigChanged}
      />
    );
    await waitFor(() => expect(screen.getByRole('radio', { name: /Antigravity/ })).toBeVisible());
    await user.click(screen.getByRole('radio', { name: /Antigravity/ }));
    await waitFor(() =>
      expect(screen.getByRole('option', { name: /Gemini 4 Neon/ })).toHaveAttribute(
        'aria-selected',
        'true'
      )
    );
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));
    await waitFor(() => expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1));

    // User switches away to Overview tab (unmounting RoleSettings) before Step 1 settles!
    mounted.unmount();
    await act(async () => {
      resolveCreate(createdCfg);
    });
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(1));
    expect(onConfigChanged).toHaveBeenCalledWith(createdCfg);
    expect(onChanged).toHaveBeenCalledWith(reboundRole);

    // Part B: Step 2 returns 409 -> shows partial-success banner and reuses created config on retry after reload
    clearAllDrafts();
    clearAllObjectSaves();
    vi.clearAllMocks();
    api.listChats.mockResolvedValue([]);
    api.listRoles.mockResolvedValue([baseRole]);
    api.getRuntimeConfig.mockImplementation(async (configId: string) =>
      configId === createdCfg.runtimeConfigId ? createdCfg : baseConfig
    );
    api.nativeStatus.mockImplementation(async (runtimeId: string, providerId?: string) =>
      runtimeId === agyRuntime.runtimeId ? agyStatus(providerId) : opencodeStatus(providerId)
    );
    api.resolveRole.mockResolvedValue({
      role: { roleId: baseRole.roleId, revision: baseRole.revision },
      scopeId: baseRole.roleId,
      settings: { model: baseConfig.model },
      fieldSources: { model: 'runtime-config' },
      runnable: true,
      missing: []
    });
    api.createRuntimeConfig.mockResolvedValue(createdCfg);
    api.updateRole.mockRejectedValueOnce(
      new ApiError(409, 'revision_conflict', '角色修订已变化')
    );
    const freshRole: RoleSummary = { ...baseRole, revision: 2 };
    api.getRole.mockResolvedValue(freshRole);

    const view = render(
      <RoleSettings
        role={baseRole}
        configs={[baseConfig]}
        roles={[baseRole]}
        runtimes={[opencodeRuntime, agyRuntime]}
        runtimePreferences={{}}
        credentials={[]}
        onChanged={(next) => {
          view.rerender(
            <RoleSettings
              role={next}
              configs={[baseConfig, createdCfg]}
              roles={[next]}
              runtimes={[opencodeRuntime, agyRuntime]}
              runtimePreferences={{}}
              credentials={[]}
              onChanged={() => undefined}
            />
          );
        }}
      />
    );
    await waitFor(() => expect(screen.getByRole('radio', { name: /Antigravity/ })).toBeVisible());
    await user.click(screen.getByRole('radio', { name: /Antigravity/ }));
    await waitFor(() =>
      expect(screen.getByRole('option', { name: /Gemini 4 Neon/ })).toHaveAttribute(
        'aria-selected',
        'true'
      )
    );
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/已创建独立运行配置.*不会重复创建/);
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1);
    expect(api.updateRole).toHaveBeenCalledTimes(1);

    // Reload fresh revision & retry save -> reuses createdCfg without calling createRuntimeConfig again
    api.listRoles.mockResolvedValue([freshRole]);
    api.updateRole.mockResolvedValueOnce({
      ...freshRole,
      runtimeConfigId: createdCfg.runtimeConfigId,
      revision: 3
    });
    await user.click(screen.getAllByRole('button', { name: '重新读取当前修订' })[0]!);
    await waitFor(() => expect(api.getRole).toHaveBeenCalledWith(baseRole.roleId));
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));

    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(2));
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1);
    expect(api.updateRole).toHaveBeenLastCalledWith(
      freshRole.roleId,
      2,
      expect.objectContaining({ runtimeConfigId: createdCfg.runtimeConfigId })
    );
  });

  it('R1-06: keeps primary model and advanced override unblocked, saving the primary change first', async () => {
    const user = userEvent.setup();
    const createdCfg: RuntimeConfigSummary = {
      ...baseConfig,
      runtimeConfigId: '77770000-0000-4000-8000-000000000006',
      model: { providerId: 'opencode-go', modelId: 'glm-5' }
    };
    api.createRuntimeConfig.mockResolvedValue(createdCfg);
    api.updateRole.mockResolvedValue({
      ...baseRole,
      runtimeConfigId: createdCfg.runtimeConfigId,
      revision: 2
    });

    render(
      <RoleSettings
        role={baseRole}
        configs={[baseConfig]}
        roles={[baseRole]}
        runtimes={[opencodeRuntime]}
        runtimePreferences={{}}
        credentials={[]}
        onChanged={() => undefined}
      />
    );
    await waitFor(() => expect(screen.getByRole('option', { name: /GLM-5/ })).toBeVisible());
    await user.click(screen.getByRole('option', { name: /GLM-5/ }));
    await user.click(screen.getByRole('checkbox', { name: /显式覆盖思考 variant/ }));
    await user.type(screen.getByLabelText('Thinking variant'), 'max');

    expect(
      screen.queryByText(/主表单.*高级选项.*同时存在未保存修改/)
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保存角色设置' })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: '保存角色设置' }));

    await waitFor(() =>
      expect(api.createRuntimeConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          model: { providerId: 'opencode-go', modelId: 'glm-5' }
        })
      )
    );
    await waitFor(() =>
      expect(api.updateRole).toHaveBeenCalledWith(
        baseRole.roleId,
        baseRole.revision,
        expect.objectContaining({
          thinking: { variant: 'max' },
          runtimeConfigId: createdCfg.runtimeConfigId
        })
      )
    );
  });

  it('R1-07: completes initial native model catalog probe under React.StrictMode double-mount', async () => {
    render(
      <StrictMode>
        <RoleSettings
          role={baseRole}
          configs={[baseConfig]}
          roles={[baseRole]}
          runtimes={[opencodeRuntime]}
          runtimePreferences={{}}
          credentials={[]}
          onChanged={() => undefined}
        />
      </StrictMode>
    );

    expect(
      await screen.findByRole('option', { name: /DeepSeek V4\.1 Flash.*默认/ })
    ).toBeVisible();
    expect(screen.queryByText(/正在读取模型目录/)).not.toBeInTheDocument();
  });

  // =========================================================================
  // RUX-4B R3 Final Closure Regression Tests (R1-05 / R1-03 / R2-01 / R2-02)
  // =========================================================================

  it('R1-05 (R3): syncs pendingCreatedConfig and partialError in real time across unmount before Step 1 returns and reuses on retry', async () => {
    const user = userEvent.setup();
    let resolveCreate: (cfg: RuntimeConfigSummary) => void = () => undefined;
    api.createRuntimeConfig.mockImplementationOnce(
      () =>
        new Promise<RuntimeConfigSummary>((resolve) => {
          resolveCreate = resolve;
        })
    );
    const createdCfg: RuntimeConfigSummary = {
      ...baseConfig,
      runtimeConfigId: '77770000-0000-4000-8000-000000000105',
      name: '代码助手 · Antigravity',
      runtimeId: agyRuntime.runtimeId,
      model: { providerId: 'google', modelId: 'gemini-4-neon' },
      thinking: { variant: 'high' }
    };
    api.updateRole.mockRejectedValueOnce(
      new ApiError(409, 'revision_conflict', '角色修订冲突')
    );
    const freshRole: RoleSummary = { ...baseRole, revision: 2 };
    api.getRole.mockResolvedValue(freshRole);

    const first = render(
      <RoleSettings
        role={baseRole}
        configs={[baseConfig]}
        roles={[baseRole]}
        runtimes={[opencodeRuntime, agyRuntime]}
        runtimePreferences={{}}
        credentials={[]}
        onChanged={() => undefined}
      />
    );
    await waitFor(() => expect(screen.getByRole('radio', { name: /Antigravity/ })).toBeVisible());
    await user.click(screen.getByRole('radio', { name: /Antigravity/ }));
    await waitFor(() =>
      expect(screen.getByRole('option', { name: /Gemini 4 Neon/ })).toHaveAttribute(
        'aria-selected',
        'true'
      )
    );
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));
    await waitFor(() => expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1));

    // Unmount first instance BEFORE Step 1 returns and IMMEDIATELY mount a fresh instance
    first.unmount();
    let currentRole = baseRole;
    const second = render(
      <RoleSettings
        role={currentRole}
        configs={[baseConfig]}
        roles={[currentRole]}
        runtimes={[opencodeRuntime, agyRuntime]}
        runtimePreferences={{}}
        credentials={[]}
        onChanged={(next) => {
          currentRole = next;
          second.rerender(
            <RoleSettings
              role={currentRole}
              configs={[baseConfig, createdCfg]}
              roles={[currentRole]}
              runtimes={[opencodeRuntime, agyRuntime]}
              runtimePreferences={{}}
              credentials={[]}
              onChanged={() => undefined}
            />
          );
        }}
      />
    );
    expect(screen.getByRole('button', { name: '正在保存…' })).toBeDisabled();

    // Now resolve Step 1 -> old instance writes receipt, then Step 2 rejects with 409
    await act(async () => {
      resolveCreate(createdCfg);
    });

    // Newly mounted instance receives receipt and partialError in real time via external store!
    expect(await screen.findByText(/已创建待绑定运行配置「代码助手 · Antigravity」/)).toBeVisible();
    expect(await screen.findByRole('alert')).toHaveTextContent(/更新智能体绑定失败/);

    // Reload fresh revision & retry save on new instance -> validates & reuses createdCfg without duplicate createRuntimeConfig
    api.listRoles.mockResolvedValue([freshRole]);
    api.getRuntimeConfig.mockImplementation(async (configId: string) =>
      configId === createdCfg.runtimeConfigId ? createdCfg : baseConfig
    );
    api.updateRole.mockResolvedValueOnce({
      ...freshRole,
      runtimeConfigId: createdCfg.runtimeConfigId,
      revision: 3
    });
    await user.click(screen.getAllByRole('button', { name: '重新读取当前修订' })[0]!);
    await waitFor(() => expect(api.getRole).toHaveBeenCalledWith(baseRole.roleId));
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));

    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(2));
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1);
    expect(api.getRuntimeConfig).toHaveBeenCalledWith(createdCfg.runtimeConfigId);
  });

  it('R1-05 (R3): persists receipt on switchToPreferredRuntime Step 2 409 and reuses it on retry without duplicate creation', async () => {
    const user = userEvent.setup();
    const olderOpenCode: RuntimeInstallation = {
      ...opencodeRuntime,
      runtimeId: '11111111-1111-4111-8111-111111111110',
      executablePath: '/Applications/OpenCode.app/Contents/MacOS/opencode',
      version: 'v1.3.0'
    };
    const oldCfg: RuntimeConfigSummary = {
      ...baseConfig,
      runtimeId: olderOpenCode.runtimeId
    };
    const clonedPreferredCfg: RuntimeConfigSummary = {
      ...oldCfg,
      runtimeConfigId: '77770000-0000-4000-8000-000000000205',
      name: '代码助手 · OpenCode v1.4.2',
      runtimeId: opencodeRuntime.runtimeId,
      revision: 1
    };
    api.listRoles.mockResolvedValue([baseRole]);
    api.getRuntimeConfig.mockImplementation(async (id: string) =>
      id === clonedPreferredCfg.runtimeConfigId ? clonedPreferredCfg : oldCfg
    );
    api.createRuntimeConfig.mockResolvedValueOnce(clonedPreferredCfg);
    api.updateRole.mockRejectedValueOnce(
      new ApiError(409, 'revision_conflict', '修订已变更')
    );
    const freshRole: RoleSummary = { ...baseRole, revision: 2 };
    api.getRole.mockResolvedValue(freshRole);

    const view = render(
      <RoleSettings
        role={baseRole}
        configs={[oldCfg]}
        roles={[baseRole]}
        runtimes={[olderOpenCode, opencodeRuntime]}
        runtimePreferences={{}}
        credentials={[]}
        onChanged={(next) => {
          view.rerender(
            <RoleSettings
              role={next}
              configs={[oldCfg, clonedPreferredCfg]}
              roles={[next]}
              runtimes={[olderOpenCode, opencodeRuntime]}
              runtimePreferences={{}}
              credentials={[]}
              onChanged={() => undefined}
            />
          );
        }}
      />
    );

    const switchBtn = await screen.findByRole('button', { name: '切换至首选版本' });
    await waitFor(() => expect(switchBtn).toBeEnabled());
    await user.click(switchBtn);

    expect(await screen.findByRole('alert')).toHaveTextContent(/更新智能体绑定失败/);
    expect(screen.getByText(/已创建待绑定运行配置「代码助手 · OpenCode v1\.4\.2」/)).toBeVisible();
    expect(screen.getByRole('button', { name: '保存角色设置' })).toBeEnabled();
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1);

    // Reload and retry preferred switch -> reuses clonedPreferredCfg cleanly (createRuntimeConfig still called ONCE)
    api.listRoles.mockResolvedValue([freshRole]);
    api.updateRole.mockResolvedValueOnce({
      ...freshRole,
      runtimeConfigId: clonedPreferredCfg.runtimeConfigId,
      revision: 3
    });
    await user.click(screen.getAllByRole('button', { name: '重新读取当前修订' })[0]!);
    await waitFor(() => expect(api.getRole).toHaveBeenCalledWith(baseRole.roleId));
    await user.click(screen.getByRole('button', { name: '切换至首选版本' }));

    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(2));
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1);
    expect(api.updateRole).toHaveBeenLastCalledWith(
      freshRole.roleId,
      2,
      { runtimeConfigId: clonedPreferredCfg.runtimeConfigId }
    );
  });

  it('R1-05 (R3): resolves cleanly with zero duplicate PATCH when ambiguous Step 2 network error actually bound receipt.configId on server', async () => {
    const user = userEvent.setup();
    const createdCfg: RuntimeConfigSummary = {
      ...baseConfig,
      runtimeConfigId: '77770000-0000-4000-8000-000000000305',
      runtimeId: agyRuntime.runtimeId,
      model: { providerId: 'google', modelId: 'gemini-4-neon' },
      thinking: { variant: 'high' }
    };
    const serverBoundRole: RoleSummary = {
      ...baseRole,
      runtimeConfigId: createdCfg.runtimeConfigId,
      revision: 2
    };
    api.createRuntimeConfig.mockResolvedValueOnce(createdCfg);
    api.updateRole.mockRejectedValueOnce(new Error('Failed to fetch'));
    api.getRuntimeConfig.mockImplementation(async (id: string) =>
      id === createdCfg.runtimeConfigId ? createdCfg : baseConfig
    );
    const onChanged = vi.fn();

    render(
      <RoleSettings
        role={baseRole}
        configs={[baseConfig]}
        roles={[baseRole]}
        runtimes={[opencodeRuntime, agyRuntime]}
        runtimePreferences={{}}
        credentials={[]}
        onChanged={onChanged}
      />
    );
    await waitFor(() => expect(screen.getByRole('radio', { name: /Antigravity/ })).toBeVisible());
    await user.click(screen.getByRole('radio', { name: /Antigravity/ }));
    await waitFor(() =>
      expect(screen.getByRole('option', { name: /Gemini 4 Neon/ })).toHaveAttribute(
        'aria-selected',
        'true'
      )
    );
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/Failed to fetch/);
    expect(api.updateRole).toHaveBeenCalledTimes(1);

    // On retry, server listRoles reveals role is ALREADY bound to receipt.configId!
    api.listRoles.mockResolvedValue([serverBoundRole]);
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));

    await waitFor(() => expect(onChanged).toHaveBeenCalledWith(serverBoundRole));
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1);
    expect(api.updateRole).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(/已在服务端绑定，已完成同步，未重复写入/)).toBeVisible();
  });

  it('R1-03 (R3): blocks switchToPreferredRuntime under credentialsLoading/credentialsError and blocks same-Runtime same-Provider model change on legacy config under credentialsError', async () => {
    const user = userEvent.setup();
    const olderAgy: RuntimeInstallation = {
      ...agyRuntime,
      runtimeId: '22222222-2222-4222-8222-222222222220',
      executablePath: '/Applications/Antigravity.app/Contents/MacOS/agy',
      version: 'v1.9.0'
    };
    const legacyConfig: RuntimeConfigSummary = {
      ...baseConfig,
      runtimeId: olderAgy.runtimeId,
      model: { providerId: 'google', modelId: 'gemini-4-neon' },
      thinking: { variant: 'high' },
      authSource: undefined,
      credentialIds: ['cred-legacy-1']
    };
    api.nativeStatus.mockImplementation(async (runtimeId: string, providerId?: string) => ({
      ...agyStatus(providerId),
      runtimeId,
      ...(runtimeId === olderAgy.runtimeId
        ? { executablePath: olderAgy.executablePath, executableVersion: olderAgy.version }
        : {})
    }));
    api.getRuntimeConfig.mockResolvedValue(legacyConfig);

    // 1. switchToPreferredRuntime blocked when credentialsLoading=true
    const view1 = render(
      <RoleSettings
        role={baseRole}
        configs={[legacyConfig]}
        roles={[baseRole]}
        runtimes={[olderAgy, agyRuntime]}
        runtimePreferences={{}}
        credentials={[]}
        credentialsLoading={true}
        onChanged={() => undefined}
      />
    );
    const switchBtn1 = await screen.findByRole('button', { name: '切换至首选版本' });
    await waitFor(() => expect(switchBtn1).toBeEnabled());
    await user.click(switchBtn1);
    expect(await screen.findByRole('alert')).toHaveTextContent(/凭据元数据仍在加载/);
    expect(api.createRuntimeConfig).not.toHaveBeenCalled();
    view1.unmount();

    // 2. switchToPreferredRuntime + same-Runtime same-Provider model switch both fail-closed when credentialsError!=null
    const workbenchConfig: RuntimeConfigSummary = {
      ...legacyConfig,
      authSource: 'workbench_credential'
    };
    const view2 = render(
      <RoleSettings
        role={baseRole}
        configs={[workbenchConfig]}
        roles={[baseRole]}
        runtimes={[olderAgy, agyRuntime]}
        runtimePreferences={{}}
        credentials={[]}
        credentialsError="凭据存储不可用"
        onChanged={() => undefined}
      />
    );
    const switchBtn2 = await screen.findByRole('button', { name: '切换至首选版本' });
    await waitFor(() => expect(switchBtn2).toBeEnabled());
    await user.click(switchBtn2);
    await waitFor(() =>
      expect(
        screen
          .getAllByRole('alert')
          .some((el) => /凭据元数据读取失败，已阻止涉及凭据的运行时版本切换/.test(el.textContent ?? ''))
      ).toBe(true)
    );
    expect(api.createRuntimeConfig).not.toHaveBeenCalled();
    view2.unmount();

    // 3. Legacy config (authSource: undefined, credentialIds: ['cred-legacy-1']):
    // same-Runtime, same-Provider model change (gemini-4-neon -> gemini-4-flash) MUST fail-closed under credentialsError!
    render(
      <RoleSettings
        role={baseRole}
        configs={[legacyConfig]}
        roles={[baseRole]}
        runtimes={[olderAgy]}
        runtimePreferences={{}}
        credentials={[]}
        credentialsError="钥匙串不可用"
        onChanged={() => undefined}
      />
    );
    const flashOption = await screen.findByRole('option', { name: /Gemini 4 Flash/ });
    await user.click(flashOption);
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/凭据元数据读取失败/);
    expect(api.createRuntimeConfig).not.toHaveBeenCalled();
    expect(api.updateRole).not.toHaveBeenCalled();
  });

  it('R2-01 (R3): validates pendingCreatedConfig against fresh GET before reuse and blocks external drift/archival until user confirms recreation', async () => {
    const user = userEvent.setup();
    const createdCfg: RuntimeConfigSummary = {
      ...baseConfig,
      runtimeConfigId: '77770000-0000-4000-8000-000000000405',
      name: '代码助手 · Antigravity',
      runtimeId: agyRuntime.runtimeId,
      model: { providerId: 'google', modelId: 'gemini-4-neon' },
      thinking: { variant: 'high' },
      revision: 1
    };
    const mutatedCfg: RuntimeConfigSummary = {
      ...createdCfg,
      model: { providerId: 'google', modelId: 'gemini-4-flash' },
      revision: 2
    };
    const freshRole: RoleSummary = { ...baseRole, revision: 2 };
    api.createRuntimeConfig.mockResolvedValueOnce(createdCfg);
    api.updateRole.mockRejectedValueOnce(new ApiError(409, 'revision_conflict', '修订冲突'));
    api.getRole.mockResolvedValue(freshRole);
    api.getRuntimeConfig.mockResolvedValue(baseConfig);

    const view = render(
      <RoleSettings
        role={baseRole}
        configs={[baseConfig]}
        roles={[baseRole]}
        runtimes={[opencodeRuntime, agyRuntime]}
        runtimePreferences={{}}
        credentials={[]}
        onChanged={(next) => {
          view.rerender(
            <RoleSettings
              role={next}
              configs={[baseConfig, createdCfg]}
              roles={[next]}
              runtimes={[opencodeRuntime, agyRuntime]}
              runtimePreferences={{}}
              credentials={[]}
              onChanged={() => undefined}
            />
          );
        }}
      />
    );
    await waitFor(() => expect(screen.getByRole('radio', { name: /Antigravity/ })).toBeVisible());
    await user.click(screen.getByRole('radio', { name: /Antigravity/ }));
    await waitFor(() =>
      expect(screen.getByRole('option', { name: /Gemini 4 Neon/ })).toHaveAttribute(
        'aria-selected',
        'true'
      )
    );
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/更新智能体绑定失败/);
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1);
    expect(api.updateRole).toHaveBeenCalledTimes(1);

    // Reload fresh role revision, while another tab mutated createdCfg on server!
    api.listRoles.mockResolvedValue([freshRole]);
    api.getRuntimeConfig.mockImplementation(async (id: string) =>
      id === createdCfg.runtimeConfigId ? mutatedCfg : baseConfig
    );
    await user.click(screen.getAllByRole('button', { name: '重新读取当前修订' })[0]!);
    await waitFor(() => expect(api.getRole).toHaveBeenCalledWith(baseRole.roleId));
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));

    // Must block binding mutated config AND refuse blind second createRuntimeConfig!
    expect(await screen.findByRole('alert')).toHaveTextContent(/已被其它操作改写/);
    expect(api.updateRole).toHaveBeenCalledTimes(1);
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1);

    // Confirm recreation clears invalidated receipt and also verify archived external config blocks cleanly before next Step 2
    const confirmRecreateBtn = screen.getByRole('button', { name: '确认以当前设置重新创建新配置' });
    await user.click(confirmRecreateBtn);
    expect(screen.getByRole('button', { name: '保存角色设置' })).toBeEnabled();

    const recreatedCfg: RuntimeConfigSummary = {
      ...createdCfg,
      runtimeConfigId: '77770000-0000-4000-8000-000000000406'
    };
    const archivedCfg: RuntimeConfigSummary = { ...recreatedCfg, archived: true };
    api.createRuntimeConfig.mockResolvedValueOnce(recreatedCfg);
    api.updateRole.mockRejectedValueOnce(new ApiError(409, 'revision_conflict', '再次冲突'));
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/更新智能体绑定失败/);
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(2);
    expect(api.updateRole).toHaveBeenCalledTimes(2);

    api.getRuntimeConfig.mockImplementation(async (id: string) =>
      id === recreatedCfg.runtimeConfigId ? archivedCfg : baseConfig
    );
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/已被归档/);
    expect(api.updateRole).toHaveBeenCalledTimes(2);
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(2);

    // Confirm recreation one more time and complete cleanly
    await user.click(screen.getByRole('button', { name: '确认以当前设置重新创建新配置' }));
    const finalCfg: RuntimeConfigSummary = {
      ...createdCfg,
      runtimeConfigId: '77770000-0000-4000-8000-000000000407'
    };
    api.createRuntimeConfig.mockResolvedValueOnce(finalCfg);
    api.updateRole.mockResolvedValueOnce({
      ...freshRole,
      runtimeConfigId: finalCfg.runtimeConfigId,
      revision: 3
    });
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));

    await waitFor(() => expect(api.createRuntimeConfig).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(3));
    expect(api.updateRole).toHaveBeenLastCalledWith(
      freshRole.roleId,
      2,
      { runtimeConfigId: finalCfg.runtimeConfigId }
    );
  });

  it('R2-02 (R3): preserves post-submit name edits and name dirty flag across unmount/remount after Step 1+2 commit model', async () => {
    const user = userEvent.setup();
    let resolveCreate: (cfg: RuntimeConfigSummary) => void = () => undefined;
    api.createRuntimeConfig.mockImplementationOnce(
      () =>
        new Promise<RuntimeConfigSummary>((resolve) => {
          resolveCreate = resolve;
        })
    );
    const createdCfg: RuntimeConfigSummary = {
      ...baseConfig,
      runtimeConfigId: '77770000-0000-4000-8000-000000000505',
      model: { providerId: 'opencode-go', modelId: 'glm-5' },
      revision: 1
    };
    const reboundRole: RoleSummary = {
      ...baseRole,
      runtimeConfigId: createdCfg.runtimeConfigId,
      revision: 2
    };
    api.updateRole.mockResolvedValueOnce(reboundRole);

    const view = render(
      <RoleSettings
        role={baseRole}
        configs={[baseConfig]}
        roles={[baseRole]}
        runtimes={[opencodeRuntime]}
        runtimePreferences={{}}
        credentials={[]}
        onChanged={() => undefined}
      />
    );
    await waitFor(() => expect(screen.getByRole('option', { name: /GLM-5/ })).toBeVisible());
    await user.click(screen.getByRole('option', { name: /GLM-5/ }));
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));
    await waitFor(() => expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1));

    // Edit role name WHILE save request is still in-flight!
    const nameInput = screen.getByLabelText('名称');
    await user.clear(nameInput);
    await user.type(nameInput, '保存期间新名称');

    // Unmount before Step 1 settles, resolve both Step 1 & Step 2 while unmounted, then remount
    view.unmount();
    await act(async () => {
      resolveCreate(createdCfg);
    });
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(1));

    render(
      <RoleSettings
        role={reboundRole}
        configs={[baseConfig, createdCfg]}
        roles={[reboundRole]}
        runtimes={[opencodeRuntime]}
        runtimePreferences={{}}
        credentials={[]}
        onChanged={() => undefined}
      />
    );

    expect(screen.getByLabelText('名称')).toHaveValue('保存期间新名称');
    expect(screen.getByText(/未保存字段：名称$/)).toBeVisible();
    expect(screen.getByRole('button', { name: '保存角色设置' })).toBeEnabled();

    api.updateRole.mockResolvedValueOnce({
      ...reboundRole,
      name: '保存期间新名称',
      revision: 3
    });
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));

    await waitFor(() =>
      expect(api.updateRole).toHaveBeenLastCalledWith(
        reboundRole.roleId,
        2,
        { name: '保存期间新名称' }
      )
    );
  });

  // =========================================================================
  // RUX-4B Post-R3 Final Closure Regression Tests
  // =========================================================================

  it('Post-R3 R1-05: preserves newer selection B without duplicate PATCH for silently landed A when user switches model A -> B after network error', async () => {
    const user = userEvent.setup();
    const cfgA: RuntimeConfigSummary = {
      ...baseConfig,
      runtimeConfigId: '77770000-0000-4000-8000-000000000601',
      name: '代码助手 · Antigravity',
      runtimeId: agyRuntime.runtimeId,
      model: { providerId: 'google', modelId: 'gemini-4-neon' },
      thinking: { variant: 'high' },
      revision: 1
    };
    const cfgB: RuntimeConfigSummary = {
      ...cfgA,
      runtimeConfigId: '77770000-0000-4000-8000-000000000602',
      model: { providerId: 'google', modelId: 'gemini-4-flash' },
      thinking: { variant: 'medium' }
    };
    const serverRoleAfterA: RoleSummary = {
      ...baseRole,
      runtimeConfigId: cfgA.runtimeConfigId,
      revision: 2
    };
    const serverRoleAfterB: RoleSummary = {
      ...serverRoleAfterA,
      runtimeConfigId: cfgB.runtimeConfigId,
      revision: 3
    };

    let currentRole = baseRole;
    let currentConfigs: RuntimeConfigSummary[] = [baseConfig];
    api.createRuntimeConfig.mockResolvedValueOnce(cfgA);
    api.updateRole.mockRejectedValueOnce(new Error('Failed to fetch'));
    api.getRuntimeConfig.mockImplementation(async (id: string) => {
      if (id === cfgA.runtimeConfigId) return cfgA;
      if (id === cfgB.runtimeConfigId) return cfgB;
      return baseConfig;
    });

    const view = render(
      <RoleSettings
        role={currentRole}
        configs={currentConfigs}
        roles={[currentRole]}
        runtimes={[opencodeRuntime, agyRuntime]}
        runtimePreferences={{}}
        credentials={[]}
        onConfigChanged={(cfg) => {
          currentConfigs = [...currentConfigs.filter((c) => c.runtimeConfigId !== cfg.runtimeConfigId), cfg];
        }}
        onChanged={(next) => {
          currentRole = next;
          view.rerender(
            <RoleSettings
              role={currentRole}
              configs={currentConfigs}
              roles={[currentRole]}
              runtimes={[opencodeRuntime, agyRuntime]}
              runtimePreferences={{}}
              credentials={[]}
              onConfigChanged={(cfg) => {
                currentConfigs = [...currentConfigs.filter((c) => c.runtimeConfigId !== cfg.runtimeConfigId), cfg];
              }}
              onChanged={() => undefined}
            />
          );
        }}
      />
    );

    // 1. User saves Model A (Gemini 4 Neon) -> Step 2 succeeds on server but network throws
    await waitFor(() => expect(screen.getByRole('radio', { name: /Antigravity/ })).toBeVisible());
    await user.click(screen.getByRole('radio', { name: /Antigravity/ }));
    await waitFor(() =>
      expect(screen.getByRole('option', { name: /Gemini 4 Neon/ })).toHaveAttribute('aria-selected', 'true')
    );
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Failed to fetch/);
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1);
    expect(api.updateRole).toHaveBeenCalledTimes(1);

    // 2. Before retrying, user switches to Model B (Gemini 4 Flash) and clicks Save!
    await user.click(screen.getByRole('option', { name: /Gemini 4 Flash/ }));
    expect(screen.getByRole('option', { name: /Gemini 4 Flash/ })).toHaveAttribute('aria-selected', 'true');
    api.listRoles.mockResolvedValue([serverRoleAfterA]);
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));

    // A MUST get zero duplicate PATCH, receipt cleared, B's draft & dirty MUST remain completely intact!
    await waitFor(() =>
      expect(screen.getByText(/当前新修改的草稿已保留，请再次点击保存提交新配置/)).toBeVisible()
    );
    expect(api.updateRole).toHaveBeenCalledTimes(1);
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('option', { name: /Gemini 4 Flash/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('button', { name: '保存角色设置' })).toBeEnabled();

    // 3. Click Save again -> now creates and binds B against synced revision 2
    api.createRuntimeConfig.mockResolvedValueOnce(cfgB);
    api.updateRole.mockResolvedValueOnce(serverRoleAfterB);
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));

    await waitFor(() => expect(api.createRuntimeConfig).toHaveBeenCalledTimes(2));
    expect(api.createRuntimeConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({
        runtimeId: agyRuntime.runtimeId,
        model: { providerId: 'google', modelId: 'gemini-4-flash' }
      })
    );
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(2));
    expect(api.updateRole).toHaveBeenLastCalledWith(
      baseRole.roleId,
      2,
      expect.objectContaining({ runtimeConfigId: cfgB.runtimeConfigId })
    );
  });

  it('Post-R3 R2-02: preserves unsaved name edit and dirty flag across switchToPreferredRuntime when editedSince is false', async () => {
    const user = userEvent.setup();
    const olderOpenCode: RuntimeInstallation = {
      ...opencodeRuntime,
      runtimeId: '11111111-1111-4111-8111-111111111110',
      executablePath: '/Applications/OpenCode.app/Contents/MacOS/opencode',
      version: 'v1.3.0'
    };
    const oldCfg: RuntimeConfigSummary = {
      ...baseConfig,
      runtimeId: olderOpenCode.runtimeId
    };
    const clonedPreferredCfg: RuntimeConfigSummary = {
      ...oldCfg,
      runtimeConfigId: '77770000-0000-4000-8000-000000000603',
      name: '代码助手 · OpenCode v1.4.2',
      runtimeId: opencodeRuntime.runtimeId,
      revision: 1
    };
    const afterPreferredRole: RoleSummary = {
      ...baseRole,
      runtimeConfigId: clonedPreferredCfg.runtimeConfigId,
      revision: 2
    };
    api.listRoles.mockResolvedValue([baseRole]);
    api.getRuntimeConfig.mockResolvedValue(oldCfg);
    api.createRuntimeConfig.mockResolvedValueOnce(clonedPreferredCfg);
    api.updateRole.mockResolvedValueOnce(afterPreferredRole);

    let currentRole = baseRole;
    let currentConfigs = [oldCfg];
    const view = render(
      <RoleSettings
        role={currentRole}
        configs={currentConfigs}
        roles={[currentRole]}
        runtimes={[olderOpenCode, opencodeRuntime]}
        runtimePreferences={{}}
        credentials={[]}
        onConfigChanged={(cfg) => {
          currentConfigs = [...currentConfigs, cfg];
        }}
        onChanged={(next) => {
          currentRole = next;
          view.rerender(
            <RoleSettings
              role={currentRole}
              configs={currentConfigs}
              roles={[currentRole]}
              runtimes={[olderOpenCode, opencodeRuntime]}
              runtimePreferences={{}}
              credentials={[]}
              onChanged={() => undefined}
            />
          );
        }}
      />
    );

    // Edit name first (leave unsaved) then click 切换至首选版本 WITHOUT editing during flight
    const nameInput = screen.getByLabelText('名称');
    await user.clear(nameInput);
    await user.type(nameInput, '先改好但未提交的名称');

    const switchBtn = await screen.findByRole('button', { name: '切换至首选版本' });
    await waitFor(() => expect(switchBtn).toBeEnabled());
    await user.click(switchBtn);

    await waitFor(() => expect(api.updateRole).toHaveBeenCalledWith(baseRole.roleId, 1, {
      runtimeConfigId: clonedPreferredCfg.runtimeConfigId
    }));
    expect(screen.getByLabelText('名称')).toHaveValue('先改好但未提交的名称');
    expect(screen.getByText(/未保存字段：名称$/)).toBeVisible();
    expect(screen.getByRole('button', { name: '保存角色设置' })).toBeEnabled();

    // Subsequent Save commits only the preserved name change against revision 2
    api.updateRole.mockResolvedValueOnce({
      ...afterPreferredRole,
      name: '先改好但未提交的名称',
      revision: 3
    });
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));
    await waitFor(() =>
      expect(api.updateRole).toHaveBeenLastCalledWith(baseRole.roleId, 2, {
        name: '先改好但未提交的名称'
      })
    );
  });

  it('Post-R3 R3-01: settles preferred_switch receipt via bottom Save button with zero duplicate PATCH even when role has existing model override', async () => {
    const user = userEvent.setup();
    const olderOpenCode: RuntimeInstallation = {
      ...opencodeRuntime,
      runtimeId: '11111111-1111-4111-8111-111111111110',
      executablePath: '/Applications/OpenCode.app/Contents/MacOS/opencode',
      version: 'v1.3.0'
    };
    const oldCfg: RuntimeConfigSummary = {
      ...baseConfig,
      runtimeId: olderOpenCode.runtimeId
    };
    const roleWithOverride: RoleSummary = {
      ...baseRole,
      runtimeConfigId: oldCfg.runtimeConfigId,
      model: { providerId: 'opencode-go', modelId: 'glm-5' },
      thinking: { variant: 'high' },
      revision: 1
    };
    const clonedPreferredCfg: RuntimeConfigSummary = {
      ...oldCfg,
      runtimeConfigId: '77770000-0000-4000-8000-000000000604',
      name: '代码助手 · OpenCode v1.4.2',
      runtimeId: opencodeRuntime.runtimeId,
      revision: 1
    };
    const serverBoundWithOverride: RoleSummary = {
      ...roleWithOverride,
      runtimeConfigId: clonedPreferredCfg.runtimeConfigId,
      revision: 2
    };

    let currentRole = roleWithOverride;
    let currentConfigs = [oldCfg];
    api.listRoles.mockResolvedValue([roleWithOverride]);
    api.getRuntimeConfig.mockImplementation(async (id: string) =>
      id === clonedPreferredCfg.runtimeConfigId ? clonedPreferredCfg : oldCfg
    );
    api.createRuntimeConfig.mockResolvedValueOnce(clonedPreferredCfg);
    api.updateRole.mockRejectedValueOnce(new Error('Failed to fetch'));
    api.getRole.mockResolvedValue(serverBoundWithOverride);

    const view = render(
      <RoleSettings
        role={currentRole}
        configs={currentConfigs}
        roles={[currentRole]}
        runtimes={[olderOpenCode, opencodeRuntime]}
        runtimePreferences={{}}
        credentials={[]}
        onConfigChanged={(cfg) => {
          currentConfigs = [...currentConfigs.filter((c) => c.runtimeConfigId !== cfg.runtimeConfigId), cfg];
        }}
        onChanged={(next) => {
          currentRole = next;
          view.rerender(
            <RoleSettings
              role={currentRole}
              configs={currentConfigs}
              roles={[currentRole]}
              runtimes={[olderOpenCode, opencodeRuntime]}
              runtimePreferences={{}}
              credentials={[]}
              onChanged={(r) => {
                currentRole = r;
              }}
            />
          );
        }}
      />
    );

    const switchBtn = await screen.findByRole('button', { name: '切换至首选版本' });
    await waitFor(() => expect(switchBtn).toBeEnabled());
    await user.click(switchBtn);

    expect(await screen.findByRole('alert')).toHaveTextContent(/Failed to fetch/);
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1);
    expect(api.updateRole).toHaveBeenCalledTimes(1);

    // Reload revision -> role already points to clonedPreferredCfg while retaining role.model override!
    api.listRoles.mockResolvedValue([serverBoundWithOverride]);
    await user.click(screen.getAllByRole('button', { name: '重新读取当前修订' })[0]!);
    await waitFor(() => expect(api.getRole).toHaveBeenCalledWith(roleWithOverride.roleId));

    // Click bottom 保存角色设置 button -> receipt MUST settle cleanly & disappear with zero duplicate PATCH!
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));
    await waitFor(() =>
      expect(screen.getByText(/已在服务端绑定，已完成同步，未重复写入/)).toBeVisible()
    );
    expect(screen.queryByText(/已创建待绑定运行配置/)).not.toBeInTheDocument();
    expect(api.updateRole).toHaveBeenCalledTimes(1);
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1);
    expect(currentRole.model).toEqual({ providerId: 'opencode-go', modelId: 'glm-5' });
  });

  it('Post-R3 gap: retries preferred_switch 409 by clicking bottom 保存角色设置 button and reuses created config without duplicate creation', async () => {
    const user = userEvent.setup();
    const olderOpenCode: RuntimeInstallation = {
      ...opencodeRuntime,
      runtimeId: '11111111-1111-4111-8111-111111111110',
      executablePath: '/Applications/OpenCode.app/Contents/MacOS/opencode',
      version: 'v1.3.0'
    };
    const oldCfg: RuntimeConfigSummary = {
      ...baseConfig,
      runtimeId: olderOpenCode.runtimeId
    };
    const clonedPreferredCfg: RuntimeConfigSummary = {
      ...oldCfg,
      runtimeConfigId: '77770000-0000-4000-8000-000000000605',
      name: '代码助手 · OpenCode v1.4.2',
      runtimeId: opencodeRuntime.runtimeId,
      revision: 1
    };
    const freshRole: RoleSummary = { ...baseRole, revision: 2 };
    const boundRole: RoleSummary = {
      ...freshRole,
      runtimeConfigId: clonedPreferredCfg.runtimeConfigId,
      revision: 3
    };
    api.listRoles.mockResolvedValue([baseRole]);
    api.getRuntimeConfig.mockImplementation(async (id: string) =>
      id === clonedPreferredCfg.runtimeConfigId ? clonedPreferredCfg : oldCfg
    );
    api.createRuntimeConfig.mockResolvedValueOnce(clonedPreferredCfg);
    api.updateRole.mockRejectedValueOnce(new ApiError(409, 'revision_conflict', '修订冲突'));
    api.getRole.mockResolvedValue(freshRole);

    const view = render(
      <RoleSettings
        role={baseRole}
        configs={[oldCfg]}
        roles={[baseRole]}
        runtimes={[olderOpenCode, opencodeRuntime]}
        runtimePreferences={{}}
        credentials={[]}
        onChanged={(next) => {
          view.rerender(
            <RoleSettings
              role={next}
              configs={[oldCfg, clonedPreferredCfg]}
              roles={[next]}
              runtimes={[olderOpenCode, opencodeRuntime]}
              runtimePreferences={{}}
              credentials={[]}
              onChanged={() => undefined}
            />
          );
        }}
      />
    );

    const switchBtn = await screen.findByRole('button', { name: '切换至首选版本' });
    await waitFor(() => expect(switchBtn).toBeEnabled());
    await user.click(switchBtn);
    expect(await screen.findByRole('alert')).toHaveTextContent(/更新智能体绑定失败/);

    // Reload fresh revision & click BOTTOM 保存角色设置 button (not 切换至首选版本) -> reuses created config!
    api.listRoles.mockResolvedValue([freshRole]);
    api.updateRole.mockResolvedValueOnce(boundRole);
    await user.click(screen.getAllByRole('button', { name: '重新读取当前修订' })[0]!);
    await waitFor(() => expect(api.getRole).toHaveBeenCalledWith(baseRole.roleId));

    const saveBtn = screen.getByRole('button', { name: '保存角色设置' });
    expect(saveBtn).toBeEnabled();
    await user.click(saveBtn);

    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(2));
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1);
    expect(api.updateRole).toHaveBeenLastCalledWith(
      freshRole.roleId,
      2,
      { runtimeConfigId: clonedPreferredCfg.runtimeConfigId }
    );
    expect(screen.queryByText(/已创建待绑定运行配置/)).not.toBeInTheDocument();
  });
});
