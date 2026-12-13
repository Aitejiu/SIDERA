// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  CredentialSummary,
  RoleSummary,
  RuntimeAnalyticsSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeStatus
} from '../src/features/chat/types.js';
import {
  classifyInstallationOrigin,
  filterCredentialsForProvider,
  groupRuntimesByKind
} from '../src/features/runtimes/runtimeCatalog.js';
import { resetRuntimeHubStoreForTests } from '../src/features/runtimes/runtimeHubStore.js';

const api = vi.hoisted(() => ({
  getRuntimeAnalytics: vi.fn(),
  createCredential: vi.fn(),
  registerRuntime: vi.fn(),
  nativeStatus: vi.fn(),
  resolveRole: vi.fn(),
  createRuntimeConfig: vi.fn(),
  updateRuntimeConfig: vi.fn(),
  updateRole: vi.fn(),
  getRuntimeConfig: vi.fn(),
  listChats: vi.fn(),
  listRoles: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      getRuntimeAnalytics: api.getRuntimeAnalytics,
      createCredential: api.createCredential,
      registerRuntime: api.registerRuntime,
      nativeStatus: api.nativeStatus,
      resolveRole: api.resolveRole,
      createRuntimeConfig: api.createRuntimeConfig,
      updateRuntimeConfig: api.updateRuntimeConfig,
      updateRole: api.updateRole,
      getRuntimeConfig: api.getRuntimeConfig,
      listChats: api.listChats,
      listRoles: api.listRoles
    }
  };
});

const { RuntimesPage } = await import('../src/features/runtimes/RuntimesPage.js');
const { ConnectionsPage } = await import('../src/features/connections/ConnectionsPage.js');
const { NewAgentDialog } = await import('../src/features/roles/NewAgentDialog.js');
const { RoleSettings } = await import('../src/features/roles/RoleSettings.js');

const opencodeDesktopOld: RuntimeInstallation = {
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

const opencodeBrewNew: RuntimeInstallation = {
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

const opencodeNvmSameVer: RuntimeInstallation = {
  runtimeId: '33333333-3333-4333-8333-333333333333',
  kind: 'opencode',
  executablePath: '/Users/dev/.nvm/versions/node/v22.0.0/bin/opencode',
  version: '1.21.0',
  brand: { name: 'OpenCode', icon: null },
  capabilities: {
    execution: { status: 'supported', reasonCode: 'oar-execution', constraints: {} }
  },
  registeredAt: '2026-12-03T00:00:00.000Z'
};

const codexOfficial: RuntimeInstallation = {
  runtimeId: '44444444-4444-4444-8444-444444444444',
  kind: 'codex',
  executablePath: '/Users/dev/.codex/bin/codex',
  version: '0.175.0',
  brand: { name: 'Codex CLI', icon: null },
  capabilities: {
    execution: { status: 'supported', reasonCode: 'oar-execution', constraints: {} }
  },
  registeredAt: '2026-12-02T00:00:00.000Z'
};

const nativeOnlyUsage: RuntimeAnalyticsSummary = {
  kind: 'opencode',
  days: 30,
  scope: 'all',
  providerFilter: null,
  windowStart: '2026-11-04',
  windowEnd: '2026-12-04',
  computedAt: '2026-12-04T00:00:00.000Z',
  stale: false,
  refreshing: false,
  availableProviders: [
    { providerId: 'openai', requests: 120, totalTokens: 5_400_000, costUsd: 9.6 }
  ],
  scopeTotals: {
    all: { sessions: 12, requests: 120, totalTokens: 5_400_000, costUsd: 9.6 },
    sidera: { sessions: 0, requests: 0, totalTokens: 0, costUsd: 0 },
    local: { sessions: 12, requests: 120, totalTokens: 5_400_000, costUsd: 9.6 }
  },
  totals: {
    sessions: 12,
    requests: 120,
    succeeded: 0,
    failed: 0,
    running: 0,
    inputTokens: 4_800_000,
    uncachedInputTokens: 1_200_000,
    cacheReadTokens: 3_600_000,
    cacheWriteTokens: 0,
    outputTokens: 600_000,
    reasoningTokens: 0,
    totalTokens: 5_400_000,
    cacheHitRate: 0.75,
    costUsd: 9.6,
    baseCostUsd: 17.7,
    cacheSavingsUsd: 8.1,
    pricedRequests: 120,
    unpricedRequests: 0
  },
  series: [
    {
      date: '2026-12-02',
      sessions: 6,
      requests: 60,
      inputTokens: 2_400_000,
      cacheReadTokens: 1_800_000,
      cacheWriteTokens: 0,
      outputTokens: 300_000,
      totalTokens: 2_700_000,
      costUsd: 4.8,
      byModel: [
        {
          modelKey: 'openai/gpt-5.4',
          providerId: 'openai',
          modelId: 'gpt-5.4',
          requests: 60,
          totalTokens: 2_700_000,
          costUsd: 4.8
        }
      ]
    },
    {
      date: '2026-12-03',
      sessions: 6,
      requests: 60,
      inputTokens: 2_400_000,
      cacheReadTokens: 1_800_000,
      cacheWriteTokens: 0,
      outputTokens: 300_000,
      totalTokens: 2_700_000,
      costUsd: 4.8,
      byModel: [
        {
          modelKey: 'openai/gpt-5.4',
          providerId: 'openai',
          modelId: 'gpt-5.4',
          requests: 60,
          totalTokens: 2_700_000,
          costUsd: 4.8
        }
      ]
    }
  ],
  byModel: [
    {
      modelKey: 'openai/gpt-5.4',
      providerId: 'openai',
      modelId: 'gpt-5.4',
      runtimeKinds: ['opencode'],
      sessions: 12,
      requests: 120,
      inputTokens: 4_800_000,
      cacheReadTokens: 3_600_000,
      cacheWriteTokens: 0,
      outputTokens: 600_000,
      totalTokens: 5_400_000,
      costUsd: 9.6,
      baseCostUsd: 17.7,
      cacheSavingsUsd: 8.1,
      priced: true
    }
  ],
  byProvider: [
    {
      providerId: 'openai',
      sessions: 12,
      requests: 120,
      inputTokens: 4_800_000,
      cacheReadTokens: 3_600_000,
      cacheWriteTokens: 0,
      outputTokens: 600_000,
      totalTokens: 5_400_000,
      costUsd: 9.6
    }
  ],
  byRuntimeKind: [
    { kind: 'opencode', sessions: 12, requests: 120, totalTokens: 5_400_000, costUsd: 9.6 }
  ],
  byRole: []
};

beforeEach(() => {
  resetRuntimeHubStoreForTests();
  window.sessionStorage.clear();
  api.getRuntimeAnalytics.mockResolvedValue(nativeOnlyUsage);
  api.createCredential.mockResolvedValue({
    credentialId: 'cred-new',
    alias: 'OpenAI Key',
    usage: 'model-provider',
    providerId: 'openai',
    source: 'macos_keychain',
    status: 'active',
    version: 1,
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z'
  });
  api.resolveRole.mockResolvedValue({
    role: { roleId: 'role-1', revision: 1 },
    runtimeConfig: { runtimeConfigId: 'cfg-1', revision: 1 },
    runtimeId: opencodeDesktopOld.runtimeId,
    scopeId: 'role-1',
    settings: {
      model: { providerId: 'openai', modelId: 'gpt-5.4' },
      authSource: 'native_current',
      credentialIds: []
    },
    fieldSources: { model: 'runtime-config' },
    runnable: true,
    missing: []
  });
  api.listChats.mockResolvedValue([]);
  api.listRoles.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  resetRuntimeHubStoreForTests();
});

describe('RUX-2 pure origin classification, brand grouping & provider credential filtering', () => {
  it('classifies all installation origins into friendly Chinese labels and tiers', () => {
    expect(classifyInstallationOrigin('/Applications/Codex.app/Contents/Resources/codex')).toEqual({
      code: 'desktop_app',
      label: '桌面应用内置',
      tier: 1
    });
    expect(classifyInstallationOrigin('/opt/homebrew/bin/opencode')).toEqual({
      code: 'homebrew',
      label: 'Homebrew',
      tier: 3
    });
    expect(classifyInstallationOrigin('/Users/a/.nvm/versions/node/v24/bin/claude')).toEqual({
      code: 'nvm',
      label: 'Node (nvm)',
      tier: 2
    });
    expect(classifyInstallationOrigin('/Users/a/.fnm/node-versions/v24/bin/codex')).toEqual({
      code: 'fnm',
      label: 'Node (fnm)',
      tier: 2
    });
    expect(classifyInstallationOrigin('/Users/a/.volta/bin/codex')).toEqual({
      code: 'volta',
      label: 'Node (Volta)',
      tier: 2
    });
    expect(classifyInstallationOrigin('/Users/a/.mise/shims/opencode')).toEqual({
      code: 'version_manager',
      label: '版本管理器',
      tier: 2
    });
    expect(classifyInstallationOrigin('/Users/a/.opencode/bin/opencode')).toEqual({
      code: 'official',
      label: '官方安装',
      tier: 3
    });
    expect(classifyInstallationOrigin('/Users/a/.local/bin/dsh')).toEqual({
      code: 'user_local',
      label: '用户本地命令',
      tier: 3
    });
    expect(classifyInstallationOrigin('/usr/local/bin/claude')).toEqual({
      code: 'system',
      label: '系统环境',
      tier: 3
    });
    expect(classifyInstallationOrigin('/srv/tools/bin/opencode')).toEqual({
      code: 'custom',
      label: '自定义安装',
      tier: 3
    });
  });

  it('groups by CLI brand and resolves preferred installation identically to backend rules', () => {
    const groups = groupRuntimesByKind([
      opencodeDesktopOld,
      opencodeNvmSameVer,
      opencodeBrewNew,
      codexOfficial
    ]);
    expect(groups.map((g) => g.kind)).toEqual(['opencode', 'codex']);
    // Same highest SemVer 1.21.0: Homebrew (tier 3) beats nvm (tier 2), both beat 1.20.0 Desktop App
    expect(groups[0]!.preferred.runtimeId).toBe(opencodeBrewNew.runtimeId);
    expect(groups[0]!.installations.map((i) => i.runtimeId)).toEqual([
      opencodeBrewNew.runtimeId,
      opencodeNvmSameVer.runtimeId,
      opencodeDesktopOld.runtimeId
    ]);

    // Explicit user preference pins desktop old version to first position
    const pinned = groupRuntimesByKind(
      [opencodeDesktopOld, opencodeNvmSameVer, opencodeBrewNew],
      { opencode: opencodeDesktopOld.runtimeId }
    );
    expect(pinned[0]!.preferred.runtimeId).toBe(opencodeDesktopOld.runtimeId);
    expect(pinned[0]!.isPinnedPreferred).toBe(true);
    expect(pinned[0]!.installations[0]!.runtimeId).toBe(opencodeDesktopOld.runtimeId);
  });

  it('filters active model-provider credentials with exact provider first, unscoped second, and hides incompatible providers', () => {
    const creds: CredentialSummary[] = [
      {
        credentialId: 'c-legacy',
        alias: 'Legacy Key',
        usage: 'model-provider',
        source: 'macos_keychain',
        status: 'active',
        version: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z'
      },
      {
        credentialId: 'c-anthropic',
        alias: 'Claude API',
        usage: 'model-provider',
        providerId: 'anthropic',
        source: 'macos_keychain',
        status: 'active',
        version: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z'
      },
      {
        credentialId: 'c-openai',
        alias: 'OpenAI API',
        usage: 'model-provider',
        providerId: 'openai',
        source: 'macos_keychain',
        status: 'active',
        version: 2,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z'
      }
    ];
    const result = filterCredentialsForProvider(creds, 'openai');
    expect(result.visible.map((c) => c.credentialId)).toEqual(['c-openai', 'c-legacy']);
    expect(result.hiddenCount).toBe(1);
  });
});

describe('RUX-2 /runtimes native-only usage, zero raw paths, collapsed diagnostics & preferred switch', () => {
  it('renders real native CLI tokens even when workbench executions === 0 and reveals raw path only on expand', async () => {
    const user = userEvent.setup();
    const onSetPreferred = vi.fn().mockResolvedValue(undefined);

    const boundCfg: RuntimeConfigSummary = {
      runtimeConfigId: 'cfg-desktop-old',
      name: 'Desktop Old Config',
      description: '',
      runtimeId: opencodeDesktopOld.runtimeId,
      revision: 1,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      archived: false,
      authSource: 'native_current',
      credentialIds: [],
      missing: [],
      runnable: true
    };
    const boundRole: RoleSummary = {
      roleId: 'role-desktop-old',
      name: '桌面版助手',
      description: '',
      instructions: '',
      revision: 1,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      archived: false,
      runtimeConfigId: boundCfg.runtimeConfigId,
      resources: [],
      missing: [],
      runnable: true
    };

    render(
      <RuntimesPage
        runtimes={[opencodeDesktopOld, opencodeBrewNew]}
        runtimePreferences={{}}
        configs={[boundCfg]}
        roles={[boundRole]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onSetPreferredRuntime={onSetPreferred}
        onOpenRuntime={() => undefined}
        onChanged={() => undefined}
      />
    );

    // 1 brand row in rail with "2 个版本" badge (older version kept because active role is bound); zero raw paths
    const rail = screen.getByRole('list', { name: '已安装运行时品牌' });
    expect(within(rail).getAllByRole('button')).toHaveLength(1);
    expect(within(rail).getByText('2 个版本')).toBeVisible();
    expect(document.body.textContent).not.toContain('/opt/homebrew/bin/opencode');
    expect(document.body.textContent).not.toContain('/Applications/OpenCode.app');

    // Open OpenCode brand workspace
    await user.click(within(rail).getByRole('button', { name: /OpenCode/ }));

    // Native-only usage dashboard renders consistent sessions/requests, CostSplit USD, tokens & model breakdown (NOT empty state!)
    await waitFor(() =>
      expect(within(screen.getByLabelText('关键用量指标')).getByText('5.40M')).toBeVisible()
    );
    expect(screen.getByText('12 会话 · 120 次')).toBeVisible();
    expect(screen.getByText('75.0%')).toBeVisible();
    expect(within(screen.getByLabelText('关键用量指标')).getByText('$9.60')).toBeVisible();
    expect(screen.queryByText(/暂无用量记录/)).not.toBeInTheDocument();
    expect(screen.getByText('openai / gpt-5.4')).toBeVisible();

    // Switch to non-preferred Desktop App version and set it as preferred
    const switcher = screen.getByRole('group', { name: '同品牌已安装版本切换' });
    await user.click(within(switcher).getByRole('button', { name: /v1\.20\.0 · 桌面应用内置/ }));
    const setPrefBtn = screen.getByRole('button', { name: '设为首选版本' });
    await user.click(setPrefBtn);
    expect(onSetPreferred).toHaveBeenCalledWith('opencode', opencodeDesktopOld.runtimeId);

    // Expanding collapsed diagnostics reveals full path + copy button, never ModelInspectionCard
    await user.click(screen.getByRole('tab', { name: /诊断与能力/ }));
    expect(screen.getByText('/Applications/OpenCode.app/Contents/MacOS/opencode')).toBeVisible();
    expect(screen.getByRole('button', { name: '复制路径' })).toBeVisible();
    expect(screen.queryByPlaceholderText('/absolute/project/path')).not.toBeInTheDocument();
  });
});

describe('RUX-2 /connections Provider alignment, NewAgentDialog filtering & RoleSettings upgrade', () => {
  it('shows CLI vs API Key banner on /connections and creates provider-scoped credentials', async () => {
    const user = userEvent.setup();
    const onOpenRuntimes = vi.fn();
    const onChanged = vi.fn();
    window.history.replaceState({}, '', '/connections?view=credentials');

    render(
      <ConnectionsPage
        credentials={[
          {
            credentialId: 'cred-1',
            alias: 'OpenAI Prod',
            usage: 'model-provider',
            providerId: 'openai',
            source: 'macos_keychain',
            status: 'active',
            version: 1,
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z'
          },
          {
            credentialId: 'cred-legacy',
            alias: 'Legacy Generic',
            usage: 'model-provider',
            source: 'macos_keychain',
            status: 'active',
            version: 1,
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z'
          }
        ]}
        configs={[]}
        runtimes={[opencodeBrewNew, codexOfficial]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onChanged={onChanged}
        onOpenRuntimes={onOpenRuntimes}
      />
    );

    expect(
      screen.getByText(/本机 CLI 已在终端登录的账号无需在此重复录入/)
    ).toBeVisible();
    expect(
      screen.queryByText('本机 CLI 登录 vs 工作台 API 密钥')
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: '前往运行时' })
    ).not.toBeInTheDocument();

    expect(screen.getByText('OpenAI')).toBeVisible();
    expect(screen.getByText('通用密钥')).toBeVisible();

    // Create credential with explicit Provider
    await user.click(screen.getByRole('button', { name: '新建密钥' }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByLabelText(/^密钥别名/), 'DeepSeek Key');
    await user.click(within(dialog).getByLabelText('适用模型供应商'));
    await user.click(await screen.findByRole('option', { name: /^DeepSeek/ }));
    await user.type(within(dialog).getByLabelText(/^Secret/), 'sk-test-secret');
    await user.click(within(dialog).getByRole('button', { name: '保存密钥' }));

    await waitFor(() =>
      expect(api.createCredential).toHaveBeenCalledWith({
        alias: 'DeepSeek Key',
        secret: 'sk-test-secret',
        usage: 'model-provider',
        providerId: 'deepseek'
      })
    );
  });

  it('groups NewAgentDialog runtimes by brand without raw paths and filters credentials by providerId', async () => {
    const user = userEvent.setup();
    api.registerRuntime.mockResolvedValue(opencodeBrewNew);
    const nativeStatus: RuntimeNativeStatus = {
      runtimeId: opencodeBrewNew.runtimeId,
      executablePath: opencodeBrewNew.executablePath,
      executableVersion: opencodeBrewNew.version,
      checkedAt: '2026-12-04T00:00:00.000Z',
      nativeStore: { status: 'ready' },
      models: [{ providerId: 'openai', modelId: 'gpt-5.4' }],
      auth: { providerId: 'openai', status: 'absent' }
    };
    api.nativeStatus.mockResolvedValue(nativeStatus);

    const creds: CredentialSummary[] = [
      {
        credentialId: 'c-openai',
        alias: 'OpenAI Key',
        usage: 'model-provider',
        providerId: 'openai',
        source: 'macos_keychain',
        status: 'active',
        version: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z'
      },
      {
        credentialId: 'c-unscoped',
        alias: 'General Key',
        usage: 'model-provider',
        source: 'macos_keychain',
        status: 'active',
        version: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z'
      },
      {
        credentialId: 'c-anthropic',
        alias: 'Anthropic Key',
        usage: 'model-provider',
        providerId: 'anthropic',
        source: 'macos_keychain',
        status: 'active',
        version: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z'
      }
    ];

    render(
      <NewAgentDialog
        runtimes={[opencodeDesktopOld, opencodeBrewNew]}
        runtimePreferences={{}}
        discovery={{ observedAt: '2026-12-04T00:00:00.000Z', status: 'complete', candidates: [] }}
        discoveryLoading={false}
        discoveryError={null}
        credentials={creds}
        onClose={() => undefined}
        onCreated={() => undefined}
        onRefreshDiscovery={() => undefined}
        onRuntimeRegistered={() => undefined}
        onOpenConnections={() => undefined}
        onOpenRuntimes={() => undefined}
      />
    );

    // 1 brand card auto-selected (preferred Homebrew v1.21.0), zero raw paths in visible text
    const brandCombo = screen.getByRole('combobox', { name: '运行环境' });
    expect(brandCombo).toHaveTextContent('OpenCode');
    expect(screen.getByRole('combobox', { name: '已安装版本' })).toHaveTextContent(
      'v1.21.0'
    );
    expect(document.body.textContent).not.toContain('/opt/homebrew/bin/opencode');

    // The quick pane inspects the preferred install and exposes its model catalog
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: '默认模型' })).toHaveTextContent(
        /gpt-5\.4/i
      )
    );
    expect(screen.getByRole('tab', { name: /AI 帮我创建/ })).toBeVisible();
    // Quick create never lists stored credentials inline
    expect(document.body.textContent).not.toContain('Anthropic Key');
  });

  it('shows non-preferred version notice in RoleSettings and upgrades linked RuntimeConfig on click', async () => {
    const user = userEvent.setup();
    const role: RoleSummary = {
      roleId: 'role-1',
      name: '架构师',
      description: '负责设计',
      instructions: '',
      revision: 1,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      archived: false,
      runtimeConfigId: 'cfg-1',
      resources: [],
      missing: [],
      runnable: true
    };
    const cfg: RuntimeConfigSummary = {
      runtimeConfigId: 'cfg-1',
      name: 'OpenCode 旧版配置',
      description: '',
      runtimeId: opencodeDesktopOld.runtimeId,
      revision: 3,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      archived: false,
      authSource: 'native_current',
      credentialIds: [],
      missing: [],
      runnable: true
    };
    const clonedCfg: RuntimeConfigSummary = {
      ...cfg,
      runtimeConfigId: 'cfg-cloned-1',
      runtimeId: opencodeBrewNew.runtimeId,
      revision: 1
    };
    const updatedRole: RoleSummary = {
      ...role,
      runtimeConfigId: clonedCfg.runtimeConfigId,
      revision: 2
    };
    api.listChats.mockResolvedValue([]);
    api.listRoles.mockResolvedValue([role]);
    api.getRuntimeConfig.mockResolvedValue(cfg);
    api.createRuntimeConfig.mockResolvedValue(clonedCfg);
    api.updateRole.mockResolvedValue(updatedRole);
    const onChanged = vi.fn();
    const onConfigChanged = vi.fn();

    render(
      <RoleSettings
        role={role}
        configs={[cfg]}
        runtimes={[opencodeDesktopOld, opencodeBrewNew]}
        runtimePreferences={{}}
        credentials={[]}
        onChanged={onChanged}
        onConfigChanged={onConfigChanged}
      />
    );

    expect(
      screen.getByText(/当前绑定 v1\.20\.0（桌面应用内置），本机首选为 v1\.21\.0（Homebrew）/)
    ).toBeVisible();
    const upgradeBtn = await screen.findByRole('button', { name: '切换至首选版本' });
    await waitFor(() => expect(upgradeBtn).toBeEnabled());
    await user.click(upgradeBtn);
    await waitFor(() =>
      expect(api.createRuntimeConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimeId: opencodeBrewNew.runtimeId
        })
      )
    );
    expect(api.updateRuntimeConfig).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(api.updateRole).toHaveBeenCalledWith(role.roleId, role.revision, {
        runtimeConfigId: clonedCfg.runtimeConfigId
      })
    );
    expect(onConfigChanged).toHaveBeenCalledWith(clonedCfg);
    expect(onChanged).toHaveBeenCalledWith(updatedRole);
  });
});
