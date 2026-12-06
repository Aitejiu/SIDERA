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
        runtimes={[opencodeRuntime, claudeRuntime, codexRuntime]}
        runtimeStatuses={{
          [opencodeRuntime.runtimeId]: ocStatus,
          [claudeRuntime.runtimeId]: claudeStatus,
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

    // Synchronous 0ms DOM commit via flushSync on cached brand click (before any await or rAF)
    fireEvent.click(screen.getByRole('radio', { name: /Codex/ }));
    expect(screen.getByRole('option', { name: /GPT 6\.2 Sol/ })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    fireEvent.click(screen.getByRole('radio', { name: /OpenCode/ }));
    expect(screen.getByRole('option', { name: /DeepSeek V4\.1 Flash/ })).toHaveAttribute(
      'aria-selected',
      'true'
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
      nativeSessionRef: { runtimeId: codexRuntime.runtimeId, sessionId: 'native-codex-1' },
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
        draft: null,
        draftParseFailed: false
      })
      .mockResolvedValueOnce(turn1Done);

    // OpenCode target borrows ready Codex read-only carrier ahead of Claude with honest copy
    expect(
      screen.getByText(
        /空白隔离目录 · Codex 只读沙箱（已禁用宿主继承 MCP 与写入修改） · 生成配置将绑定至 OpenCode/
      )
    ).toBeVisible();

    await user.click(screen.getByRole('button', { name: '生成草稿' }));
    expect(api.startAgentBuilderTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeId: codexRuntime.runtimeId,
        targetRuntime: {
          kind: 'opencode',
          displayName: 'OpenCode',
          modelId: 'deepseek-v4.1-flash',
          supportsSkills: true
        }
      })
    );
    await waitFor(() => expect(screen.getByRole('textbox', { name: '名称' })).toHaveValue('架构审查员'));
    expect(screen.getByRole('textbox', { name: '简介（可选）' })).toHaveValue('排查回归风险与边界漏洞');
    expect(screen.getByRole('textbox', { name: '系统指令（可选）' })).toHaveValue('## 检查列表\n- 测试覆盖');
    expect(screen.getByRole('button', { name: /Release Audit/ })).toHaveAttribute('aria-pressed', 'true');

    // Switching target runtime to Claude Code keeps the explicit Codex carrier by default;
    // the 生成助手 selector can switch to Claude direct.
    await user.click(screen.getByRole('radio', { name: /Claude Code/ }));
    expect(
      screen.getByText(
        /空白隔离目录 · Codex 只读沙箱（已禁用宿主继承 MCP 与写入修改） · 生成配置将绑定至 Claude Code/
      )
    ).toBeVisible();
    await user.selectOptions(
      screen.getByRole('combobox', { name: '生成助手' }),
      claudeRuntime.runtimeId
    );
    expect(
      screen.getByText(
        /^空白隔离目录 · Claude Plan 受限模式（已禁用读写、命令与宿主配置） · 生成配置将绑定至 Claude Code$/
      )
    ).toBeVisible();
    await user.clear(screen.getByRole('textbox', { name: '名称' }));
    await user.type(screen.getByRole('textbox', { name: '名称' }), '人工微调审查员');
    await user.clear(screen.getByRole('textbox', { name: '系统指令（可选）' }));
    await user.clear(screen.getByRole('textbox', { name: '简介（可选）' }));

    // Next turn carries full 4-key currentDraft cleanly (with empty description & instructions)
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
      draft: null,
      draftParseFailed: false
    });
    await user.type(builderInput, '保持极简输出');
    await user.click(screen.getByRole('button', { name: '生成草稿' }));
    expect(api.startAgentBuilderTurn).toHaveBeenLastCalledWith(
      expect.objectContaining({
        runtimeId: claudeRuntime.runtimeId,
        currentDraft: {
          name: '人工微调审查员',
          description: '',
          instructions: '',
          skillIds: [sharedSkill.resourceId]
        },
        targetRuntime: {
          kind: 'claude',
          displayName: 'Claude Code',
          modelId: 'claude-sonnet-4-6',
          supportsSkills: true
        }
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

  it('RUX5-R1-01/05/06: handles missing read-only carrier, Claude carrier hint + Antigravity incompatible skill block, and polling retry/stop recovery', async () => {
    const user = userEvent.setup();

    // 1. With no ready Codex or Claude carrier, Builder inputs are disabled with honest read-only carrier notice while manual creation stays enabled
    const firstRender = render(
      <NewAgentDialog
        runtimes={[opencodeRuntime, codexRuntime, agyRuntime]}
        runtimeStatuses={{
          [opencodeRuntime.runtimeId]: ocStatus,
          [codexRuntime.runtimeId]: {
            ...codexStatus,
            auth: { providerId: 'openai', status: 'absent', reasonCode: 'auth_absent' }
          },
          [agyRuntime.runtimeId]: agyStatus
        }}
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
    expect(
      screen.getByText(
        /AI 草稿生成需要本机已登录的 Codex CLI 或 Claude Code 提供只读\/Plan 受限并隔离宿主配置的执行环境/
      )
    ).toBeVisible();
    expect(screen.getByRole('textbox', { name: '告诉 AI 你想构建什么智能体' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '生成草稿' })).toBeDisabled();

    // Select a shared skill while OpenCode is active, then switch to Antigravity -> retained & blocked!
    await user.click(screen.getByRole('button', { name: /Release Audit/ }));
    await user.type(screen.getByRole('textbox', { name: '名称' }), 'AGY 受阻测试');
    await user.click(screen.getByRole('radio', { name: /Antigravity/ }));
    expect(
      screen.getByText(/当前所选 Runtime（Antigravity）不支持按需 Skill 投递；请先清空已选的 1 个 Skill/)
    ).toBeVisible();
    expect(screen.getByRole('button', { name: '创建并开始对话' })).toBeDisabled();
    expect(api.createRole).not.toHaveBeenCalled();

    // Clicking 移除已选 Skills clears selection and unblocks submit
    await user.click(screen.getByRole('button', { name: '移除已选 Skills' }));
    expect(screen.getByRole('button', { name: '创建并开始对话' })).toBeEnabled();
    firstRender.unmount();
    clearAllDrafts();

    // 2. Claude borrowed carrier for Antigravity + transient polling error retry & stop recovery
    render(
      <NewAgentDialog
        runtimes={[agyRuntime, claudeRuntime]}
        runtimeStatuses={{
          [agyRuntime.runtimeId]: agyStatus,
          [claudeRuntime.runtimeId]: claudeStatus
        }}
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
    await user.click(screen.getByRole('radio', { name: /Antigravity/ }));
    expect(
      screen.getByText(
        /空白隔离目录 · Claude Plan 受限模式（已禁用读写、命令与宿主配置） · 生成配置将绑定至 Antigravity/
      )
    ).toBeVisible();

    api.startAgentBuilderTurn.mockResolvedValueOnce({
      executionId: '88888888-8888-4888-8888-888888888899',
      sessionId: 'ses-99',
      state: 'preparing'
    });
    api.getAgentBuilderTurn
      .mockRejectedValueOnce(new Error('502 Bad Gateway'))
      .mockResolvedValueOnce({
        executionId: '88888888-8888-4888-8888-888888888899',
        sessionId: 'ses-99',
        state: 'succeeded',
        replyText: '恢复观察并完成',
        draftParseFailed: false,
        draft: {
          name: '恢复后的 AGY',
          description: '通过恢复观察填入',
          instructions: '按规则运行',
          skillIds: []
        }
      });

    await user.type(
      screen.getByRole('textbox', { name: '告诉 AI 你想构建什么智能体' }),
      '帮我创建 Antigravity 审查助手'
    );
    await user.click(screen.getByRole('button', { name: '生成草稿' }));

    expect(api.startAgentBuilderTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeId: claudeRuntime.runtimeId,
        targetRuntime: {
          kind: 'antigravity',
          displayName: 'Antigravity',
          modelId: 'gemini-4-neon',
          supportsSkills: false
        }
      })
    );

    // Transient poll failure keeps executionId & exposes both 重试继续观察 + 停止生成
    await waitFor(() => expect(screen.getByText(/观察生成状态暂时中断：502 Bad Gateway/)).toBeVisible());
    expect(screen.getByRole('button', { name: '重试继续观察' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '停止生成' })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: '重试继续观察' }));
    await waitFor(() => expect(screen.getByRole('textbox', { name: '名称' })).toHaveValue('恢复后的 AGY'));

    // 404 builder_turn_not_found DOES clear builderActiveTurn cleanly
    api.startAgentBuilderTurn.mockResolvedValueOnce({
      executionId: '88888888-8888-4888-8888-888888888898',
      sessionId: 'ses-98',
      state: 'preparing'
    });
    api.getAgentBuilderTurn.mockRejectedValueOnce(
      new ApiError(404, 'builder_turn_not_found', 'missing turn')
    );
    await user.type(
      screen.getByRole('textbox', { name: '告诉 AI 你想构建什么智能体' }),
      '触发 404 清理'
    );
    await user.click(screen.getByRole('button', { name: '生成草稿' }));
    await waitFor(() =>
      expect(screen.getAllByRole('alert').some((el) => el.textContent?.includes('missing turn'))).toBe(true)
    );
    expect(screen.queryByRole('button', { name: '重试继续观察' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '生成草稿' })).toBeInTheDocument();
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
        onOpenRuntimeConfigs={() => undefined}
      />
    );
    await waitFor(() =>
      expect(api.nativeStatus).toHaveBeenCalledWith(opencodeRuntime.runtimeId, undefined)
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
    await user.click(await screen.findByRole('radio', { name: /Codex/ }));
    expect(screen.getByText('可用')).toBeVisible();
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

  it('RUX5-R2-04/05/06: updates open forms from App.runtimeStatuses preserving user selections, retains incompatible skills on Builder merge, and handles unknown/404/retry/stop independently', async () => {
    const user = userEvent.setup();

    // 1. RUX5-R2-04 (NewAgentDialog): open dialog reacts to fresher App.runtimeStatuses without losing chosen non-default model/effort
    const codexLoggedOutMultiModel: RuntimeNativeStatus = {
      ...codexStatus,
      checkedAt: '2026-12-04T00:00:00.000Z',
      auth: { providerId: 'openai', status: 'absent', reasonCode: 'no_native_account' },
      models: [
        ...codexStatus.models,
        {
          providerId: 'openai',
          modelId: 'gpt-6.2-custom',
          displayName: 'GPT 6.2 Custom',
          efforts: ['low', 'xhigh'],
          defaultEffort: 'low'
        }
      ]
    };
    const codexLoggedInSameModels: RuntimeNativeStatus = {
      ...codexLoggedOutMultiModel,
      checkedAt: '2026-12-04T00:05:00.000Z',
      auth: { providerId: 'openai', status: 'present', reasonCode: 'native_account_present' }
    };
    const dialogView = render(
      <NewAgentDialog
        runtimes={[codexRuntime, claudeRuntime, opencodeRuntime, agyRuntime]}
        runtimeStatuses={{
          [codexRuntime.runtimeId]: codexLoggedOutMultiModel,
          [claudeRuntime.runtimeId]: claudeStatus,
          [opencodeRuntime.runtimeId]: ocStatus,
          [agyRuntime.runtimeId]: agyStatus
        }}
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
    await user.click(screen.getByRole('radio', { name: /Codex/ }));
    await user.click(screen.getByRole('option', { name: /GPT 6\.2 Custom/ }));
    await user.click(screen.getByRole('radio', { name: /xhigh/i }));
    expect(screen.getByText(/未检测到本机登录/)).toBeVisible();

    dialogView.rerender(
      <NewAgentDialog
        runtimes={[codexRuntime, claudeRuntime, opencodeRuntime, agyRuntime]}
        runtimeStatuses={{
          [codexRuntime.runtimeId]: codexLoggedInSameModels,
          [claudeRuntime.runtimeId]: claudeStatus,
          [opencodeRuntime.runtimeId]: ocStatus,
          [agyRuntime.runtimeId]: agyStatus
        }}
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
    await waitFor(() =>
      expect(screen.getByText(/使用 Codex 本机当前账号/)).toBeVisible()
    );
    expect(screen.getByRole('option', { name: /GPT 6\.2 Custom/ })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(screen.getByRole('radio', { name: /xhigh/i })).toHaveAttribute('aria-checked', 'true');

    // 2. RUX5-R2-05: Select shared Skill on Codex -> switch to Antigravity -> Builder returns skillIds:[] -> selected Skill remains preserved and submission stays blocked!
    await user.click(screen.getByRole('button', { name: /Release Audit/ }));
    await user.click(screen.getByRole('radio', { name: /Antigravity/ }));
    expect(screen.getByText('1 项已选')).toBeVisible();
    expect(screen.getByRole('button', { name: '创建并开始对话' })).toBeDisabled();

    api.startAgentBuilderTurn.mockResolvedValueOnce({
      executionId: '88888888-8888-4888-8888-888888888901',
      sessionId: 'ses-r205',
      state: 'preparing'
    });
    api.getAgentBuilderTurn.mockResolvedValueOnce({
      executionId: '88888888-8888-4888-8888-888888888901',
      sessionId: 'ses-r205',
      state: 'succeeded',
      replyText: '已生成 Antigravity 草案。',
      draftParseFailed: false,
      draft: {
        name: '保留技能校验助手',
        description: '验证不兼容 skill 不被静默抹除',
        instructions: '遵守系统规范',
        skillIds: []
      }
    });
    await user.type(
      screen.getByRole('textbox', { name: '告诉 AI 你想构建什么智能体' }),
      '帮我填一份草案'
    );
    await user.click(screen.getByRole('button', { name: '生成草稿' }));
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: '名称' })).toHaveValue('保留技能校验助手')
    );
    expect(screen.getByText('1 项已选')).toBeVisible();
    expect(
      screen.getByText(/当前所选 Runtime（Antigravity）不支持按需 Skill 投递；请先清空已选的 1 个 Skill/)
    ).toBeVisible();
    expect(screen.getByRole('button', { name: '创建并开始对话' })).toBeDisabled();

    // 3. RUX5-R2-06: state='unknown' stays active & polling, generic non-builder_turn_not_found 404 enters recoverable error,
    //    retry & stop work even when target choice temporarily resolves runtime=null, AND stop error + observe error show together!
    api.startAgentBuilderTurn.mockResolvedValueOnce({
      executionId: '88888888-8888-4888-8888-888888888902',
      sessionId: 'ses-r206',
      state: 'preparing'
    });
    api.getAgentBuilderTurn
      .mockResolvedValueOnce({
        executionId: '88888888-8888-4888-8888-888888888902',
        sessionId: 'ses-r206',
        state: 'unknown',
        replyText: '状态短暂不明…',
        draft: null,
        draftParseFailed: false
      })
      .mockRejectedValueOnce(new ApiError(404, 'route_not_found', 'proxy 404'))
      .mockResolvedValueOnce({
        executionId: '88888888-8888-4888-8888-888888888902',
        sessionId: 'ses-r206',
        state: 'succeeded',
        replyText: '穿越 unknown 与瞬时 404 完成',
        draftParseFailed: false,
        draft: {
          name: '韧性恢复助手',
          description: '',
          instructions: '',
          skillIds: []
        }
      });
    api.interruptAgentBuilderTurn.mockRejectedValueOnce(new Error('停止通道暂时不可用'));

    await user.type(
      screen.getByRole('textbox', { name: '告诉 AI 你想构建什么智能体' }),
      '验证恢复与停止共显'
    );
    await user.click(screen.getByRole('button', { name: '生成草稿' }));

    // Passes through unknown without clearing active turn, then hits generic 404 -> enters recoverable error banner
    await waitFor(() =>
      expect(screen.getByText(/观察生成状态暂时中断：proxy 404/)).toBeVisible()
    );
    expect(screen.getByRole('button', { name: '生成草稿' })).toBeDisabled();

    // Even when target installation becomes null (runtime missing from runtimes list), Retry & Stop remain active AND show stop error alongside observe error!
    dialogView.rerender(
      <NewAgentDialog
        runtimes={[claudeRuntime, codexRuntime, opencodeRuntime]}
        runtimeStatuses={{
          [claudeRuntime.runtimeId]: claudeStatus,
          [codexRuntime.runtimeId]: codexStatus,
          [opencodeRuntime.runtimeId]: ocStatus
        }}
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

    await user.click(screen.getByRole('button', { name: '停止生成' }));
    await user.click(await screen.findByText('查看原始错误'));
    await waitFor(() => expect(screen.getByText('停止通道暂时不可用')).toBeVisible());
    expect(screen.getByText(/观察生成状态暂时中断：proxy 404/)).toBeVisible();

    // Retry observe succeeds even while runtime===null
    await user.click(screen.getByRole('button', { name: '重试继续观察' }));
    await waitFor(() =>
      expect(screen.getByText('穿越 unknown 与瞬时 404 完成')).toBeVisible()
    );
    dialogView.unmount();

    // 4. RUX5-R2-04 (RoleSettings): open RoleSettings consumes updated App.runtimeStatuses preserving selected non-default model/effort & single callback count
    const customConfig: RuntimeConfigSummary = {
      ...baseConfig,
      runtimeId: codexRuntime.runtimeId,
      model: { providerId: 'openai', modelId: 'gpt-6.2-custom' },
      thinking: { variant: 'xhigh' }
    };
    const roleForSettings: RoleSummary = {
      roleId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9',
      name: '设置实时刷新角色',
      description: '',
      instructions: '',
      revision: 1,
      archived: false,
      runtimeConfigId: customConfig.runtimeConfigId,
      resources: [],
      runnable: true,
      missing: []
    };
    const settingsOnStatusUpdated = vi.fn();
    api.nativeStatus.mockResolvedValueOnce(codexLoggedInSameModels);
    const settingsView = render(
      <RoleSettings
        role={roleForSettings}
        roles={[roleForSettings]}
        configs={[customConfig]}
        runtimes={[codexRuntime]}
        runtimeStatuses={{ [codexRuntime.runtimeId]: codexLoggedOutMultiModel }}
        onRuntimeStatusUpdated={settingsOnStatusUpdated}
        credentials={[]}
        onChanged={() => undefined}
      />
    );
    expect(screen.getByRole('option', { name: /GPT 6\.2 Custom/ })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(screen.getByRole('radio', { name: /xhigh/i })).toHaveAttribute('aria-checked', 'true');

    settingsView.rerender(
      <RoleSettings
        role={roleForSettings}
        roles={[roleForSettings]}
        configs={[customConfig]}
        runtimes={[codexRuntime]}
        runtimeStatuses={{ [codexRuntime.runtimeId]: codexLoggedInSameModels }}
        onRuntimeStatusUpdated={settingsOnStatusUpdated}
        credentials={[]}
        onChanged={() => undefined}
      />
    );
    await waitFor(() => expect(screen.getByText('本机账号可用')).toBeVisible());
    expect(screen.getByRole('option', { name: /GPT 6\.2 Custom/ })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(screen.getByRole('radio', { name: /xhigh/i })).toHaveAttribute('aria-checked', 'true');

    // Explicit re-inspect invokes onRuntimeStatusUpdated exactly once (single notification path)
    settingsOnStatusUpdated.mockClear();
    await user.click(screen.getByRole('button', { name: '刷新模型目录' }));
    await waitFor(() => expect(settingsOnStatusUpdated).toHaveBeenCalledTimes(1));
  });

  it('RUX5-R2-04 (Post-R3 regression): drops stale RoleSettings/NewAgentDialog provider responses and preserves user model/effort edits made during silent revalidation', async () => {
    const user = userEvent.setup();
    const createDeferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    // Part A: RoleSettings late providerA response must NOT overwrite newer T2 snapshot OR user's switch to providerB
    const multiProviderT1: RuntimeNativeStatus = {
      ...codexStatus,
      checkedAt: '2026-12-05T01:00:00.000Z',
      models: [
        {
          providerId: 'openai',
          modelId: 'gpt-6.2-sol',
          displayName: 'GPT 6.2 Sol (T1)',
          isDefault: true,
          efforts: ['medium', 'high'],
          defaultEffort: 'medium'
        },
        {
          providerId: 'openrouter',
          modelId: 'gpt-6.2-or',
          displayName: 'GPT 6.2 OpenRouter',
          isDefault: false,
          efforts: ['low', 'high'],
          defaultEffort: 'low'
        }
      ],
      auth: { providerId: 'other-provider', status: 'absent', reasonCode: 'auth_absent' }
    };
    const multiProviderT2: RuntimeNativeStatus = {
      ...multiProviderT1,
      checkedAt: '2026-12-05T02:00:00.000Z',
      models: [
        ...multiProviderT1.models,
        {
          providerId: 'openai',
          modelId: 'gpt-6.2-sol-v2',
          displayName: 'GPT 6.2 Sol V2 (T2)',
          isDefault: false,
          efforts: ['medium', 'high'],
          defaultEffort: 'medium'
        }
      ],
      auth: { providerId: 'openai', status: 'present', reasonCode: 'native_account_present' }
    };
    const staleLateT1OpenAi: RuntimeNativeStatus = {
      ...multiProviderT1,
      checkedAt: '2026-12-05T01:00:00.000Z',
      auth: { providerId: 'openai', status: 'absent', reasonCode: 'auth_absent' }
    };

    const settingsCfg: RuntimeConfigSummary = {
      ...baseConfig,
      runtimeId: codexRuntime.runtimeId,
      model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
      thinking: { variant: 'medium' }
    };
    const settingsRole: RoleSummary = {
      roleId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
      name: 'Post-R3 竞态角色',
      description: '',
      instructions: '',
      revision: 1,
      archived: false,
      runtimeConfigId: settingsCfg.runtimeConfigId,
      resources: [],
      runnable: true,
      missing: []
    };

    const pendingRoleAuth = createDeferred<RuntimeNativeStatus>();
    api.nativeStatus.mockReturnValueOnce(pendingRoleAuth.promise);
    const onSettingsStatusUpdated = vi.fn();

    const roleView = render(
      <RoleSettings
        role={settingsRole}
        roles={[settingsRole]}
        configs={[settingsCfg]}
        runtimes={[codexRuntime]}
        runtimeStatuses={{ [codexRuntime.runtimeId]: multiProviderT1 }}
        onRuntimeStatusUpdated={onSettingsStatusUpdated}
        credentials={[]}
        onChanged={() => undefined}
      />
    );
    await waitFor(() => expect(api.nativeStatus).toHaveBeenCalledWith(codexRuntime.runtimeId, 'openai'));

    // Newer T2 arrives from App while old openai auth query is still pending
    roleView.rerender(
      <RoleSettings
        role={settingsRole}
        roles={[settingsRole]}
        configs={[settingsCfg]}
        runtimes={[codexRuntime]}
        runtimeStatuses={{ [codexRuntime.runtimeId]: multiProviderT2 }}
        onRuntimeStatusUpdated={onSettingsStatusUpdated}
        credentials={[]}
        onChanged={() => undefined}
      />
    );
    await waitFor(() => expect(screen.getByRole('option', { name: /GPT 6\.2 Sol V2 \(T2\)/ })).toBeVisible());

    // Settle old pending T1 response -> must be discarded cleanly (T2 remains and T1 not published)
    pendingRoleAuth.resolve(staleLateT1OpenAi);
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.getByRole('option', { name: /GPT 6\.2 Sol V2 \(T2\)/ })).toBeVisible();
    expect(onSettingsStatusUpdated).not.toHaveBeenCalledWith(staleLateT1OpenAi);

    // Part B: Switch RoleSettings provider to openrouter while a provider probe for openai is pending
    const pendingSwitchAuth = createDeferred<RuntimeNativeStatus>();
    const openRouterT3: RuntimeNativeStatus = {
      ...multiProviderT2,
      checkedAt: '2026-12-05T03:00:00.000Z',
      auth: { providerId: 'openrouter', status: 'present', reasonCode: 'native_account_present' }
    };
    api.nativeStatus
      .mockReturnValueOnce(pendingSwitchAuth.promise)
      .mockResolvedValueOnce(openRouterT3);
    const olderT2ForMismatch: RuntimeNativeStatus = {
      ...multiProviderT2,
      checkedAt: '2026-12-05T02:30:00.000Z',
      auth: { providerId: 'openai', status: 'present', reasonCode: 'native_account_present' }
    };
    // Trigger background fetch when auth.providerId !== 'openai' via provider switch back & forth
    const providerGroup = screen.getByRole('radiogroup', { name: 'Provider' });
    await user.click(within(providerGroup).getByRole('radio', { name: /openrouter/i }));
    await waitFor(() =>
      expect(within(providerGroup).getByRole('radio', { name: /openrouter/i })).toHaveAttribute(
        'aria-checked',
        'true'
      )
    );
    await user.click(within(providerGroup).getByRole('radio', { name: /^openai/i }));
    await user.click(within(providerGroup).getByRole('radio', { name: /openrouter/i }));
    pendingSwitchAuth.resolve(olderT2ForMismatch);
    await waitFor(() => expect(screen.getByRole('option', { name: /GPT 6\.2 OpenRouter/ })).toHaveAttribute('aria-selected', 'true'));
    expect(onSettingsStatusUpdated).not.toHaveBeenCalledWith(olderT2ForMismatch);
    roleView.unmount();

    // Part C: NewAgentDialog keeps user's manual M2 + high selection made while silent background inspect is pending
    // AND ignores stale T1 response after newer T2 arrives
    clearAllDrafts();
    api.nativeStatus.mockReset();
    const pendingDialogBg = createDeferred<RuntimeNativeStatus>();
    const dialogT1: RuntimeNativeStatus = {
      runtimeId: codexRuntime.runtimeId,
      executablePath: codexRuntime.executablePath,
      executableVersion: codexRuntime.version,
      checkedAt: '2026-12-05T01:00:00.000Z',
      nativeStore: { status: 'ready' },
      models: [
        {
          providerId: 'openai',
          modelId: 'gpt-m1',
          displayName: 'Model M1 Default',
          isDefault: true,
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium'
        },
        {
          providerId: 'openai',
          modelId: 'gpt-m2',
          displayName: 'Model M2 Custom',
          isDefault: false,
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium'
        },
        {
          providerId: 'openrouter',
          modelId: 'gpt-or',
          displayName: 'Model OpenRouter',
          isDefault: false
        }
      ],
      auth: { providerId: 'other-provider', status: 'absent', reasonCode: 'auth_absent' }
    };
    const dialogT1Resolved: RuntimeNativeStatus = {
      ...dialogT1,
      checkedAt: '2026-12-05T01:00:00.000Z',
      auth: { providerId: 'openai', status: 'present', reasonCode: 'native_account_present' }
    };

    api.nativeStatus.mockReturnValueOnce(pendingDialogBg.promise);
    const onDialogStatusUpdated = vi.fn();
    const dialogView = render(
      <NewAgentDialog
        runtimes={[codexRuntime]}
        runtimeStatuses={{ [codexRuntime.runtimeId]: dialogT1 }}
        onRuntimeStatusUpdated={onDialogStatusUpdated}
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
    await waitFor(() => expect(api.nativeStatus).toHaveBeenCalledWith(codexRuntime.runtimeId, 'openai'));
    expect(screen.getByRole('option', { name: /Model M1 Default/ })).toHaveAttribute('aria-selected', 'true');

    // User manually switches to Model M2 Custom + high effort WHILE silent background probe is pending
    await user.click(screen.getByRole('option', { name: /Model M2 Custom/ }));
    await user.click(screen.getByRole('radio', { name: /高.*high/ }));
    expect(screen.getByRole('option', { name: /Model M2 Custom/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('radio', { name: /高.*high/ })).toHaveAttribute('aria-checked', 'true');

    // Now delayed background response resolves -> MUST preserve M2 + high!
    pendingDialogBg.resolve(dialogT1Resolved);
    await waitFor(() => expect(onDialogStatusUpdated).toHaveBeenCalledWith(dialogT1Resolved));
    expect(screen.getByRole('option', { name: /Model M2 Custom/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('radio', { name: /高.*high/ })).toHaveAttribute('aria-checked', 'true');

    // Part D: When newer T2 arrives while an older non-refresh inspect is in flight, stale T1 is dropped
    onDialogStatusUpdated.mockClear();
    const pendingSuperseded = createDeferred<RuntimeNativeStatus>();
    api.nativeStatus.mockReturnValueOnce(pendingSuperseded.promise);
    const dialogProviderGroup = screen.getByRole('radiogroup', { name: 'Provider' });
    await user.click(within(dialogProviderGroup).getByRole('radio', { name: /openrouter/i }));
    await waitFor(() => expect(api.nativeStatus).toHaveBeenCalledWith(codexRuntime.runtimeId, 'openrouter'));
    const dialogT2Newer: RuntimeNativeStatus = {
      ...dialogT1Resolved,
      checkedAt: '2026-12-05T04:00:00.000Z',
      models: [
        ...dialogT1Resolved.models,
        {
          providerId: 'openai',
          modelId: 'gpt-m3-t2',
          displayName: 'Model M3 T2',
          isDefault: false,
          efforts: ['medium', 'high'],
          defaultEffort: 'medium'
        }
      ]
    };
    const olderT1Stale: RuntimeNativeStatus = {
      ...dialogT1Resolved,
      checkedAt: '2026-12-05T01:05:00.000Z',
      auth: { providerId: 'openrouter', status: 'absent', reasonCode: 'auth_absent' }
    };
    await user.click(within(dialogProviderGroup).getByRole('radio', { name: /^openai/i }));
    await user.click(screen.getByRole('option', { name: /Model M2 Custom/ }));
    dialogView.rerender(
      <NewAgentDialog
        runtimes={[codexRuntime]}
        runtimeStatuses={{ [codexRuntime.runtimeId]: dialogT2Newer }}
        onRuntimeStatusUpdated={onDialogStatusUpdated}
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
    await waitFor(() => expect(screen.getByRole('option', { name: /Model M3 T2/ })).toBeVisible());
    pendingSuperseded.resolve(olderT1Stale);
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.getByRole('option', { name: /Model M3 T2/ })).toBeVisible();
    expect(screen.getByRole('option', { name: /Model M2 Custom/ })).toHaveAttribute('aria-selected', 'true');
    expect(onDialogStatusUpdated).not.toHaveBeenCalledWith(olderT1Stale);
    dialogView.unmount();
  });
});
