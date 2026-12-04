// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ChatSummary,
  CredentialSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeSyncResult
} from '../src/features/chat/types.js';
import { clearAllDrafts, draftKey, writeDraft } from '../src/app/objectDrafts.js';
import { clearAllObjectSaves } from '../src/app/objectSave.js';

const api = vi.hoisted(() => ({
  listChats: vi.fn(),
  listInputs: vi.fn(),
  listRoles: vi.fn(),
  listRuntimeConfigs: vi.fn(),
  listRuntimesWithPreferences: vi.fn(),
  syncRuntimes: vi.fn(),
  setPreferredRuntime: vi.fn(),
  listCredentials: vi.fn(),
  listResources: vi.fn(),
  discoverRuntimes: vi.fn(),
  runtimeKindUsage: vi.fn(),
  resolveRole: vi.fn(),
  updateRole: vi.fn(),
  getRuntimeConfig: vi.fn(),
  createRuntimeConfig: vi.fn(),
  updateRuntimeConfig: vi.fn(),
  listInteractiveTerminals: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      listChats: api.listChats,
      listInputs: api.listInputs,
      listRoles: api.listRoles,
      listRuntimeConfigs: api.listRuntimeConfigs,
      listRuntimesWithPreferences: api.listRuntimesWithPreferences,
      syncRuntimes: api.syncRuntimes,
      setPreferredRuntime: api.setPreferredRuntime,
      listCredentials: api.listCredentials,
      listResources: api.listResources,
      discoverRuntimes: api.discoverRuntimes,
      runtimeKindUsage: api.runtimeKindUsage,
      resolveRole: api.resolveRole,
      updateRole: api.updateRole,
      getRuntimeConfig: api.getRuntimeConfig,
      createRuntimeConfig: api.createRuntimeConfig,
      updateRuntimeConfig: api.updateRuntimeConfig,
      listInteractiveTerminals: api.listInteractiveTerminals
    }
  };
});

const { App } = await import('../src/App.js');
const { RoleSettings } = await import('../src/features/roles/RoleSettings.js');
const { RuntimeConfigDetailPage } = await import('../src/features/runtimes/RuntimeConfigDetailPage.js');

const rtDesktopOld: RuntimeInstallation = {
  runtimeId: '11111111-1111-4111-8111-111111111111',
  kind: 'opencode',
  executablePath: '/Applications/OpenCode.app/Contents/MacOS/opencode',
  version: '1.20.0',
  brand: { name: 'OpenCode', icon: null },
  capabilities: {
    execution: { status: 'supported', reasonCode: 'oar-execution', constraints: {} }
  },
  registeredAt: '2026-12-01T00:00:00.000Z'
};

const rtBrewNew: RuntimeInstallation = {
  runtimeId: '22222222-2222-4222-8222-222222222222',
  kind: 'opencode',
  executablePath: '/opt/homebrew/bin/opencode',
  version: '1.21.0',
  brand: { name: 'OpenCode', icon: null },
  capabilities: {
    execution: { status: 'supported', reasonCode: 'oar-execution', constraints: {} }
  },
  registeredAt: '2026-12-02T00:00:00.000Z'
};

const roleA: RoleSummary = {
  roleId: 'role-a',
  name: '智能体 A',
  description: '',
  instructions: '',
  revision: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  archived: false,
  runtimeConfigId: 'cfg-a',
  resources: [],
  missing: [],
  runnable: true
};

const cfgA: RuntimeConfigSummary = {
  runtimeConfigId: 'cfg-a',
  name: '配置 A',
  description: '',
  runtimeId: rtDesktopOld.runtimeId,
  revision: 2,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  archived: false,
  model: { providerId: 'openai', modelId: 'gpt-5' },
  nativeDefaults: { model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' } },
  authSource: 'native_current',
  credentialIds: [],
  missing: [],
  runnable: true
};

beforeEach(() => {
  clearAllDrafts();
  clearAllObjectSaves();
  window.sessionStorage.clear();
  window.history.replaceState({}, '', '/runtimes');

  api.listChats.mockResolvedValue([]);
  api.listInputs.mockResolvedValue([]);
  api.listRoles.mockResolvedValue([roleA]);
  api.listRuntimeConfigs.mockResolvedValue([cfgA]);
  api.listRuntimesWithPreferences.mockResolvedValue({ installations: [], preferences: {} });
  api.listCredentials.mockResolvedValue([]);
  api.listResources.mockResolvedValue([]);
  api.discoverRuntimes.mockResolvedValue({
    observedAt: '2026-12-04T06:00:00.000Z',
    status: 'complete',
    candidates: []
  });
  api.resolveRole.mockResolvedValue({
    role: { roleId: 'role-a', revision: 1 },
    runtimeConfig: { runtimeConfigId: 'cfg-a', revision: 2 },
    runtimeId: rtDesktopOld.runtimeId,
    scopeId: 'role-a',
    settings: { authSource: 'native_current', credentialIds: [] },
    fieldSources: {},
    runnable: true,
    missing: []
  });
  api.getRuntimeConfig.mockResolvedValue(cfgA);
  api.listInteractiveTerminals.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('RUX2-R1-01 (R3): RoleSettings write mutex, live self binding/revision re-check & idle recovery', () => {
  it('blocks mutation on old config A when liveSelf was rebound to config B during pre-write wait and locks out role save while switching', async () => {
    const user = userEvent.setup();
    let resolveLiveRoles!: (value: readonly RoleSummary[]) => void;
    const liveRolesPending = new Promise<readonly RoleSummary[]>((resolve) => {
      resolveLiveRoles = resolve;
    });
    api.listChats.mockResolvedValue([]);
    api.listRoles.mockReturnValueOnce(liveRolesPending);
    api.getRuntimeConfig.mockResolvedValue(cfgA);

    const onChanged = vi.fn();
    render(
      <RoleSettings
        role={roleA}
        roles={[roleA]}
        configs={[cfgA]}
        runtimes={[rtDesktopOld, rtBrewNew]}
        credentials={[]}
        onChanged={onChanged}
      />
    );

    const switchBtn = await screen.findByRole('button', { name: '切换至首选版本' });
    await waitFor(() => expect(switchBtn).toBeEnabled());

    // Start switching (pauses awaiting liveRolesPending)
    await user.click(switchBtn);
    await waitFor(() => expect(screen.getByRole('button', { name: '切换中…' })).toBeDisabled());
    // While switching, role save button shares the same object busy lock and stays disabled
    expect(screen.getByRole('button', { name: '正在保存…' })).toBeDisabled();

    // Server concurrently rebound roleA to cfg-b (revision 2)
    const reboundRoleA: RoleSummary = {
      ...roleA,
      runtimeConfigId: 'cfg-b',
      revision: 2
    };
    await act(async () => {
      resolveLiveRoles([reboundRoleA]);
      await liveRolesPending;
    });

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(/当前智能体绑定或修订已变更/)
    );
    expect(onChanged).toHaveBeenCalledWith(reboundRoleA);
    expect(api.updateRuntimeConfig).not.toHaveBeenCalled();
    expect(api.createRuntimeConfig).not.toHaveBeenCalled();
  });

  it('provides an in-place idle re-check recovery button when initial check reports busy and succeeds once idle', async () => {
    const user = userEvent.setup();
    const busyChat: ChatSummary = {
      chatId: 'chat-busy-1',
      roleId: 'role-a',
      title: '进行中对话',
      status: 'active',
      queuePaused: false,
      settings: {},
      revision: 1,
      currentExecutionId: 'exec-1',
      currentExecutionState: 'running',
      createdAt: '2026-12-04T00:00:00.000Z',
      updatedAt: '2026-12-04T00:00:00.000Z'
    };
    // 1st call (mount): busy; 2nd call (recheck button): idle; 3rd call (pre-write live check): idle
    api.listChats
      .mockResolvedValueOnce([busyChat])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    api.listRoles.mockResolvedValue([roleA]);
    const liveCfgA = { ...cfgA, revision: 5 };
    api.getRuntimeConfig.mockResolvedValue(liveCfgA);
    const clonedCfg = {
      ...liveCfgA,
      runtimeConfigId: 'cfg-a-cloned',
      runtimeId: rtBrewNew.runtimeId,
      revision: 1
    };
    const updatedRoleA = {
      ...roleA,
      runtimeConfigId: clonedCfg.runtimeConfigId,
      revision: roleA.revision + 1
    };
    api.createRuntimeConfig.mockResolvedValue(clonedCfg);
    api.updateRole.mockResolvedValue(updatedRoleA);
    const onChanged = vi.fn();
    const onConfigChanged = vi.fn();

    render(
      <RoleSettings
        role={roleA}
        roles={[roleA]}
        configs={[liveCfgA]}
        runtimes={[rtDesktopOld, rtBrewNew]}
        credentials={[]}
        onChanged={onChanged}
        onConfigChanged={onConfigChanged}
      />
    );

    const recheckBtn = await screen.findByRole('button', { name: '重新核验空闲状态' });
    expect(screen.getByRole('button', { name: '切换至首选版本' })).toBeDisabled();

    // Click recovery button without page reload
    await user.click(recheckBtn);
    const switchBtn = await screen.findByRole('button', { name: '切换至首选版本' });
    await waitFor(() => expect(switchBtn).toBeEnabled());

    await user.click(switchBtn);
    await waitFor(() =>
      expect(api.createRuntimeConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimeId: rtBrewNew.runtimeId
        })
      )
    );
    expect(api.updateRuntimeConfig).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(api.updateRole).toHaveBeenCalledWith(roleA.roleId, roleA.revision, {
        runtimeConfigId: clonedCfg.runtimeConfigId
      })
    );
    expect(onConfigChanged).toHaveBeenCalledWith(clonedCfg);
    expect(onChanged).toHaveBeenCalledWith(updatedRoleA);
  });
});

describe('RUX2-R1-03 (R3): RuntimeConfigDetailPage prunes incompatible credentials when disabling explicit model override', () => {
  it('submits both model: null and credentialIds: [] when unchecking explicit model falls back to anthropic nativeDefaults', async () => {
    const user = userEvent.setup();
    const openaiKey: CredentialSummary = {
      credentialId: 'cred-openai-1',
      alias: 'OpenAI Key',
      usage: 'model-provider',
      providerId: 'openai',
      source: 'macos_keychain',
      status: 'active',
      version: 1,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z'
    };
    const anthropicKey: CredentialSummary = {
      credentialId: 'cred-anthropic-1',
      alias: 'Anthropic Key',
      usage: 'model-provider',
      providerId: 'anthropic',
      source: 'macos_keychain',
      status: 'active',
      version: 1,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z'
    };
    const configWithOpenAiKey: RuntimeConfigSummary = {
      ...cfgA,
      model: { providerId: 'openai', modelId: 'gpt-5' },
      nativeDefaults: { model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' } },
      credentialIds: [openaiKey.credentialId]
    };
    api.getRuntimeConfig.mockResolvedValue(configWithOpenAiKey);
    api.updateRuntimeConfig.mockResolvedValue({
      ...configWithOpenAiKey,
      model: undefined,
      credentialIds: [],
      revision: 3
    });

    render(
      <RuntimeConfigDetailPage
        runtimeConfigId={configWithOpenAiKey.runtimeConfigId}
        configs={[configWithOpenAiKey]}
        runtimes={[rtDesktopOld, rtBrewNew]}
        credentials={[openaiKey, anthropicKey]}
        onBack={() => undefined}
        onOpenRuntime={() => undefined}
        onOpenConnection={() => undefined}
        onChanged={() => undefined}
        onObjectTitle={() => undefined}
      />
    );

    const overrideCheckbox = await screen.findByLabelText('显式写入模型');
    expect(overrideCheckbox).toBeChecked();

    await user.click(overrideCheckbox);
    expect(overrideCheckbox).not.toBeChecked();

    await user.click(screen.getByRole('button', { name: '保存运行配置' }));

    await waitFor(() => expect(api.updateRuntimeConfig).toHaveBeenCalledTimes(1));
    expect(api.updateRuntimeConfig).toHaveBeenCalledWith(
      configWithOpenAiKey.runtimeConfigId,
      configWithOpenAiKey.revision,
      {
        model: null,
        credentialIds: []
      }
    );
  });
});

describe('RUX2-R2-01 & RUX2-R1-08 (R3): App runtime loading-state split & strict initial-empty auto-sync eligibility', () => {
  it('exits loading state cleanly when manual sync returns empty while startup GET is still pending', async () => {
    const user = userEvent.setup();
    let resolveStartupGet!: (value: {
      installations: readonly RuntimeInstallation[];
      preferences: Readonly<Record<string, string>>;
    }) => void;
    const startupGetPending = new Promise<{
      installations: readonly RuntimeInstallation[];
      preferences: Readonly<Record<string, string>>;
    }>((resolve) => {
      resolveStartupGet = resolve;
    });
    api.listRuntimesWithPreferences.mockReturnValueOnce(startupGetPending);
    const emptySync: RuntimeSyncResult = {
      syncedAt: '2026-12-04T06:40:00.000Z',
      installations: [],
      preferences: {},
      added: [],
      removed: [],
      unchanged: [],
      failed: []
    };
    api.syncRuntimes.mockResolvedValueOnce(emptySync);

    render(<App />);

    // Initial startup GET is still pending -> shows loading state
    await waitFor(() =>
      expect(screen.getAllByText('正在读取运行时…').length).toBeGreaterThanOrEqual(1)
    );

    // User triggers manual sync while startup GET is still pending
    await user.click(screen.getByRole('button', { name: '同步本机运行时' }));

    // Manual sync finishes with [] -> MUST exit loading state and show empty state immediately
    await waitFor(() => expect(screen.getByText('尚未检测到已安装 CLI')).toBeVisible());
    expect(screen.queryByText('正在读取运行时…')).not.toBeInTheDocument();

    // Release delayed startup GET afterwards -> must remain in clean empty state without extra sync
    await act(async () => {
      resolveStartupGet({ installations: [], preferences: {} });
      await startupGetPending;
    });
    expect(screen.getByText('尚未检测到已安装 CLI')).toBeVisible();
    expect(screen.queryByText('正在读取运行时…')).not.toBeInTheDocument();
    expect(api.syncRuntimes).toHaveBeenCalledTimes(1);
  });

  it('calls syncRuntimes strictly once when startup GET fails and user manually triggers an empty sync', async () => {
    const user = userEvent.setup();
    api.listRuntimesWithPreferences.mockRejectedValueOnce(new Error('HTTP 503 service unavailable'));
    const emptySync: RuntimeSyncResult = {
      syncedAt: '2026-12-04T06:41:00.000Z',
      installations: [],
      preferences: {},
      added: [],
      removed: [],
      unchanged: [],
      failed: []
    };
    api.syncRuntimes.mockResolvedValue(emptySync);

    render(<App />);

    // Wait for initial GET failure to settle (must NOT auto-sync)
    await waitFor(() => expect(screen.getByText('尚未检测到已安装 CLI')).toBeVisible());
    expect(api.syncRuntimes).not.toHaveBeenCalled();

    // User clicks manual sync which returns [] -> must NOT trigger a 2nd automatic POST
    await user.click(screen.getByRole('button', { name: '同步本机运行时' }));
    await waitFor(() => expect(api.syncRuntimes).toHaveBeenCalledTimes(1));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(api.syncRuntimes).toHaveBeenCalledTimes(1);
  });
});

describe('Post-R3 targeted closures: RUX2-R1-01 sequential stage, RUX2-R1-03 metadata gate, RUX2-R3-01 stale draft baseline', () => {
  it('RUX2-R1-01: finishes slower idle probe before reading liveRoles/liveConfig so binding changes during idle wait block patching old config A', async () => {
    const user = userEvent.setup();
    let resolvePreWriteChats!: (value: readonly ChatSummary[]) => void;
    const preWriteChatsPending = new Promise<readonly ChatSummary[]>((resolve) => {
      resolvePreWriteChats = resolve;
    });
    // 1st call (mount): idle; 2nd call (Stage 1 of switchToPreferredRuntime): held pending!
    api.listChats
      .mockResolvedValueOnce([])
      .mockReturnValueOnce(preWriteChatsPending);

    const reboundRoleA: RoleSummary = {
      ...roleA,
      runtimeConfigId: 'cfg-b',
      revision: 2
    };
    api.listRoles.mockResolvedValue([reboundRoleA]);
    api.getRuntimeConfig.mockResolvedValue(cfgA);
    const onChanged = vi.fn();

    render(
      <RoleSettings
        role={roleA}
        roles={[roleA]}
        configs={[cfgA]}
        runtimes={[rtDesktopOld, rtBrewNew]}
        credentials={[]}
        onChanged={onChanged}
      />
    );

    const switchBtn = await screen.findByRole('button', { name: '切换至首选版本' });
    await waitFor(() => expect(switchBtn).toBeEnabled());

    await user.click(switchBtn);
    await waitFor(() => expect(screen.getByRole('button', { name: '切换中…' })).toBeDisabled());

    // Strict two-stage order: Stage 2 (listRoles / getRuntimeConfig) MUST NOT fire until Stage 1 (idle probe) completes!
    expect(api.listRoles).not.toHaveBeenCalled();
    expect(api.getRuntimeConfig).not.toHaveBeenCalled();

    // Release slow idle probe -> Stage 2 now observes reboundRoleA (cfg-b) and blocks write to old cfg-a!
    await act(async () => {
      resolvePreWriteChats([]);
      await preWriteChatsPending;
    });

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(/当前智能体绑定或修订已变更/)
    );
    expect(api.listRoles).toHaveBeenCalledTimes(1);
    expect(onChanged).toHaveBeenCalledWith(reboundRoleA);
    expect(api.updateRuntimeConfig).not.toHaveBeenCalled();
    expect(api.createRuntimeConfig).not.toHaveBeenCalled();
  });

  it('RUX2-R1-03: blocks saving model provider change while credential metadata is loading or failed, then prunes once metadata loads', async () => {
    const user = userEvent.setup();
    const openaiKey: CredentialSummary = {
      credentialId: 'cred-openai-1',
      alias: 'OpenAI Key',
      usage: 'model-provider',
      providerId: 'openai',
      source: 'macos_keychain',
      status: 'active',
      version: 1,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z'
    };
    const anthropicKey: CredentialSummary = {
      credentialId: 'cred-anthropic-1',
      alias: 'Anthropic Key',
      usage: 'model-provider',
      providerId: 'anthropic',
      source: 'macos_keychain',
      status: 'active',
      version: 1,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z'
    };
    const configWithOpenAiKey: RuntimeConfigSummary = {
      ...cfgA,
      model: { providerId: 'openai', modelId: 'gpt-5' },
      nativeDefaults: { model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' } },
      credentialIds: [openaiKey.credentialId]
    };
    api.getRuntimeConfig.mockResolvedValue(configWithOpenAiKey);
    api.updateRuntimeConfig.mockResolvedValue({
      ...configWithOpenAiKey,
      model: undefined,
      credentialIds: [],
      revision: 3
    });
    const onReloadCredentials = vi.fn();
    const noop = () => undefined;

    const { rerender } = render(
      <RuntimeConfigDetailPage
        runtimeConfigId={configWithOpenAiKey.runtimeConfigId}
        configs={[configWithOpenAiKey]}
        runtimes={[rtDesktopOld, rtBrewNew]}
        credentials={[]}
        credentialsLoading={true}
        credentialsError={null}
        onReloadCredentials={onReloadCredentials}
        onBack={noop}
        onOpenRuntime={noop}
        onOpenConnection={noop}
        onChanged={noop}
        onObjectTitle={noop}
      />
    );

    const overrideCheckbox = await screen.findByLabelText('显式写入模型');
    await user.click(overrideCheckbox);
    await user.click(screen.getByRole('button', { name: '保存运行配置' }));

    // 1. Loading metadata -> blocked!
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(/凭据元数据正在加载或读取失败/)
    );
    expect(api.updateRuntimeConfig).not.toHaveBeenCalled();

    // 2. Failed metadata -> still blocked and requests reload!
    rerender(
      <RuntimeConfigDetailPage
        runtimeConfigId={configWithOpenAiKey.runtimeConfigId}
        configs={[configWithOpenAiKey]}
        runtimes={[rtDesktopOld, rtBrewNew]}
        credentials={[]}
        credentialsLoading={false}
        credentialsError="读取失败"
        onReloadCredentials={onReloadCredentials}
        onBack={noop}
        onOpenRuntime={noop}
        onOpenConnection={noop}
        onChanged={noop}
        onObjectTitle={noop}
      />
    );
    await user.click(screen.getByRole('button', { name: '保存运行配置' }));
    await waitFor(() =>
      expect(
        screen
          .getAllByRole('alert')
          .some((el) => /凭据元数据正在加载或读取失败/.test(el.textContent ?? ''))
      ).toBe(true)
    );
    expect(api.updateRuntimeConfig).not.toHaveBeenCalled();
    expect(onReloadCredentials).toHaveBeenCalledTimes(1);

    // 3. Metadata ready -> submits pruned { model: null, credentialIds: [] }!
    rerender(
      <RuntimeConfigDetailPage
        runtimeConfigId={configWithOpenAiKey.runtimeConfigId}
        configs={[configWithOpenAiKey]}
        runtimes={[rtDesktopOld, rtBrewNew]}
        credentials={[openaiKey, anthropicKey]}
        credentialsLoading={false}
        credentialsError={null}
        onReloadCredentials={onReloadCredentials}
        onBack={noop}
        onOpenRuntime={noop}
        onOpenConnection={noop}
        onChanged={noop}
        onObjectTitle={noop}
      />
    );
    await user.click(screen.getByRole('button', { name: '保存运行配置' }));
    await waitFor(() => expect(api.updateRuntimeConfig).toHaveBeenCalledTimes(1));
    expect(api.updateRuntimeConfig).toHaveBeenCalledWith(
      configWithOpenAiKey.runtimeConfigId,
      configWithOpenAiKey.revision,
      {
        model: null,
        credentialIds: []
      }
    );
  });

  it('RUX2-R3-01: stale model-only draft preserves newer saved revision compatible credentialIds without emitting credentialIds: []', async () => {
    const user = userEvent.setup();
    const openaiKey: CredentialSummary = {
      credentialId: 'cred-openai-1',
      alias: 'OpenAI Key',
      usage: 'model-provider',
      providerId: 'openai',
      source: 'macos_keychain',
      status: 'active',
      version: 1,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z'
    };
    const newerServerConfig: RuntimeConfigSummary = {
      ...cfgA,
      revision: 2,
      model: { providerId: 'openai', modelId: 'gpt-5' },
      credentialIds: [openaiKey.credentialId]
    };

    // Pre-seed stale draft where only 'model' is dirty and draft.credentialIds is still stale []
    writeDraft(draftKey('runtime-config', newerServerConfig.runtimeConfigId, 'settings'), {
      name: newerServerConfig.name,
      description: newerServerConfig.description,
      runtimeSelection: newerServerConfig.runtimeId ?? '',
      modelOverride: true,
      providerId: 'openai',
      modelId: 'gpt-5.4',
      variant: '',
      thinkingOverride: false,
      thinkingVariant: '',
      credentialIds: [],
      dirty: ['model']
    });

    api.getRuntimeConfig.mockResolvedValue(newerServerConfig);
    api.updateRuntimeConfig.mockResolvedValue({
      ...newerServerConfig,
      model: { providerId: 'openai', modelId: 'gpt-5.4' },
      revision: 3
    });

    render(
      <RuntimeConfigDetailPage
        runtimeConfigId={newerServerConfig.runtimeConfigId}
        configs={[newerServerConfig]}
        runtimes={[rtDesktopOld, rtBrewNew]}
        credentials={[openaiKey]}
        onBack={() => undefined}
        onOpenRuntime={() => undefined}
        onOpenConnection={() => undefined}
        onChanged={() => undefined}
        onObjectTitle={() => undefined}
      />
    );

    const saveBtn = await screen.findByRole('button', { name: '保存运行配置' });
    await waitFor(() => expect(saveBtn).toBeEnabled());
    await user.click(saveBtn);

    await waitFor(() => expect(api.updateRuntimeConfig).toHaveBeenCalledTimes(1));
    expect(api.updateRuntimeConfig).toHaveBeenCalledWith(
      newerServerConfig.runtimeConfigId,
      2,
      {
        model: { providerId: 'openai', modelId: 'gpt-5.4' }
      }
    );
    expect(api.updateRuntimeConfig.mock.calls[0]?.[2]).not.toHaveProperty('credentialIds');
  });
});
