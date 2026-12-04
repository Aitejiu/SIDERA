// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearAllDrafts } from '../src/app/objectDrafts.js';
import { clearAllObjectSaves } from '../src/app/objectSave.js';
import type {
  ChatSummary,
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
        onOpenRuntimeConfigs={() => undefined}
      />
    );

    // Click OpenCode brand card -> auto-preselects isDefault=true model (deepseek-v4.1-flash) & hides empty efforts
    await user.click(screen.getByRole('radio', { name: /OpenCode/ }));
    await waitFor(() =>
      expect(screen.getByRole('option', { name: /DeepSeek V4\.1 Flash.*默认/ })).toHaveAttribute(
        'aria-selected',
        'true'
      )
    );
    expect(screen.queryByRole('radiogroup', { name: '思考强度' })).not.toBeInTheDocument();

    // Searchable model filter narrows listbox
    await user.type(screen.getByRole('searchbox', { name: '搜索模型' }), 'glm');
    expect(screen.getByRole('option', { name: /GLM-5/ })).toBeVisible();
    expect(screen.queryByRole('option', { name: /DeepSeek/ })).not.toBeInTheDocument();

    // Switch brand card to Antigravity -> auto-preselects Gemini 4 Neon + shows segmented thinking pills
    await user.click(screen.getByRole('radio', { name: /Antigravity/ }));
    await waitFor(() =>
      expect(screen.getByRole('option', { name: /Gemini 4 Neon.*默认/ })).toHaveAttribute(
        'aria-selected',
        'true'
      )
    );
    expect(screen.getByRole('radio', { name: /高\s*high/ })).toHaveAttribute('aria-checked', 'true');
    await user.click(screen.getByRole('radio', { name: /超高\s*xhigh/ }));

    // Fill name & click primary CTA "创建并开始对话"
    await user.type(screen.getByRole('textbox', { name: '名称' }), 'Neon 专家');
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

  it('allows cross-brand Runtime switch in RoleSettings for exclusive config, reconciles efforts, and clears legacy role overrides', async () => {
    const user = userEvent.setup();
    const roleWithLegacyOverride: RoleSummary = {
      ...baseRole,
      model: { providerId: 'opencode-go', modelId: 'glm-5' },
      thinking: { variant: 'low' }
    };
    const updatedCfg: RuntimeConfigSummary = {
      ...baseConfig,
      runtimeId: agyRuntime.runtimeId,
      model: { providerId: 'google', modelId: 'gemini-4-flash' },
      thinking: { variant: 'medium' },
      revision: 2
    };
    const updatedRole: RoleSummary = {
      ...roleWithLegacyOverride,
      model: undefined,
      thinking: undefined,
      revision: 2
    };
    api.listRoles.mockResolvedValue([roleWithLegacyOverride]);
    api.updateRuntimeConfig.mockResolvedValue(updatedCfg);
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

    // Save: two-stage pre-write check -> in-place updateRuntimeConfig + clears legacy role overrides with null
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));
    await waitFor(() => expect(api.updateRuntimeConfig).toHaveBeenCalledTimes(1));
    expect(api.listChats).toHaveBeenCalled();
    expect(api.listRoles).toHaveBeenCalledWith(true);
    expect(api.getRuntimeConfig).toHaveBeenCalledWith(baseConfig.runtimeConfigId);
    expect(api.updateRuntimeConfig).toHaveBeenCalledWith(
      baseConfig.runtimeConfigId,
      baseConfig.revision,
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
          model: null,
          thinking: null
        })
      )
    );
    expect(onConfigChanged).toHaveBeenCalledWith(updatedCfg);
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
    // Single-line effective config bar in header
    expect(screen.getAllByText(/Antigravity/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/google \/ gemini-4-neon/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/超高/).length).toBeGreaterThan(0);

    // Flat 5 tabs without nested sub-toggle
    const nav = screen.getByRole('navigation', { name: '智能体视图' });
    for (const label of ['概览', '运行与模型', '系统指令', '能力挂载', '工作队列']) {
      expect(within(nav).getByRole('button', { name: label })).toBeVisible();
    }
    expect(screen.queryByRole('button', { name: '活动概览' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '近 30 天' })).not.toBeInTheDocument();

    // One-click start chat from empty overview CTA
    await user.click(screen.getByRole('button', { name: '开始第一段对话' }));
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
    await user.click(await screen.findByRole('radio', { name: /OpenCode/ }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '创建并开始对话' })).toBeEnabled()
    );
    await user.type(screen.getByRole('textbox', { name: '名称' }), '直达对话助手');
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
});
