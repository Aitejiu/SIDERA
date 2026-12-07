// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../src/App.js';
import { clearAllDrafts } from '../src/app/objectDrafts.js';
import { clearAllObjectSaves } from '../src/app/objectSave.js';
import { NewAgentDialog } from '../src/features/roles/NewAgentDialog.js';
import { RoleDetailPage } from '../src/features/roles/RoleDetailPage.js';
import { RoleSettings } from '../src/features/roles/RoleSettings.js';
import { RuntimeWorkspacePane } from '../src/features/runtimes/RuntimeWorkspacePane.js';
import { ApiError } from '../src/shared/api/client.js';
import type {
  AgentBuilderTurnSnapshot,
  ResourceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeDiscoveryResult,
  RuntimeInstallation,
  RuntimeNativeStatus
} from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  listChats: vi.fn(),
  listRoles: vi.fn(),
  listRuntimeConfigs: vi.fn(),
  listRuntimesWithPreferences: vi.fn(),
  syncRuntimes: vi.fn(),
  runtimeUsage: vi.fn(),
  runtimeKindUsage: vi.fn(),
  discoverRuntimes: vi.fn(),
  listCredentials: vi.fn(),
  listResources: vi.fn(),
  getRole: vi.fn(),
  resolveRole: vi.fn(),
  registerRuntime: vi.fn(),
  nativeStatus: vi.fn(),
  getRuntimeConfig: vi.fn(),
  createRuntimeConfig: vi.fn(),
  createRole: vi.fn(),
  updateRole: vi.fn(),
  createChat: vi.fn(),
  listAllRecords: vi.fn(),
  listAllInputs: vi.fn(),
  getChatProjectContext: vi.fn(),
  listChatTerminals: vi.fn(),
  startAgentBuilderTurn: vi.fn(),
  getAgentBuilderTurn: vi.fn(),
  interruptAgentBuilderTurn: vi.fn(),
  getPreparationStatus: vi.fn()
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

const agyRuntime: RuntimeInstallation = {
  runtimeId: '11111111-1111-4111-8111-111111111111',
  kind: 'antigravity',
  executablePath: '/Applications/Antigravity.app/Contents/Resources/app/bin/antigravity',
  version: 'v1.4.0',
  brand: { name: 'Antigravity', badge: 'IDE' },
  capabilities: {
    metadata: { status: 'supported' },
    execution: { status: 'supported', reasonCode: 'oar-execution', constraints: {} },
    resources: {
      status: 'supported',
      constraints: {
        mcpServerCredentialsRefused: true,
        appendSystemPromptRefused: true
      }
    }
  },
  registeredAt: '2026-12-04T00:00:00.000Z'
};

const opencodeRuntime: RuntimeInstallation = {
  runtimeId: '22222222-2222-4222-8222-222222222222',
  kind: 'opencode',
  executablePath: '/opt/homebrew/bin/opencode',
  version: 'v2.3.2',
  brand: { name: 'OpenCode' },
  capabilities: {
    metadata: { status: 'supported' },
    execution: { status: 'supported', reasonCode: 'oar-execution', constraints: {} },
    resources: { status: 'supported', constraints: { mcpTransports: ['stdio', 'http'] } }
  },
  registeredAt: '2026-12-04T00:00:00.000Z'
};

const codexRuntime: RuntimeInstallation = {
  runtimeId: '33333333-3333-4333-8333-333333333333',
  kind: 'codex',
  executablePath: '/opt/homebrew/bin/codex',
  version: 'v0.170.0',
  brand: { name: 'Codex' },
  capabilities: {
    metadata: { status: 'supported' },
    execution: {
      status: 'supported',
      reasonCode: 'oar-execution',
      constraints: { builderReadOnly: true }
    },
    resources: { status: 'supported', constraints: { mcpTransports: ['stdio', 'http'] } }
  },
  registeredAt: '2026-12-04T00:00:00.000Z'
};

const claudeRuntime: RuntimeInstallation = {
  runtimeId: '33333333-3333-4333-8333-333333333334',
  kind: 'claude',
  executablePath: '/opt/homebrew/bin/claude',
  version: 'v2.1.322',
  brand: { name: 'Claude Code' },
  capabilities: {
    metadata: { status: 'supported' },
    execution: {
      status: 'supported',
      reasonCode: 'oar-execution',
      constraints: { builderReadOnly: true }
    },
    resources: { status: 'supported', constraints: { mcpTransports: ['stdio', 'http'] } }
  },
  registeredAt: '2026-12-04T00:00:00.000Z'
};

const freshCheckedAt = () => new Date().toISOString();

const agyStatus: RuntimeNativeStatus = {
  runtimeId: agyRuntime.runtimeId,
  executablePath: agyRuntime.executablePath,
  executableVersion: agyRuntime.version,
  checkedAt: freshCheckedAt(),
  nativeStore: { status: 'ready' },
  models: [
    {
      providerId: 'google',
      modelId: 'gemini-4-neon',
      displayName: 'Gemini 4 Neon',
      isDefault: true,
      efforts: ['low', 'high', 'xhigh'],
      defaultEffort: 'high'
    }
  ],
  auth: { providerId: 'google', status: 'present', reasonCode: 'native_account_present' }
};

const ocStatus: RuntimeNativeStatus = {
  runtimeId: opencodeRuntime.runtimeId,
  executablePath: opencodeRuntime.executablePath,
  executableVersion: opencodeRuntime.version,
  checkedAt: freshCheckedAt(),
  nativeStore: { status: 'ready' },
  models: [
    {
      providerId: 'opencode-go',
      modelId: 'deepseek-v4.1-flash',
      displayName: 'DeepSeek V4.1 Flash',
      isDefault: true
    }
  ],
  auth: { providerId: 'opencode-go', status: 'present', reasonCode: 'native_connection_present' }
};

const codexStatus: RuntimeNativeStatus = {
  runtimeId: codexRuntime.runtimeId,
  executablePath: codexRuntime.executablePath,
  executableVersion: codexRuntime.version,
  checkedAt: freshCheckedAt(),
  nativeStore: { status: 'ready' },
  models: [
    {
      providerId: 'openai',
      modelId: 'gpt-6.2-sol',
      displayName: 'GPT 6.2 Sol',
      isDefault: true,
      efforts: ['medium', 'xhigh'],
      defaultEffort: 'medium'
    }
  ],
  auth: { providerId: 'openai', status: 'present', reasonCode: 'native_account_present' }
};

const claudeStatus: RuntimeNativeStatus = {
  runtimeId: claudeRuntime.runtimeId,
  executablePath: claudeRuntime.executablePath,
  executableVersion: claudeRuntime.version,
  checkedAt: freshCheckedAt(),
  nativeStore: { status: 'ready' },
  models: [
    {
      providerId: 'anthropic',
      modelId: 'claude-sonnet-4-6',
      displayName: 'Claude Sonnet 4.6',
      isDefault: true,
      efforts: ['medium', 'high']
    }
  ],
  auth: { providerId: 'anthropic', status: 'present', reasonCode: 'native_account_present' }
};

const sharedSkill: ResourceSummary = {
  resourceId: '44444444-4444-4444-8444-444444444444',
  kind: 'skill',
  name: 'Release Audit',
  description: 'Verify build artifacts',
  revision: 2,
  archived: false,
  ownership: { kind: 'shared' },
  runnable: true,
  missing: []
};

const baseConfig: RuntimeConfigSummary = {
  runtimeConfigId: '55555555-5555-4555-8555-555555555555',
  name: 'Studio Config',
  description: '',
  revision: 1,
  archived: false,
  runtimeId: opencodeRuntime.runtimeId,
  model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
  credentialIds: [],
  authSource: 'native_current',
  runnable: true,
  missing: []
};

const emptyDiscovery: RuntimeDiscoveryResult = {
  observedAt: '2026-12-04T00:00:00.000Z',
  status: 'complete',
  candidates: []
};

beforeEach(() => {
  vi.clearAllMocks();
  clearAllDrafts();
  clearAllObjectSaves();
  window.history.replaceState({}, '', '/roles');
  Element.prototype.scrollIntoView = vi.fn();

  api.listChats.mockResolvedValue([]);
  api.listRoles.mockResolvedValue([]);
  api.listRuntimeConfigs.mockResolvedValue([]);
  api.listRuntimesWithPreferences.mockResolvedValue({
    installations: [opencodeRuntime, codexRuntime, agyRuntime],
    preferences: {}
  });
  api.discoverRuntimes.mockResolvedValue(emptyDiscovery);
  api.listCredentials.mockResolvedValue([]);
  api.listResources.mockResolvedValue([sharedSkill]);
  api.resolveRole.mockResolvedValue({
    runnable: true,
    missing: [],
    fieldSources: {
      model: 'runtime_config',
      thinking: 'unset',
      runtimeConfig: 'role'
    },
    settings: {
      roleRevision: 1,
      authSource: 'native_current',
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
      instructions: [],
      skills: [],
      mcp: []
    }
  });
  api.listAllInputs.mockResolvedValue([]);
  api.listAllRecords.mockResolvedValue({ records: [], nextSequence: 0, hasMore: false });
  api.listChatTerminals.mockResolvedValue([]);
  api.getPreparationStatus.mockResolvedValue({
    status: 'not_prepared',
    checkedAt: '2026-12-04T00:00:00.000Z'
  });
  api.nativeStatus.mockImplementation(async (runtimeId: string) => {
    if (runtimeId === agyRuntime.runtimeId) return agyStatus;
    if (runtimeId === codexRuntime.runtimeId) return codexStatus;
    return ocStatus;
  });
});

afterEach(() => {
  cleanup();
  clearAllDrafts();
  clearAllObjectSaves();
});

describe('RUX-5 Agent Studio', () => {
  it('RUX5-V1: renders cached runtimes immediately with zero POST /api/runtimes and switches brands synchronously; discovery candidate still registers once', async () => {
    const user = userEvent.setup();
    const cachedStatuses: Record<string, RuntimeNativeStatus> = {
      [opencodeRuntime.runtimeId]: ocStatus,
      [codexRuntime.runtimeId]: codexStatus,
      [agyRuntime.runtimeId]: agyStatus
    };

    render(
      <NewAgentDialog
        runtimes={[opencodeRuntime, codexRuntime, agyRuntime]}
        runtimeStatuses={cachedStatuses}
        resources={[sharedSkill]}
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
      />
    );

    // Same-frame hydration from cached status: auto-selects OpenCode and shows DeepSeek model immediately
    expect(screen.getByRole('combobox', { name: '运行环境' })).toHaveTextContent('OpenCode');
    expect(screen.getByRole('combobox', { name: '默认模型' })).toHaveTextContent(
      'DeepSeek V4.1 Flash'
    );
    expect(api.registerRuntime).not.toHaveBeenCalled();
    expect(api.nativeStatus).not.toHaveBeenCalled();

    // Instant brand switch: Codex & Antigravity render from cache with zero POST /api/runtimes
    await user.click(screen.getByRole('combobox', { name: '运行环境' }));
    await user.click(await screen.findByRole('option', { name: /Codex/ }));
    expect(screen.getByRole('combobox', { name: '默认模型' })).toHaveTextContent(
      'GPT 6.2 Sol'
    );
    await user.click(screen.getByRole('combobox', { name: '运行环境' }));
    await user.click(await screen.findByRole('option', { name: /Antigravity/ }));
    expect(screen.getByRole('combobox', { name: '默认模型' })).toHaveTextContent(
      'Gemini 4 Neon'
    );
    expect(api.registerRuntime).not.toHaveBeenCalled();
    expect(api.nativeStatus).not.toHaveBeenCalled();

    // Explicit recheck passes { refresh: true }
    await user.click(screen.getByRole('button', { name: '重新检查' }));
    await waitFor(() =>
      expect(api.nativeStatus).toHaveBeenCalledWith(agyRuntime.runtimeId, undefined, {
        refresh: true
      })
    );
  });

  it('RUX5-V1b: registers passive discovery candidate when clicked while leaving registered installs untouched', async () => {
    const user = userEvent.setup();
    const discoveredPi: RuntimeInstallation = {
      runtimeId: '66666666-6666-4666-8666-666666666666',
      kind: 'pi',
      executablePath: '/opt/homebrew/bin/pi',
      version: 'v1.6.0',
      capabilities: { metadata: { status: 'supported' } },
      registeredAt: '2026-12-04T00:00:00.000Z'
    };
    api.registerRuntime.mockResolvedValueOnce(discoveredPi);
    api.nativeStatus.mockResolvedValueOnce({
      runtimeId: discoveredPi.runtimeId,
      executablePath: discoveredPi.executablePath,
      executableVersion: discoveredPi.version,
      checkedAt: '2026-12-04T00:00:00.000Z',
      nativeStore: { status: 'ready' },
      models: [{ providerId: 'openai', modelId: 'gpt-5', isDefault: true }],
      auth: { providerId: 'openai', status: 'present' }
    });
    const onRuntimeRegistered = vi.fn();

    render(
      <NewAgentDialog
        runtimes={[opencodeRuntime]}
        runtimeStatuses={{ [opencodeRuntime.runtimeId]: ocStatus }}
        discovery={{
          observedAt: '2026-12-04T00:00:00.000Z',
          status: 'complete',
          candidates: [
            {
              kind: 'pi',
              executablePath: '/opt/homebrew/bin/pi',
              observedPath: '/opt/homebrew/bin/pi',
              source: 'path',
              version: 'v1.6.0',
              adapter: { status: 'available', reasonCode: 'pi_adapter' }
            }
          ]
        }}
        discoveryLoading={false}
        discoveryError={null}
        credentials={[]}
        onClose={() => undefined}
        onCreated={() => undefined}
        onRefreshDiscovery={() => undefined}
        onRuntimeRegistered={onRuntimeRegistered}
        onOpenConnections={() => undefined}
        onOpenRuntimes={() => undefined}
      />
    );

    await user.click(screen.getByRole('combobox', { name: '运行环境' }));
    await user.click(await screen.findByRole('option', { name: /Pi/ }));
    await waitFor(() =>
      expect(api.registerRuntime).toHaveBeenCalledWith('/opt/homebrew/bin/pi', 'pi')
    );
    expect(onRuntimeRegistered).toHaveBeenCalledWith(discoveredPi);
  });

  it('RUX5-V4: renders the four intent tabs, maps ?view=capabilities to Skills and gives honest Antigravity notices', async () => {
    const user = userEvent.setup();
    const agyConfig: RuntimeConfigSummary = {
      ...baseConfig,
      runtimeConfigId: '99999999-9999-4999-8999-999999999991',
      runtimeId: agyRuntime.runtimeId,
      model: { providerId: 'google', modelId: 'gemini-4-neon' }
    };
    const agyRole: RoleSummary = {
      roleId: '99999999-9999-4999-8999-999999999992',
      name: 'Antigravity 助手',
      description: '',
      instructions: '',
      revision: 1,
      archived: false,
      runtimeConfigId: agyConfig.runtimeConfigId,
      resources: [{ resourceId: sharedSkill.resourceId, revision: sharedSkill.revision }],
      runnable: true,
      missing: []
    };
    api.getRole.mockResolvedValue(agyRole);
    window.history.replaceState({}, '', `/roles/${agyRole.roleId}?view=capabilities`);

    render(
      <RoleDetailPage
        roleId={agyRole.roleId}
        configs={[agyConfig]}
        roles={[agyRole]}
        runtimes={[agyRuntime]}
        credentials={[]}
        resources={[sharedSkill]}
        resourcesError={null}
        chats={[]}
        onBack={() => undefined}
        onOpenChat={() => undefined}
        onChatWithRole={() => undefined}
        onRoleChanged={() => undefined}
        onObjectTitle={() => undefined}
      />
    );

    await screen.findByRole('heading', { name: 'Antigravity 助手' });
    const nav = screen.getByRole('tablist', { name: '智能体配置' });
    expect(within(nav).getByRole('tab', { name: /^通用与模型/ })).toBeVisible();
    expect(within(nav).getByRole('tab', { name: /^角色指令/ })).toBeVisible();
    expect(within(nav).getByRole('tab', { name: /^技能/ })).toBeVisible();
    expect(within(nav).getByRole('tab', { name: /^MCP 服务/ })).toBeVisible();
    expect(within(nav).queryByRole('tab', { name: /记忆/ })).not.toBeInTheDocument();
    expect(within(nav).queryByRole('tab', { name: /工作队列/ })).not.toBeInTheDocument();

    // ?view=capabilities mapped cleanly to Skills tab + honest append-prompt refusal
    expect(within(nav).getByRole('tab', { name: /^技能/ })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(
      screen.getByText(/当前运行环境不允许追加系统提示词/)
    ).toBeVisible();
    expect(
      screen.getByRole('switch', { name: /技能 Release Audit/ })
    ).toBeDisabled();

    // Switching to MCP tab keeps MCP management controls enabled
    await user.click(within(nav).getByRole('tab', { name: /^MCP 服务/ }));
    expect(screen.getByRole('button', { name: '添加 MCP 服务' })).toBeEnabled();
  });

  it('RUX5-V5: RoleSettings hydrates immediately from global runtimeStatuses cache and refreshes with { refresh: true }', async () => {
    const user = userEvent.setup();
    const role: RoleSummary = {
      roleId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      name: '切模型角色',
      description: '',
      instructions: '',
      revision: 1,
      archived: false,
      runtimeConfigId: baseConfig.runtimeConfigId,
      resources: [],
      runnable: true,
      missing: []
    };
    const onRuntimeStatusUpdated = vi.fn();

    render(
      <RoleSettings
        role={role}
        roles={[role]}
        configs={[baseConfig]}
        runtimes={[opencodeRuntime, codexRuntime]}
        runtimeStatuses={{
          [opencodeRuntime.runtimeId]: ocStatus,
          [codexRuntime.runtimeId]: codexStatus
        }}
        onRuntimeStatusUpdated={onRuntimeStatusUpdated}
        credentials={[]}
        onChanged={() => undefined}
      />
    );

    // Instant hydration with zero nativeStatus HTTP call when provider matches cache
    expect(screen.getByRole('option', { name: /DeepSeek V4\.1 Flash/ })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(api.nativeStatus).not.toHaveBeenCalled();

    // Brand switch uses cache synchronously
    await user.click(screen.getByRole('radio', { name: /Codex/ }));
    expect(screen.getByRole('option', { name: /GPT 6\.2 Sol/ })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(api.nativeStatus).not.toHaveBeenCalled();

    // Clicking 刷新模型目录 explicitly passes { refresh: true }
    await user.click(screen.getByRole('button', { name: '刷新模型目录' }));
    await waitFor(() =>
      expect(api.nativeStatus).toHaveBeenCalledWith(codexRuntime.runtimeId, 'openai', {
        refresh: true
      })
    );
  });

  it('RUX5-V1 App shell silent prefetch populates runtimeStatuses for NewAgentDialog without duplicate registerRuntime', async () => {
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() =>
      expect(api.nativeStatus).toHaveBeenCalledWith(opencodeRuntime.runtimeId)
    );
    api.nativeStatus.mockClear();

    const newAgentButtons = await screen.findAllByRole('button', { name: '新建智能体' });
    await user.click(newAgentButtons[0]!);
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: '默认模型' })).toHaveTextContent(
        'DeepSeek V4.1 Flash'
      )
    );
    expect(api.registerRuntime).not.toHaveBeenCalled();
    expect(api.nativeStatus).not.toHaveBeenCalled();
  });

  it('RUX5-R1-04: RuntimeWorkspacePane explicit check refreshes with refresh=true, syncs App runtimeStatuses, and evicts mismatched path/version + refreshes on syncRuntimes', async () => {
    const user = userEvent.setup();
    const onRuntimeStatusUpdated = vi.fn();
    const emptyUsage = {
      contractVersion: 'v1',
      runtimeId: codexRuntime.runtimeId,
      days: 30,
      windowStart: freshCheckedAt(),
      windowEnd: freshCheckedAt(),
      activeExecutions: 0,
      totals: {
        executions: 0,
        succeeded: 0,
        failed: 0,
        interrupted: 0,
        running: 0,
        successRate: null,
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
        cacheHitRate: null
      },
      daily: [],
      byScope: [],
      byModel: [],
      linkedRoles: []
    };
    api.runtimeUsage.mockResolvedValue(emptyUsage);
    api.runtimeKindUsage.mockResolvedValue({ ...emptyUsage, kind: 'codex' });

    // 1. Direct RuntimeWorkspacePane test passes { refresh: true } & notifies parent
    const pane = render(
      <RuntimeWorkspacePane
        runtime={codexRuntime}
        configs={[]}
        onRuntimeStatusUpdated={onRuntimeStatusUpdated}
      />
    );
    await user.click(screen.getByRole('button', { name: '检查账号与配额' }));
    await waitFor(() =>
      expect(api.nativeStatus).toHaveBeenCalledWith(codexRuntime.runtimeId, undefined, {
        refresh: true
      })
    );
    expect(onRuntimeStatusUpdated).toHaveBeenCalledWith(codexStatus);
    pane.unmount();

    // 2. Direct NewAgentDialog ignores mismatched executableVersion in runtimeStatuses prop
    api.nativeStatus.mockClear();
    const wrongVersionOc: RuntimeNativeStatus = { ...ocStatus, executableVersion: 'v9.9.9' };
    api.nativeStatus.mockResolvedValueOnce(ocStatus);
    const mismatchDialog = render(
      <NewAgentDialog
        runtimes={[opencodeRuntime]}
        runtimeStatuses={{ [opencodeRuntime.runtimeId]: wrongVersionOc }}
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
      />
    );
    await waitFor(() =>
      expect(api.nativeStatus).toHaveBeenCalledWith(opencodeRuntime.runtimeId, undefined, {
        refresh: true
      })
    );
    mismatchDialog.unmount();

    // 3. App shell syncs explicit check from RuntimeWorkspacePane into App runtimeStatuses & refreshes after syncRuntimes
    api.nativeStatus.mockClear();
    const codexLoggedOut: RuntimeNativeStatus = {
      ...codexStatus,
      auth: { providerId: 'openai', status: 'absent', reasonCode: 'no_native_account' }
    };
    let codexNowLoggedIn = false;
    api.nativeStatus.mockImplementation(async (id: string, _p?: string, opts?: { refresh?: boolean }) => {
      if (id === codexRuntime.runtimeId) {
        if (opts?.refresh === true) codexNowLoggedIn = true;
        return codexNowLoggedIn ? { ...codexStatus, checkedAt: freshCheckedAt() } : codexLoggedOut;
      }
      if (id === agyRuntime.runtimeId) return agyStatus;
      return ocStatus;
    });
    api.listRuntimesWithPreferences.mockResolvedValue({
      installations: [codexRuntime, opencodeRuntime],
      preferences: {}
    });
    api.syncRuntimes.mockResolvedValue({
      installations: [codexRuntime, opencodeRuntime],
      preferences: {},
      discoveryStatus: 'complete',
      warnings: [],
      syncedAt: freshCheckedAt()
    });

    window.history.replaceState({}, '', '/runtimes');
    render(<App />);
    await waitFor(() =>
      expect(api.nativeStatus).toHaveBeenCalledWith(codexRuntime.runtimeId)
    );
    expect(api.nativeStatus).toHaveBeenCalledWith(opencodeRuntime.runtimeId);

    // Select Codex in runtimes rail, click explicit check -> passes { refresh: true } & updates App cache to present
    const rail = await screen.findByRole('list', { name: '已安装运行时品牌' });
    await user.click(within(rail).getByRole('button', { name: /Codex/ }));
    await user.click(screen.getByRole('button', { name: '检查账号与配额' }));
    await waitFor(() =>
      expect(api.nativeStatus).toHaveBeenCalledWith(codexRuntime.runtimeId, undefined, {
        refresh: true
      })
    );

    // Navigate to Agents -> NewAgentDialog -> switching to Codex consumes synced App cache with zero new nativeStatus calls!
    api.nativeStatus.mockClear();
    await user.click(screen.getByRole('button', { name: '智能体' }));
    const openCreateButtons = await screen.findAllByRole('button', { name: '新建智能体' });
    await user.click(openCreateButtons[0]!);
    await user.click(screen.getByRole('combobox', { name: '运行环境' }));
    await user.click(await screen.findByRole('option', { name: /Codex/ }));
    expect(screen.getAllByTitle('已登录').length).toBeGreaterThan(0);
    expect(api.nativeStatus).not.toHaveBeenCalled();

    // Navigate back to Runtimes & click 同步本机运行时 -> triggers background { refresh: true }
    // Even if returned status has an almost-expired checkedAt (299.85s old), App schedules automatic stale-while-revalidate!
    const nearExpiryCodex: RuntimeNativeStatus = {
      ...codexStatus,
      checkedAt: new Date(Date.now() - 299_850).toISOString()
    };
    const revalidatedCodex: RuntimeNativeStatus = {
      ...codexStatus,
      checkedAt: new Date(Date.now() + 1_000).toISOString()
    };
    let syncRefreshCalls = 0;
    api.nativeStatus.mockImplementation(async (id: string, _p?: string, opts?: { refresh?: boolean }) => {
      if (id === codexRuntime.runtimeId && opts?.refresh === true) {
        syncRefreshCalls += 1;
        return syncRefreshCalls === 1 ? nearExpiryCodex : revalidatedCodex;
      }
      return id === codexRuntime.runtimeId ? codexStatus : ocStatus;
    });

    await user.click(screen.getByRole('button', { name: '运行时' }));
    api.nativeStatus.mockClear();
    await user.click(screen.getByRole('button', { name: '同步本机运行时' }));
    await waitFor(() =>
      expect(api.nativeStatus).toHaveBeenCalledWith(codexRuntime.runtimeId, undefined, {
        refresh: true
      })
    );
    // Automatic TTL expiry background refresh fires within ~250ms
    await waitFor(() => expect(syncRefreshCalls).toBeGreaterThanOrEqual(2), { timeout: 2_000 });
  });

});
