// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../src/App.js';
import { clearAllDrafts } from '../src/app/objectDrafts.js';
import { clearAllObjectSaves } from '../src/app/objectSave.js';
import { NewAgentDialog } from '../src/features/roles/NewAgentDialog.js';
import { RoleDetailPage } from '../src/features/roles/RoleDetailPage.js';
import { RoleSettings } from '../src/features/roles/RoleSettings.js';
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
    resources: { status: 'supported' }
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
    resources: { status: 'supported' }
  },
  registeredAt: '2026-12-04T00:00:00.000Z'
};

const agyStatus: RuntimeNativeStatus = {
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
  checkedAt: '2026-12-04T00:00:00.000Z',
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
  checkedAt: '2026-12-04T00:00:00.000Z',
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
        onOpenRuntimeConfigs={() => undefined}
      />
    );

    // Same-frame hydration from cached status: auto-selects OpenCode and shows DeepSeek model immediately
    expect(screen.getByRole('radio', { name: /OpenCode/ })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('option', { name: /DeepSeek V4\.1 Flash/ })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(api.registerRuntime).not.toHaveBeenCalled();
    expect(api.nativeStatus).not.toHaveBeenCalled();

    // Instant brand switch: Codex & Antigravity render from cache with zero POST /api/runtimes
    await user.click(screen.getByRole('radio', { name: /Codex/ }));
    expect(screen.getByRole('option', { name: /GPT 6\.2 Sol/ })).toHaveAttribute('aria-selected', 'true');
    await user.click(screen.getByRole('radio', { name: /Antigravity/ }));
    expect(screen.getByRole('option', { name: /Gemini 4 Neon/ })).toHaveAttribute('aria-selected', 'true');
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
        onOpenRuntimeConfigs={() => undefined}
      />
    );

    await user.click(screen.getByRole('radio', { name: /Pi/ }));
    await waitFor(() =>
      expect(api.registerRuntime).toHaveBeenCalledWith('/opt/homebrew/bin/pi', 'pi')
    );
    expect(onRuntimeRegistered).toHaveBeenCalledWith(discoveredPi);
  });

  it('RUX5-V2/V3: supports AI Builder dialogue with live form merge, manual overrides, stop/interrupt, runtime switch ref reset, and creating with empty instructions', async () => {
    const user = userEvent.setup();
    const onCreated = vi.fn();
    api.createRuntimeConfig.mockResolvedValue(baseConfig);
    const createdRole: RoleSummary = {
      roleId: '77777777-7777-4777-8777-777777777777',
      name: '空指令测试',
      description: '',
      instructions: '',
      revision: 1,
      archived: false,
      runtimeConfigId: baseConfig.runtimeConfigId,
      resources: [],
      runnable: true,
      missing: []
    };
    api.createRole.mockResolvedValue(createdRole);

    render(
      <NewAgentDialog
        runtimes={[opencodeRuntime, codexRuntime]}
        runtimeStatuses={{
          [opencodeRuntime.runtimeId]: ocStatus,
          [codexRuntime.runtimeId]: codexStatus
        }}
        resources={[sharedSkill]}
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

    // Clicking an inspiration prompt populates the builder composer
    await user.click(screen.getByRole('button', { name: /代码审查专家：严格排查/ }));
    const builderInput = screen.getByRole('textbox', { name: '告诉 AI 你想构建什么智能体' });
    expect(builderInput).toHaveValue('代码审查专家：严格排查回归风险、测试缺失与边界漏洞');

    // First turn returns streaming delta, then succeeded draft with filtered invalid skillId
    api.startAgentBuilderTurn.mockResolvedValueOnce({
      executionId: '88888888-8888-4888-8888-888888888801',
      sessionId: 'ses-ignored',
      state: 'preparing'
    });
    const turn1Done: AgentBuilderTurnSnapshot = {
      executionId: '88888888-8888-4888-8888-888888888801',
      sessionId: 'ses-ignored',
      state: 'succeeded',
      replyText: '已为你拟好「架构审查员」草案。',
      draftParseFailed: false,
      nativeSessionRef: { runtimeId: opencodeRuntime.runtimeId, sessionId: 'native-oc-1' },
      draft: {
        name: '架构审查员',
        description: '排查回归风险与边界漏洞',
        instructions: '## 检查列表\n- 测试覆盖',
        skillIds: [sharedSkill.resourceId]
      }
    };
    api.getAgentBuilderTurn
      .mockResolvedValueOnce({
        executionId: '88888888-8888-4888-8888-888888888801',
        sessionId: 'ses-ignored',
        state: 'running',
        replyText: '已为你拟好…',
        draftParseFailed: false
      })
      .mockResolvedValueOnce(turn1Done);

    await user.click(screen.getByRole('button', { name: '生成草稿' }));
    await waitFor(() => expect(screen.getByRole('textbox', { name: '名称' })).toHaveValue('架构审查员'));
    expect(screen.getByRole('textbox', { name: '简介（可选）' })).toHaveValue('排查回归风险与边界漏洞');
    expect(screen.getByRole('textbox', { name: '系统指令（可选）' })).toHaveValue('## 检查列表\n- 测试覆盖');
    expect(screen.getByRole('button', { name: /Release Audit/ })).toHaveAttribute('aria-pressed', 'true');

    // Switching runtime clears prior OpenCode nativeSessionRef before sending follow-up turn
    await user.click(screen.getByRole('radio', { name: /Codex/ }));
    await user.clear(screen.getByRole('textbox', { name: '名称' }));
    await user.type(screen.getByRole('textbox', { name: '名称' }), '人工微调审查员');
    await user.clear(screen.getByRole('textbox', { name: '系统指令（可选）' }));
    await user.clear(screen.getByRole('textbox', { name: '简介（可选）' }));

    // Next turn carries currentDraft cleanly and omits old OpenCode nativeSessionRef
    api.startAgentBuilderTurn.mockResolvedValueOnce({
      executionId: '88888888-8888-4888-8888-888888888802',
      sessionId: 'ses-ignored',
      state: 'preparing'
    });
    api.getAgentBuilderTurn.mockResolvedValue({
      executionId: '88888888-8888-4888-8888-888888888802',
      sessionId: 'ses-ignored',
      state: 'running',
      replyText: '补充说明中…',
      draftParseFailed: false
    });
    await user.type(builderInput, '保持极简输出');
    await user.click(screen.getByRole('button', { name: '生成草稿' }));
    expect(api.startAgentBuilderTurn).toHaveBeenLastCalledWith(
      expect.objectContaining({
        runtimeId: codexRuntime.runtimeId,
        currentDraft: expect.objectContaining({ name: '人工微调审查员' })
      })
    );
    expect(api.startAgentBuilderTurn.mock.calls[1]![0].nativeSessionRef).toBeUndefined();

    // Stop active turn via interrupt
    await user.click(screen.getByRole('button', { name: '停止生成' }));
    expect(api.interruptAgentBuilderTurn).toHaveBeenCalledWith(
      '88888888-8888-4888-8888-888888888802',
      expect.any(String)
    );

    // Even after clearing description & instructions completely, 创建并开始对话 succeeds cleanly with skill attached!
    await user.click(screen.getByRole('button', { name: '创建并开始对话' }));
    await waitFor(() =>
      expect(api.createRole).toHaveBeenCalledWith({
        name: '人工微调审查员',
        description: '',
        instructions: '',
        runtimeConfigId: baseConfig.runtimeConfigId,
        resources: [{ resourceId: sharedSkill.resourceId, revision: sharedSkill.revision }]
      })
    );
    expect(onCreated).toHaveBeenCalledWith(createdRole, expect.objectContaining({ startChat: true }));
  });

  it('RUX5-V4: flattens RoleDetailPage into 7 single-level tabs, removes capabilities-nav, maps ?view=capabilities, and gives honest Antigravity capability notices', async () => {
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
    const nav = screen.getByRole('navigation', { name: '智能体视图' });
    expect(within(nav).getByRole('button', { name: /^概览$/ })).toBeVisible();
    expect(within(nav).getByRole('button', { name: /^运行与模型$/ })).toBeVisible();
    expect(within(nav).getByRole('button', { name: /^系统指令$/ })).toBeVisible();
    expect(within(nav).getByRole('button', { name: /^Skills\s*1$/ })).toBeVisible();
    expect(within(nav).getByRole('button', { name: /^MCP\s*0$/ })).toBeVisible();
    expect(within(nav).getByRole('button', { name: /^记忆\s*0$/ })).toBeVisible();
    expect(within(nav).getByRole('button', { name: /^工作队列$/ })).toBeVisible();

    // No secondary capabilities-nav anywhere in DOM
    expect(document.querySelector('.capabilities-nav')).toBeNull();

    // ?view=capabilities mapped cleanly to Skills tab + shows honest Antigravity notice
    expect(within(nav).getByRole('button', { name: /^Skills/ })).toHaveAttribute('aria-current', 'page');
    expect(
      screen.getByText(/当前 Runtime（如 Antigravity）暂不支持工作台会话级按需 Skill 投递/)
    ).toBeVisible();

    // Switching to MCP tab shows mild credential notice while keeping MCP management controls enabled
    await user.click(within(nav).getByRole('button', { name: /^MCP/ }));
    expect(
      screen.getByText(/当前 Runtime 不支持携带环境变量或请求头凭据的会话级 MCP；无凭据的本地 stdio \/ HTTP MCP 仍可正常使用。/)
    ).toBeVisible();
    expect(screen.getByRole('button', { name: '新建 MCP' })).toBeEnabled();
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
      expect(screen.getByRole('option', { name: /DeepSeek V4\.1 Flash/ })).toBeVisible()
    );
    expect(api.registerRuntime).not.toHaveBeenCalled();
    expect(api.nativeStatus).not.toHaveBeenCalled();
  });
});
