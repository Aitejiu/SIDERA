// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ChatInput,
  ChatSummary,
  CredentialSummary,
  RoleSummary,
  RuntimeAnalyticsSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeSyncResult
} from '../src/features/chat/types.js';
import {
  classifyInstallationOrigin,
  groupRuntimesByKind,
  installationOriginTier
} from '../src/features/runtimes/runtimeCatalog.js';
import { resetRuntimeHubStoreForTests } from '../src/features/runtimes/runtimeHubStore.js';
import { clearAllDrafts } from '../src/app/objectDrafts.js';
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
  getRuntimeAnalytics: vi.fn(),
  nativeStatus: vi.fn(),
  resolveRole: vi.fn(),
  updateRole: vi.fn(),
  getRuntimeConfig: vi.fn(),
  createRuntimeConfig: vi.fn(),
  updateRuntimeConfig: vi.fn(),
  inspectModel: vi.fn()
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
      getRuntimeAnalytics: api.getRuntimeAnalytics,
      nativeStatus: api.nativeStatus,
      resolveRole: api.resolveRole,
      updateRole: api.updateRole,
      getRuntimeConfig: api.getRuntimeConfig,
      createRuntimeConfig: api.createRuntimeConfig,
      updateRuntimeConfig: api.updateRuntimeConfig,
      inspectModel: api.inspectModel
    }
  };
});

const { App } = await import('../src/App.js');
const { RoleSettings } = await import('../src/features/roles/RoleSettings.js');
const { ModelInspectionCard } = await import('../src/features/config/ModelInspectionCard.js');
const { RuntimeConfigDetailPage } = await import('../src/features/runtimes/RuntimeConfigDetailPage.js');

const { RuntimeWorkspacePane } = await import('../src/features/runtimes/RuntimeWorkspacePane.js');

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

const rtNvmMid: RuntimeInstallation = {
  runtimeId: '33333333-3333-4333-8333-333333333333',
  kind: 'opencode',
  executablePath: '/Users/dev/.nvm/versions/node/v24/bin/opencode',
  version: '1.20.5',
  brand: { name: 'OpenCode', icon: null },
  capabilities: {
    execution: { status: 'supported', reasonCode: 'oar-execution', constraints: {} }
  },
  registeredAt: '2026-12-01T12:00:00.000Z'
};

const codexBrew: RuntimeInstallation = {
  runtimeId: '44444444-4444-4444-8444-444444444444',
  kind: 'codex',
  executablePath: '/opt/homebrew/bin/codex',
  version: '0.175.0',
  brand: { name: 'Codex CLI', icon: null },
  capabilities: {
    execution: { status: 'supported', reasonCode: 'oar-execution', constraints: {} },
    interactiveTerminal: { status: 'supported', reasonCode: 'codex_interactive_herdr_core', constraints: {} }
  },
  registeredAt: '2026-12-02T00:00:00.000Z'
};

const codexNvm: RuntimeInstallation = {
  runtimeId: '55555555-5555-4555-8555-555555555555',
  kind: 'codex',
  executablePath: '/Users/dev/.nvm/versions/node/v24/bin/codex',
  version: '0.170.0',
  brand: { name: 'Codex CLI', icon: null },
  capabilities: {
    execution: { status: 'supported', reasonCode: 'oar-execution', constraints: {} },
    interactiveTerminal: { status: 'supported', reasonCode: 'codex_interactive_herdr_core', constraints: {} }
  },
  registeredAt: '2026-12-01T00:00:00.000Z'
};

const emptyUsage: RuntimeAnalyticsSummary = {
  kind: 'opencode',
  days: 30,
  scope: 'all',
  providerFilter: null,
  windowStart: '2026-11-04',
  windowEnd: '2026-12-04',
  computedAt: '2026-12-04T00:00:00.000Z',
  stale: false,
  refreshing: false,
  availableProviders: [],
  scopeTotals: {
    all: { sessions: 0, requests: 0, totalTokens: 0, costUsd: 0 },
    sidera: { sessions: 0, requests: 0, totalTokens: 0, costUsd: 0 },
    local: { sessions: 0, requests: 0, totalTokens: 0, costUsd: 0 }
  },
  totals: {
    sessions: 0,
    requests: 0,
    succeeded: 0,
    failed: 0,
    running: 0,
    inputTokens: 0,
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    cacheHitRate: null,
    costUsd: 0,
    baseCostUsd: 0,
    cacheSavingsUsd: 0,
    pricedRequests: 0,
    unpricedRequests: 0
  },
  series: [],
  byModel: [],
  byProvider: [],
  byRuntimeKind: [],
  byRole: []
};

beforeEach(() => {
  resetRuntimeHubStoreForTests();
  window.sessionStorage.clear();
  window.history.replaceState({}, '', '/runtimes');
  clearAllDrafts();
  clearAllObjectSaves();

  api.listChats.mockResolvedValue([]);
  api.listInputs.mockResolvedValue([]);
  api.listRoles.mockResolvedValue([]);
  api.listRuntimeConfigs.mockResolvedValue([]);
  api.listRuntimesWithPreferences.mockResolvedValue({ installations: [], preferences: {} });
  api.syncRuntimes.mockResolvedValue({
    installations: [],
    preferences: {},
    discoveryStatus: 'complete',
    warnings: [],
    syncedAt: '2026-12-04T06:00:00.000Z'
  });
  api.listCredentials.mockResolvedValue([]);
  api.listResources.mockResolvedValue([]);
  api.discoverRuntimes.mockResolvedValue({
    observedAt: '2026-12-04T06:00:00.000Z',
    status: 'complete',
    candidates: []
  });
  api.getRuntimeAnalytics.mockResolvedValue(emptyUsage);
  api.resolveRole.mockResolvedValue({
    role: { roleId: 'role-a', revision: 1 },
    runtimeConfig: { runtimeConfigId: 'cfg-shared', revision: 2 },
    runtimeId: rtDesktopOld.runtimeId,
    scopeId: 'role-a',
    settings: { authSource: 'native_current', credentialIds: [] },
    fieldSources: {},
    runnable: true,
    missing: []
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  resetRuntimeHubStoreForTests();
});

describe('RUX2-R1-01: RoleSettings safe preferred upgrade (saved binding, idle check, shared config cloning)', () => {
  const roleA: RoleSummary = {
    roleId: 'role-a',
    name: '智能体 A',
    description: '',
    instructions: '',
    revision: 1,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    archived: false,
    runtimeConfigId: 'cfg-shared',
    resources: [],
    missing: [],
    runnable: true
  };
  const roleB: RoleSummary = {
    ...roleA,
    roleId: 'role-b',
    name: '智能体 B',
    runtimeConfigId: 'cfg-shared'
  };
  const sharedCfg: RuntimeConfigSummary = {
    runtimeConfigId: 'cfg-shared',
    name: '共享配置',
    description: '多角色共用',
    runtimeId: rtDesktopOld.runtimeId,
    revision: 2,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    archived: false,
    model: { providerId: 'openai', modelId: 'gpt-5.4' },
    authSource: 'native_current',
    credentialIds: [],
    missing: [],
    runnable: true
  };
  const otherCfg: RuntimeConfigSummary = {
    ...sharedCfg,
    runtimeConfigId: 'cfg-other',
    name: '配置 B'
  };

  it('blocks upgrade when user has unsaved config selection change and never mutates the unsaved target', async () => {
    const user = userEvent.setup();
    api.listRoles.mockResolvedValue([roleA]);

    render(
      <RoleSettings
        role={roleA}
        roles={[roleA]}
        configs={[sharedCfg, otherCfg]}
        runtimes={[rtDesktopOld, rtBrewNew]}
        credentials={[]}
        onChanged={() => undefined}
      />
    );

    await waitFor(() =>
      expect(screen.getByRole('button', { name: '切换至首选版本' })).toBeEnabled()
    );
    await user.click(screen.getByLabelText('角色运行配置'));
    await user.click(screen.getByRole('option', { name: /^配置 B/ }));
    expect(screen.getByText(/请先保存或放弃运行配置更改后再切换运行时版本/)).toBeVisible();
    expect(screen.getByRole('button', { name: '切换至首选版本' })).toBeDisabled();
    expect(api.updateRuntimeConfig).not.toHaveBeenCalled();
  });

  it('blocks upgrade when the role has active/pending work or idle verification fails', async () => {
    const busyChat: ChatSummary = {
      chatId: 'chat-busy',
      roleId: 'role-a',
      title: '运行中对话',
      status: 'active',
      queuePaused: false,
      settings: {},
      revision: 1,
      currentExecutionId: 'exec-1',
      currentExecutionState: 'running',
      createdAt: '2026-12-04T00:00:00.000Z',
      updatedAt: '2026-12-04T00:00:00.000Z'
    };
    api.listChats.mockResolvedValue([busyChat]);

    const first = render(
      <RoleSettings
        role={roleA}
        roles={[roleA]}
        configs={[sharedCfg]}
        runtimes={[rtDesktopOld, rtBrewNew]}
        credentials={[]}
        onChanged={() => undefined}
      />
    );
    await waitFor(() =>
      expect(screen.getByText(/当前智能体存在进行中或待处理的工作/)).toBeVisible()
    );
    expect(screen.getByRole('button', { name: '切换至首选版本' })).toBeDisabled();
    first.unmount();

    // Also blocks when initial idle check passed, but live pre-write re-check detects pending input
    const user = userEvent.setup();
    const idleChat: ChatSummary = { ...busyChat, currentExecutionId: undefined, currentExecutionState: undefined };
    const pendingInput: ChatInput = {
      inputId: 'in-1',
      chatId: 'chat-busy',
      kind: 'message',
      text: '排队消息',
      status: 'pending',
      queueOrder: 1,
      revision: 1,
      createdAt: '2026-12-04T00:00:00.000Z',
      updatedAt: '2026-12-04T00:00:00.000Z'
    };
    api.listChats.mockResolvedValueOnce([]).mockResolvedValueOnce([idleChat]);
    api.listInputs.mockResolvedValueOnce([pendingInput]);
    api.listRoles.mockResolvedValue([roleA]);
    api.getRuntimeConfig.mockResolvedValue(sharedCfg);

    render(
      <RoleSettings
        role={roleA}
        roles={[roleA]}
        configs={[sharedCfg]}
        runtimes={[rtDesktopOld, rtBrewNew]}
        credentials={[]}
        onChanged={() => undefined}
      />
    );
    const btn = await screen.findByRole('button', { name: '切换至首选版本' });
    await waitFor(() => expect(btn).toBeEnabled());
    await user.click(btn);
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(/存在进行中或待处理的工作/)
    );
    expect(api.updateRuntimeConfig).not.toHaveBeenCalled();
    expect(api.createRuntimeConfig).not.toHaveBeenCalled();
  });

  it('clones a dedicated RuntimeConfig and rebinds only the current role when the config is shared by another role', async () => {
    const user = userEvent.setup();
    api.listChats.mockResolvedValue([]);
    api.listRoles.mockResolvedValue([roleA, roleB]);
    api.getRuntimeConfig.mockResolvedValue(sharedCfg);
    const clonedCfg: RuntimeConfigSummary = {
      ...sharedCfg,
      runtimeConfigId: 'cfg-cloned-a',
      name: '智能体 A · OpenCode v1.21.0',
      runtimeId: rtBrewNew.runtimeId,
      revision: 1
    };
    const updatedRoleA: RoleSummary = {
      ...roleA,
      runtimeConfigId: clonedCfg.runtimeConfigId,
      revision: 2
    };
    api.createRuntimeConfig.mockResolvedValue(clonedCfg);
    api.updateRole.mockResolvedValue(updatedRoleA);
    const onChanged = vi.fn();
    const onConfigChanged = vi.fn();

    render(
      <RoleSettings
        role={roleA}
        roles={[roleA, roleB]}
        configs={[sharedCfg]}
        runtimes={[rtDesktopOld, rtBrewNew]}
        credentials={[]}
        onChanged={onChanged}
        onConfigChanged={onConfigChanged}
      />
    );

    expect(screen.getByText(/当前运行配置被其它智能体共享/)).toBeVisible();
    const btn = await screen.findByRole('button', { name: '为本智能体切换至首选版本' });
    await waitFor(() => expect(btn).toBeEnabled());
    await user.click(btn);

    await waitFor(() => expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1));
    expect(api.updateRuntimeConfig).not.toHaveBeenCalled();
    expect(api.createRuntimeConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeId: rtBrewNew.runtimeId,
        model: sharedCfg.model,
        authSource: 'native_current'
      })
    );
    await waitFor(() =>
      expect(api.updateRole).toHaveBeenCalledWith('role-a', 1, {
        runtimeConfigId: 'cfg-cloned-a'
      })
    );
    expect(onConfigChanged).toHaveBeenCalledWith(clonedCfg);
    expect(onChanged).toHaveBeenCalledWith(updatedRoleA);
  });
});

describe('RUX2-R1-02 & RUX2-R1-08: App-owned preference concurrency, stale-read isolation & one-shot cold-start auto-sync', () => {
  it('prevents stale syncRuntimes from rolling back a confirmed preferred PUT and serializes same-brand PUTs across version pills', async () => {
    const user = userEvent.setup();
    api.listRuntimesWithPreferences.mockResolvedValue({
      installations: [rtDesktopOld, rtBrewNew, rtNvmMid],
      preferences: { opencode: rtBrewNew.runtimeId }
    });
    const cfgDesktopOld: RuntimeConfigSummary = {
      runtimeConfigId: 'cfg-desktop-old',
      name: 'Desktop Old Config',
      description: '',
      runtimeId: rtDesktopOld.runtimeId,
      revision: 1,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      archived: false,
      authSource: 'native_current',
      credentialIds: [],
      missing: [],
      runnable: true
    };
    const cfgNvmMid: RuntimeConfigSummary = {
      ...cfgDesktopOld,
      runtimeConfigId: 'cfg-nvm-mid',
      name: 'NVM Mid Config',
      runtimeId: rtNvmMid.runtimeId
    };
    api.listRuntimeConfigs.mockResolvedValue([cfgDesktopOld, cfgNvmMid]);
    api.listRoles.mockResolvedValue([
      {
        roleId: 'role-desktop-old',
        name: 'Desktop Old Agent',
        description: '',
        instructions: '',
        revision: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        archived: false,
        runtimeConfigId: cfgDesktopOld.runtimeConfigId,
        resources: [],
        missing: [],
        runnable: true
      },
      {
        roleId: 'role-nvm-mid',
        name: 'NVM Mid Agent',
        description: '',
        instructions: '',
        revision: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        archived: false,
        runtimeConfigId: cfgNvmMid.runtimeConfigId,
        resources: [],
        missing: [],
        runnable: true
      }
    ]);

    let resolveSync!: (value: RuntimeSyncResult) => void;
    api.syncRuntimes.mockImplementationOnce(
      () =>
        new Promise<RuntimeSyncResult>((resolve) => {
          resolveSync = resolve;
        })
    );
    api.setPreferredRuntime.mockResolvedValueOnce({
      kind: 'opencode',
      runtimeId: rtDesktopOld.runtimeId
    });

    render(<App />);
    const rail = await screen.findByRole('list', { name: '已安装运行时品牌' });
    await user.click(within(rail).getByRole('button', { name: /OpenCode/ }));
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'OpenCode · v1.21.0' })).toBeVisible()
    );

    // 1. Start syncRuntimes (captures stale pref = rtBrewNew)
    await user.click(screen.getByRole('button', { name: '同步本机运行时' }));

    // 2. While sync is still in flight, switch to Desktop v1.20.0 and set it as preferred -> resolves first!
    const switcher = screen.getByRole('group', { name: '同品牌已安装版本切换' });
    await user.click(within(switcher).getByRole('button', { name: /v1\.20\.0 · 桌面应用内置/ }));
    await user.click(screen.getByRole('button', { name: '设为首选版本' }));
    await waitFor(() =>
      expect(within(switcher).getByRole('button', { name: /v1\.20\.0 · 桌面应用内置 · 首选/ })).toBeVisible()
    );

    // 3. Stale syncRuntimes now resolves with OLD preferences { opencode: rtBrewNew } -> MUST NOT roll back!
    await act(async () => {
      resolveSync({
        installations: [rtDesktopOld, rtBrewNew, rtNvmMid],
        preferences: { opencode: rtBrewNew.runtimeId },
        discoveryStatus: 'complete',
        warnings: [],
        syncedAt: '2026-12-04T06:05:00.000Z'
      });
    });
    expect(
      within(switcher).getByRole('button', { name: /v1\.20\.0 · 桌面应用内置 · 首选/ })
    ).toBeVisible();

    // 4. Same-brand PUT serialization: start PUT for v1.20.5 (nvm), then switch pill to v1.21.0 -> button stays disabled!
    let resolvePut!: (value: { kind: string; runtimeId: string }) => void;
    api.setPreferredRuntime.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePut = resolve;
        })
    );
    await user.click(within(switcher).getByRole('button', { name: /v1\.20\.5 · Node \(nvm\)/ }));
    await user.click(screen.getByRole('button', { name: '设为首选版本' }));
    expect(api.setPreferredRuntime).toHaveBeenCalledTimes(2);

    await user.click(within(switcher).getByRole('button', { name: /v1\.21\.0 · Homebrew/ }));
    expect(screen.getByRole('button', { name: '设置中…' })).toBeDisabled();
    expect(api.setPreferredRuntime).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolvePut({ kind: 'opencode', runtimeId: rtNvmMid.runtimeId });
    });
    await waitFor(() =>
      expect(within(switcher).getByRole('button', { name: /v1\.20\.5 · Node \(nvm\) · 首选/ })).toBeVisible()
    );
  });

  it('auto-syncs at most once across route switches when empty and still permits manual refresh; rejects malformed /api/runtimes without auto-sync', async () => {
    const user = userEvent.setup();
    api.listRuntimesWithPreferences.mockResolvedValue({ installations: [], preferences: {} });

    const mounted = render(<App />);
    await waitFor(() => expect(api.syncRuntimes).toHaveBeenCalledTimes(1));

    // Switch away to /roles and back to /runtimes while list is still empty -> MUST NOT auto-sync again!
    await user.click(screen.getByRole('button', { name: '智能体' }));
    await user.click(screen.getByRole('button', { name: '运行时' }));
    await new Promise((r) => setTimeout(r, 30));
    expect(api.syncRuntimes).toHaveBeenCalledTimes(1);

    // Manual refresh button still triggers syncRuntimes
    await user.click(screen.getByRole('button', { name: '同步本机运行时' }));
    await waitFor(() => expect(api.syncRuntimes).toHaveBeenCalledTimes(2));
    mounted.unmount();

    // Malformed /api/runtimes response throws and NEVER triggers auto-sync
    vi.clearAllMocks();
    window.history.replaceState({}, '', '/runtimes');
    api.listChats.mockResolvedValue([]);
    api.listRoles.mockResolvedValue([]);
    api.listRuntimeConfigs.mockResolvedValue([]);
    api.listCredentials.mockResolvedValue([]);
    api.listResources.mockResolvedValue([]);
    api.listRuntimesWithPreferences.mockRejectedValue(
      new Error('运行时目录响应缺少合法的 data 数组。')
    );

    render(<App />);
    await waitFor(() =>
      expect(screen.getByText(/运行时目录响应缺少合法的 data 数组/)).toBeVisible()
    );
    expect(api.syncRuntimes).not.toHaveBeenCalled();
  });
});

describe('RUX2-R1-03: ModelInspectionCard & RuntimeConfigDetailPage provider credential filtering', () => {
  const credOpenAi: CredentialSummary = {
    credentialId: 'c-openai',
    alias: 'OpenAI Prod',
    usage: 'model-provider',
    providerId: 'openai',
    source: 'macos_keychain',
    status: 'active',
    version: 1,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z'
  };
  const credAnthropic: CredentialSummary = {
    ...credOpenAi,
    credentialId: 'c-anthropic',
    alias: 'Anthropic Key',
    providerId: 'anthropic'
  };
  const credLegacy: CredentialSummary = {
    ...credOpenAi,
    credentialId: 'c-legacy',
    alias: 'Legacy Unscoped',
    providerId: undefined
  };

  it('filters ModelInspectionCard credentials by providerId, clears incompatible selection on provider change, and refuses to submit mismatched key', async () => {
    const user = userEvent.setup();
    api.inspectModel.mockResolvedValue({
      contractVersion: 'sidera.v1',
      runtimeId: rtBrewNew.runtimeId,
      checkedAt: '2026-12-04T00:00:00.000Z',
      status: 'observed',
      providers: [],
      models: []
    });

    render(
      <ModelInspectionCard
        runtimeId={rtBrewNew.runtimeId}
        scopeId="scope-1"
        credentials={[credOpenAi, credAnthropic, credLegacy]}
        initialModel={{ providerId: 'openai', modelId: 'gpt-5.4' }}
      />
    );

    const credSelect = screen.getByLabelText(/凭据（可选）/);
    await user.click(credSelect);
    let credentialList = await screen.findByRole('listbox', { name: '凭据（可选）' });
    expect(credentialList).toHaveTextContent('OpenAI Prod');
    expect(credentialList).toHaveTextContent('Legacy Unscoped');
    expect(credentialList).not.toHaveTextContent('Anthropic Key');
    expect(screen.getByText(/已按 openai 过滤，共隐藏 1 个其它供应商密钥/)).toBeVisible();

    // Select OpenAI key, then switch provider to anthropic -> credentialId must auto-clear!
    await user.click(screen.getByRole('option', { name: /^OpenAI Prod/ }));
    expect(credSelect).toHaveTextContent('OpenAI Prod');

    const providerInput = screen.getByLabelText('Provider');
    await user.clear(providerInput);
    await user.type(providerInput, 'anthropic');

    await waitFor(() => expect(credSelect).toHaveTextContent('不读取凭据'));
    await user.click(credSelect);
    credentialList = await screen.findByRole('listbox', { name: '凭据（可选）' });
    expect(credentialList).toHaveTextContent('Anthropic Key');
    expect(credentialList).not.toHaveTextContent('OpenAI Prod');
    await user.keyboard('{Escape}');

    await user.type(screen.getByLabelText('检查上下文目录'), '/tmp/project');
    await user.click(screen.getByRole('button', { name: '检查元数据' }));
    await waitFor(() => expect(api.inspectModel).toHaveBeenCalledTimes(1));
    expect(api.inspectModel.mock.calls[0]?.[1]).not.toHaveProperty('credentialId');
  });

  it('filters RuntimeConfigDetailPage credentials and drops incompatible tagged keys on provider change', async () => {
    const user = userEvent.setup();
    api.getRuntimeConfig.mockResolvedValue({
      runtimeConfigId: 'cfg-1',
      name: '测试配置',
      description: '',
      runtimeId: rtBrewNew.runtimeId,
      revision: 1,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      archived: false,
      model: { providerId: 'openai', modelId: 'gpt-5.4' },
      credentialIds: ['c-openai'],
      missing: [],
      runnable: true
    });

    render(
      <RuntimeConfigDetailPage
        runtimeConfigId="cfg-1"
        configs={[]}
        runtimes={[rtBrewNew]}
        credentials={[credOpenAi, credAnthropic, credLegacy]}
        onBack={() => undefined}
        onOpenRuntime={() => undefined}
        onOpenConnection={() => undefined}
        onChanged={() => undefined}
        onObjectTitle={() => undefined}
      />
    );

    expect(await screen.findByText('OpenAI Prod')).toBeVisible();
    expect(screen.getByText('Legacy Unscoped')).toBeVisible();
    expect(screen.queryByText('Anthropic Key')).not.toBeInTheDocument();

    const providerInputs = screen.getAllByLabelText('Provider');
    await user.clear(providerInputs[0]!);
    await user.type(providerInputs[0]!, 'anthropic');

    await waitFor(() => expect(screen.getByText('Anthropic Key')).toBeVisible());
    expect(screen.queryByText('OpenAI Prod')).not.toBeInTheDocument();
  });
});

describe('RUX2-R1-04: Backend-isomorphic origin classification, originTier & SemVer 2.0.0 ASCII sorting', () => {
  it('classifies all extended path origins and separates .bun label from tier 2 sorting', () => {
    expect(classifyInstallationOrigin('~/Applications/Codex.app/Contents/MacOS/codex').label).toBe('桌面应用内置');
    expect(classifyInstallationOrigin('/home/linuxbrew/.linuxbrew/bin/opencode').label).toBe('Homebrew');
    expect(classifyInstallationOrigin('/tmp/fnm_multishells/999_123/bin/codex').label).toBe('Node (fnm)');
    expect(classifyInstallationOrigin('/Users/dev/.cursor/bin/cursor').label).toBe('官方安装');
    expect(classifyInstallationOrigin('/Users/dev/.cargo/bin/codex').label).toBe('官方安装');
    expect(classifyInstallationOrigin('/Users/dev/.bun/bin/opencode')).toEqual({
      code: 'official',
      label: '官方安装',
      tier: 2
    });
    expect(installationOriginTier('/Users/dev/.bun/bin/opencode')).toBe(2);
    expect(classifyInstallationOrigin('/Users/dev/bin/claude').label).toBe('用户本地命令');
    expect(classifyInstallationOrigin('/bin/opencode').label).toBe('系统环境');
  });

  it('matches backend SemVer 2.0.0 leading-zero rejection, ASCII prerelease order, and .bun tier 2 tiebreak', () => {
    const leadingZero: RuntimeInstallation = {
      ...rtBrewNew,
      runtimeId: 'a0',
      version: '1.01.0',
      executablePath: '/opt/homebrew/bin/opencode'
    };
    const validLower: RuntimeInstallation = {
      ...rtBrewNew,
      runtimeId: 'a1',
      version: '1.0.0',
      executablePath: '/opt/homebrew/bin/opencode-v1'
    };
    expect(groupRuntimesByKind([leadingZero, validLower])[0]!.preferred.runtimeId).toBe('a1');

    // ASCII prerelease: 'alpha' ('a' = 97) > 'RC' ('R' = 82) in backend compareSemver
    const preUpper: RuntimeInstallation = {
      ...rtBrewNew,
      runtimeId: 'p1',
      version: '1.0.0-RC.1'
    };
    const preLower: RuntimeInstallation = {
      ...rtBrewNew,
      runtimeId: 'p2',
      version: '1.0.0-alpha.1'
    };
    expect(groupRuntimesByKind([preUpper, preLower])[0]!.preferred.runtimeId).toBe('p2');

    // Equal version: Homebrew (tier 3) beats .bun (tier 2) even though .bun label is '官方安装'
    const bunInstall: RuntimeInstallation = {
      ...rtBrewNew,
      runtimeId: 'b1',
      version: '1.21.0',
      executablePath: '/Users/dev/.bun/bin/opencode',
      registeredAt: '2026-12-04T00:00:00.000Z'
    };
    const brewInstall: RuntimeInstallation = {
      ...rtBrewNew,
      runtimeId: 'b2',
      version: '1.21.0',
      executablePath: '/opt/homebrew/bin/opencode',
      registeredAt: '2026-12-01T00:00:00.000Z'
    };
    expect(groupRuntimesByKind([bunInstall, brewInstall])[0]!.preferred.runtimeId).toBe('b2');
  });
});

describe('RUX2-R1-07: collapsed login command path hiding', () => {
  it('hides raw executable path in login.display after checking auth until explicitly expanded while keeping clipboard copy exact', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    });
    const rawCmd = "'/Users/dev/.codex/bin/codex' auth login";
    api.nativeStatus.mockResolvedValue({
      runtimeId: codexBrew.runtimeId,
      executablePath: codexBrew.executablePath,
      executableVersion: codexBrew.version,
      checkedAt: '2026-12-04T00:00:00.000Z',
      models: [],
      auth: { providerId: 'openai', status: 'absent' },
      login: {
        executablePath: '/Users/dev/.codex/bin/codex',
        argv: ['auth', 'login'],
        display: rawCmd
      }
    });

    render(
      <RuntimeWorkspacePane
        runtime={codexBrew}
        sameKindRuntimes={[codexBrew]}
        preferredRuntimeId={codexBrew.runtimeId}
        configs={[]}
      />
    );

    await user.click(screen.getByRole('button', { name: '检查账号与配额' }));
    await user.click(screen.getByRole('tab', { name: /账号与模型/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: '复制命令' })).toBeVisible());

    // Collapsed by default: zero raw executable path in DOM text!
    expect(document.body.textContent).not.toContain('/Users/dev/.codex/bin/codex');

    // Clipboard copy still copies the exact raw command
    await user.click(screen.getByRole('button', { name: '复制命令' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(rawCmd));

    // Expanding explicitly reveals the full raw command
    await user.click(screen.getByRole('button', { name: '查看完整登录命令' }));
    expect(screen.getByText(rawCmd)).toBeVisible();
  });
});
