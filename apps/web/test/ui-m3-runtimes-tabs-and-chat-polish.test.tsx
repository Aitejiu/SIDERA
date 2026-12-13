// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ChatRecord,
  ChatSummary,
  ChatWorkspaceSummary,
  ExecutionSnapshot,
  ResourceSummary,
  RoleSummary,
  RuntimeAnalyticsSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeStatus
} from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  getRuntimeAnalytics: vi.fn(),
  nativeStatus: vi.fn(),
  openRuntimeLogin: vi.fn(),
  getChat: vi.fn(),
  listInputs: vi.fn(),
  getRecords: vi.fn(),
  getProjectContext: vi.fn(),
  getDirectorySuggestions: vi.fn(),
  getExecution: vi.fn(),
  getChatWorkspace: vi.fn(),
  getChatWorkspaceTree: vi.fn(),
  getResource: vi.fn(),
  getSkillPackage: vi.fn(),
  runLocalCommand: vi.fn(),
  submitInput: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      getRuntimeAnalytics: api.getRuntimeAnalytics,
      nativeStatus: api.nativeStatus,
      openRuntimeLogin: api.openRuntimeLogin,
      getChat: api.getChat,
      listInputs: api.listInputs,
      getRecords: api.getRecords,
      getProjectContext: api.getProjectContext,
      getDirectorySuggestions: api.getDirectorySuggestions,
      getExecution: api.getExecution,
      getChatWorkspace: api.getChatWorkspace,
      getChatWorkspaceTree: api.getChatWorkspaceTree,
      getResource: api.getResource,
      getSkillPackage: api.getSkillPackage,
      runLocalCommand: api.runLocalCommand,
      submitInput: api.submitInput
    },
    listAllInputs: (chatId: string, signal?: AbortSignal) =>
      api.listInputs(chatId, 0, 200, signal),
    listAllRecords: async (chatId: string, signal?: AbortSignal) => {
      const page = await api.getRecords(chatId, 0, 200, signal);
      return page.records;
    }
  };
});

class FakeEventSource {
  readonly url: string;
  close = vi.fn();
  addEventListener = vi.fn();
  removeEventListener = vi.fn();
  constructor(url: string) {
    this.url = url;
  }
}

const { RuntimeWorkspacePane } = await import(
  '../src/features/runtimes/RuntimeWorkspacePane.js'
);
const { ChatWorkspace } = await import('../src/features/chat/ChatWorkspace.js');
const { WorkbenchSidebar } = await import('../src/app/WorkbenchSidebar.js');
const { McpServerDialog } = await import('../src/features/roles/McpServerDialog.js');

const runtimeId = '11111111-1111-4111-8111-111111111111';
const roleId = '22222222-2222-4222-8222-222222222222';
const chatId = '33333333-3333-4333-8333-333333333333';
const executionId = '44444444-4444-4444-8444-444444444444';

const capabilities: RuntimeInstallation['capabilities'] = {
  version: { status: 'supported', reasonCode: 'version-probed', constraints: {} },
  metadata: { status: 'supported', reasonCode: 'oar-native-metadata', constraints: {} },
  session: { status: 'supported', reasonCode: 'oar-session', constraints: {} },
  move: { status: 'unsupported', reasonCode: 'oar_resume_cwd_unsupported', constraints: {} },
  execution: { status: 'supported', reasonCode: 'oar-execution', constraints: {} },
  approvals: { status: 'unsupported', reasonCode: 'oar-approvals-unsupported', constraints: {} },
  permissionModes: {
    status: 'supported',
    reasonCode: 'oar-permission-modes',
    constraints: {}
  },
  manualCompaction: {
    status: 'supported',
    reasonCode: 'compaction_supported',
    constraints: {}
  },
  resources: {
    status: 'supported',
    reasonCode: 'oar_mcp_transports',
    constraints: { mcpTransports: ['stdio', 'http'] }
  },
  interactiveTerminal: {
    status: 'unsupported',
    reasonCode: 'protocol_adapter_no_pty',
    constraints: {}
  }
};

const runtime: RuntimeInstallation = {
  runtimeId,
  kind: 'opencode',
  executablePath: '/usr/local/bin/opencode',
  version: 'v2.4.3',
  capabilities,
  registeredAt: '2026-12-07T00:00:00.000Z'
};

const nativeStatus: RuntimeNativeStatus = {
  runtimeId,
  executablePath: runtime.executablePath,
  executableVersion: runtime.version,
  checkedAt: '2026-12-07T01:00:00.000Z',
  models: Array.from({ length: 8 }, (_, index) => ({
    providerId: 'opencode-go',
    modelId: `model-${index + 1}`,
    displayName: `Model ${index + 1}`,
    isDefault: index === 0
  })),
  auth: { providerId: 'opencode-go', status: 'present' },
  accountUsage: {
    status: 'available',
    plan: 'Pro',
    windows: [
      {
        id: '5h',
        label: '5 小时窗口',
        usedRatio: 0.42,
        usedPercent: 42,
        resetsAt: '2026-12-07T05:00:00.000Z'
      }
    ]
  },
  loginAction: { available: true, label: '打开官方登录' }
};

const config: RuntimeConfigSummary = {
  runtimeConfigId: '55555555-5555-4555-8555-555555555555',
  name: '审查环境',
  description: '',
  runtimeId,
  revision: 1,
  createdAt: '2026-12-07T00:00:00.000Z',
  updatedAt: '2026-12-07T00:00:00.000Z',
  archived: false,
  authSource: 'native_current',
  credentialIds: [],
  missing: [],
  runnable: true,
  model: { providerId: 'opencode-go', modelId: 'model-1' }
};

const role: RoleSummary = {
  roleId,
  name: '发布审查员',
  description: '检查发布门禁与回归风险',
  instructions: '',
  avatar: 'emoji:🛡️:blue',
  revision: 1,
  createdAt: '2026-12-07T00:00:00.000Z',
  updatedAt: '2026-12-07T00:00:00.000Z',
  archived: false,
  runtimeConfigId: config.runtimeConfigId,
  resources: [],
  missing: [],
  runnable: true,
  model: { providerId: 'opencode-go', modelId: 'model-1' }
};

const usage: RuntimeAnalyticsSummary = {
  kind: 'opencode',
  days: 30,
  scope: 'all',
  providerFilter: null,
  windowStart: '2026-11-07',
  windowEnd: '2026-12-07',
  computedAt: '2026-12-07T00:00:00.000Z',
  stale: false,
  refreshing: false,
  availableProviders: [
    { providerId: 'opencode-go', requests: 12, totalTokens: 42000, costUsd: 0 }
  ],
  scopeTotals: {
    all: { sessions: 3, requests: 12, totalTokens: 42000, costUsd: 0 },
    sidera: { sessions: 3, requests: 12, totalTokens: 42000, costUsd: 0 },
    local: { sessions: 0, requests: 0, totalTokens: 0, costUsd: 0 }
  },
  totals: {
    sessions: 3,
    requests: 12,
    succeeded: 11,
    failed: 1,
    running: 0,
    inputTokens: 30000,
    uncachedInputTokens: 22500,
    cacheReadTokens: 7500,
    cacheWriteTokens: 0,
    outputTokens: 12000,
    reasoningTokens: 0,
    totalTokens: 42000,
    cacheHitRate: 0.2,
    costUsd: 0,
    baseCostUsd: 0,
    cacheSavingsUsd: 0,
    pricedRequests: 0,
    unpricedRequests: 12
  },
  series: [
    {
      date: '2026-12-06',
      sessions: 3,
      requests: 12,
      inputTokens: 30000,
      cacheReadTokens: 7500,
      cacheWriteTokens: 0,
      outputTokens: 12000,
      totalTokens: 42000,
      costUsd: 0,
      byModel: [
        {
          modelKey: 'opencode-go/model-1',
          providerId: 'opencode-go',
          modelId: 'model-1',
          requests: 12,
          totalTokens: 42000,
          costUsd: 0
        }
      ]
    }
  ],
  byModel: [
    {
      modelKey: 'opencode-go/model-1',
      providerId: 'opencode-go',
      modelId: 'model-1',
      runtimeKinds: ['opencode'],
      sessions: 3,
      requests: 12,
      inputTokens: 30000,
      cacheReadTokens: 7500,
      cacheWriteTokens: 0,
      outputTokens: 12000,
      totalTokens: 42000,
      costUsd: 0,
      baseCostUsd: 0,
      cacheSavingsUsd: 0,
      priced: false
    }
  ],
  byProvider: [
    {
      providerId: 'opencode-go',
      sessions: 3,
      requests: 12,
      inputTokens: 30000,
      cacheReadTokens: 7500,
      cacheWriteTokens: 0,
      outputTokens: 12000,
      totalTokens: 42000,
      costUsd: 0
    }
  ],
  byRuntimeKind: [
    { kind: 'opencode', sessions: 3, requests: 12, totalTokens: 42000, costUsd: 0 }
  ],
  byRole: []
};

beforeEach(() => {
  api.getRuntimeAnalytics.mockResolvedValue(usage);
  api.nativeStatus.mockResolvedValue(nativeStatus);
  api.openRuntimeLogin.mockResolvedValue({ status: 'opened' });
  api.getChat.mockResolvedValue({
    chatId,
    roleId,
    title: '模型核验对话',
    directory: undefined,
    status: 'active',
    queuePaused: false,
    settings: {},
    revision: 1,
    createdAt: '2026-12-07T00:00:00.000Z',
    updatedAt: '2026-12-07T00:00:00.000Z'
  });
  api.getProjectContext.mockResolvedValue({ chatId, authorized: true });
  api.getDirectorySuggestions.mockResolvedValue({
    chatId,
    scope: 'authorized-roots',
    suggestions: []
  });
  api.getChatWorkspace.mockResolvedValue({
    chatId,
    status: 'no_directory',
    workspaceDirectory: null,
    directoryName: null,
    projectContextAuthorized: false,
    isGitRepo: false,
    git: null
  });
  vi.stubGlobal('EventSource', FakeEventSource);
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn()
  });
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) }
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('UI-M3 runtime three-tab workspace', () => {
  it('opens on usage with quota and a sticky serving card, then exposes models and diagnostics directly', async () => {
    const user = userEvent.setup();
    const onCreate = vi.fn();
    const onOpenRole = vi.fn();
    render(
      <RuntimeWorkspacePane
        runtime={runtime}
        cachedStatus={nativeStatus}
        configs={[config]}
        roles={[role]}
        onCreateAgentForRuntime={onCreate}
        onOpenRole={onOpenRole}
      />
    );

    const tabs = screen.getByRole('tablist', { name: '运行时详情视图' });
    expect(within(tabs).getByRole('tab', { name: '用量概览' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(screen.getByRole('tab', { name: /账号与模型/ })).toBeVisible();
    expect(screen.getByRole('tab', { name: /诊断与能力/ })).toBeVisible();
    expect(await screen.findByText('5 小时窗口')).toBeVisible();
    expect(screen.getByText('已用 42%')).toBeVisible();
    expect(
      within(await screen.findByLabelText('关键用量指标')).getByText('42.0K')
    ).toBeVisible();
    expect(screen.getByLabelText('使用此运行环境的智能体')).toBeVisible();
    expect(within(screen.getByLabelText('使用此运行环境的智能体')).getByText('发布审查员')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '用此 CLI 新建智能体' }));
    expect(onCreate).toHaveBeenCalledWith(runtimeId);
    await user.click(screen.getByRole('button', { name: /发布审查员/ }));
    expect(onOpenRole).toHaveBeenCalledWith(roleId);

    await user.click(screen.getByRole('tab', { name: /账号与模型/ }));
    expect(screen.getByRole('heading', { name: '本机账号与登录' })).toBeVisible();
    expect(screen.getByText('打开官方登录')).toBeVisible();
    expect(screen.getByRole('heading', { name: '可用模型列表' })).toBeVisible();
    expect(screen.getByText('共 8 个模型')).toBeVisible();
    const list = document.querySelector('.runtime-model-list');
    expect(list).not.toBeNull();
    expect(list).toHaveClass('runtime-model-list');
    const search = screen.getByRole('searchbox', { name: '搜索模型' });
    await user.type(search, 'Model 7');
    expect(screen.getByText('匹配 1 / 8 个模型')).toBeVisible();
    expect(screen.getByText('Model 7')).toBeVisible();
    expect(screen.queryByText('Model 1')).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: /诊断与能力/ }));
    expect(screen.getByRole('heading', { name: '安装位置与来源' })).toBeVisible();
    expect(screen.getByText('/usr/local/bin/opencode')).toBeVisible();
    for (const label of [
      '执行权限模式',
      '上下文手动压缩',
      '交互式终端',
      '版本探测',
      '元数据',
      'Session',
      '目录切换',
      '执行',
      '审批',
      '技能与 MCP 资源'
    ]) {
      expect(screen.getByText(label)).toBeVisible();
    }
    expect(screen.queryByText('能力项')).not.toBeInTheDocument();
    expect(screen.queryByText('原因未确认')).not.toBeInTheDocument();
  });
});

describe('UI-M3 chat model verification badge', () => {
  const assistantRecords: readonly ChatRecord[] = [
    {
      chatId,
      sequence: 1,
      kind: 'input.accepted',
      executionId,
      data: {
        inputId: 'input-1',
        text: '核验模型',
        responsibleRole: { roleId, roleRevision: 1, runtimeId }
      },
      createdAt: '2026-12-07T00:00:00.000Z'
    },
    {
      chatId,
      sequence: 2,
      kind: 'assistant',
      executionId,
      data: { text: '完成' },
      createdAt: '2026-12-07T00:00:01.000Z'
    },
    {
      chatId,
      sequence: 3,
      kind: 'terminal',
      executionId,
      data: { outcome: 'completed' },
      createdAt: '2026-12-07T00:00:02.000Z'
    }
  ];

  function chat(): ChatSummary {
    return {
      chatId,
      roleId,
      title: '模型核验对话',
      directory: undefined,
      status: 'active',
      queuePaused: false,
      settings: {},
      revision: 1,
      createdAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:00:00.000Z'
    };
  }

  function snapshot(overrides: Partial<ExecutionSnapshot>): ExecutionSnapshot {
    return {
      executionId,
      runtimeId,
      state: 'completed',
      outcome: 'completed',
      requestedModel: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
      events: [],
      startedAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:00:02.000Z',
      ...overrides
    };
  }

  function renderWorkspace() {
    api.listInputs.mockResolvedValue([
      {
        inputId: 'input-1',
        chatId,
        kind: 'message',
        text: '核验模型',
        status: 'succeeded',
        queueOrder: 1,
        revision: 1,
        executionId,
        responsibleRole: { roleId, roleRevision: 1, runtimeId },
        createdAt: '2026-12-07T00:00:00.000Z',
        updatedAt: '2026-12-07T00:00:02.000Z'
      }
    ]);
    api.getRecords.mockResolvedValue({
      records: assistantRecords,
      nextSequence: 3,
      hasMore: false
    });
    render(
      <ChatWorkspace
        chat={chat()}
        role={role}
        roles={[role]}
        configs={[config]}
        runtimes={[runtime]}
        onChatChanged={() => undefined}
        onArchive={async () => undefined}
      />
    );
  }

  it('renders an is-verified badge when the protocol-reported model matches the request', async () => {
    api.getExecution.mockResolvedValue(
      snapshot({
        reportedModel: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' }
      })
    );
    renderWorkspace();
    await waitFor(() => {
      expect(document.querySelector('.assistant-role__model.is-verified')).not.toBeNull();
    });
    expect(document.querySelector('.assistant-role__model')?.textContent).toBe(
      'deepseek-v4.1-flash'
    );
    expect(document.querySelector('.assistant-role__model')).toHaveAttribute(
      'title',
      'opencode-go / deepseek-v4.1-flash'
    );
  });

  it('renders an is-mismatch warning when the reported model differs from the request', async () => {
    api.getExecution.mockResolvedValue(
      snapshot({
        requestedModel: { providerId: 'opencode-go', modelId: 'requested-model' },
        reportedModel: { providerId: 'opencode-go', modelId: 'reported-model', variant: 'low' }
      })
    );
    renderWorkspace();
    await waitFor(() => {
      expect(document.querySelector('.assistant-role__model.is-mismatch')).not.toBeNull();
    });
    expect(document.querySelector('.assistant-role__model')?.textContent).toBe(
      'reported-model · low · 请求 requested-model'
    );
    expect(document.querySelector('.assistant-role__model')).toHaveAttribute(
      'title',
      '底层协议回传模型与请求不一致'
    );
  });

  it('keeps the dashed unverified badge when only the requested model is known', async () => {
    api.getExecution.mockResolvedValue(snapshot({}));
    renderWorkspace();
    await waitFor(() => {
      expect(document.querySelector('.assistant-role__model.is-unverified')).not.toBeNull();
    });
    expect(document.querySelector('.assistant-role__model')?.textContent).toBe(
      'deepseek-v4.1-flash · 请求值（未核验）'
    );
  });
});

describe('UI-M3 IM-style sidebar rows', () => {
  const chatSummary: ChatSummary = {
    chatId,
    roleId,
    title: '发布门禁复核',
    directory: '/repo/app',
    status: 'active',
    queuePaused: false,
    settings: {},
    revision: 1,
    createdAt: '2026-12-07T00:00:00.000Z',
    updatedAt: '2026-12-07T01:30:00.000Z'
  };
  const idleChatId = '66666666-6666-4666-8666-666666666666';
  const idleChat: ChatSummary = {
    ...chatSummary,
    chatId: idleChatId,
    title: '空闲会话',
    updatedAt: '2026-12-07T01:00:00.000Z'
  };
  const otherChatId = '77777777-7777-4777-8777-777777777777';
  const archivedRole: RoleSummary = {
    ...role,
    roleId: '88888888-8888-4888-8888-888888888888',
    name: '归档审查员',
    archived: true
  };
  const otherChat: ChatSummary = {
    ...chatSummary,
    chatId: otherChatId,
    roleId: archivedRole.roleId,
    title: '历史复核',
    updatedAt: '2026-11-30T01:00:00.000Z'
  };
  const plainRole: RoleSummary = {
    ...role,
    roleId: '99999999-9999-4999-8999-999999999999',
    name: '无头像助手',
    avatar: undefined,
    runtimeConfigId: undefined
  };
  const plainChat: ChatSummary = {
    ...chatSummary,
    chatId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    roleId: plainRole.roleId,
    title: '无头像会话',
    updatedAt: '2026-12-07T00:30:00.000Z'
  };

  const workspace = (chat: ChatSummary, isWorktree = false): ChatWorkspaceSummary => ({
    chatId: chat.chatId,
    status: 'ready',
    workspaceDirectory: chat.directory ?? '/repo/app',
    directoryName: 'app',
    projectContextAuthorized: true,
    isGitRepo: true,
    git: {
      branch: 'feat/ui-m3-r2',
      detached: false,
      headShortSha: 'abc1234',
      ahead: 1,
      behind: 0,
      worktreeRoot: chat.directory ?? '/repo/app',
      repoRoot: '/repo/app',
      isWorktree,
      statusAvailable: true,
      dirtySummary: {
        modified: 0,
        added: 0,
        deleted: 0,
        renamed: 0,
        untracked: 0,
        conflicted: 0,
        total: 0
      },
      changedFiles: [],
      changedFilesTruncated: false
    }
  });

  it('shows 26px avatars, agent name, worktree and branch on project and recent rows', () => {
    const { container, rerender } = render(
      <WorkbenchSidebar
        active="chats"
        chats={[chatSummary]}
        roles={[role]}
        configs={[config]}
        runtimes={[runtime]}
        workspaceByChatId={{ [chatId]: workspace(chatSummary, true) }}
        onOpenChats={() => undefined}
        onOpenRoles={() => undefined}
        onOpenSkills={() => undefined}
        onOpenRuntimes={() => undefined}
        onOpenConnections={() => undefined}
      />
    );

    const projectRow = container.querySelector('.workbench-project-row');
    expect(projectRow).not.toBeNull();
    const projectAvatar = projectRow!.querySelector('.workbench-project-row__avatar .actor-avatar');
    expect(projectAvatar).not.toBeNull();
    expect(projectAvatar).toHaveStyle({ width: '14px', height: '14px' });
    expect(within(projectRow as HTMLElement).getByText('发布审查员')).toBeVisible();
    expect(within(projectRow as HTMLElement).getByText('🌿 feat/ui-m3-r2')).toBeVisible();

    rerender(
      <WorkbenchSidebar
        active="chats"
        chats={[chatSummary]}
        roles={[role]}
        configs={[config]}
        runtimes={[runtime]}
        workspaceByChatId={{ [chatId]: workspace(chatSummary) }}
        grouping="recent"
        onOpenChats={() => undefined}
        onOpenRoles={() => undefined}
        onOpenSkills={() => undefined}
        onOpenRuntimes={() => undefined}
        onOpenConnections={() => undefined}
      />
    );
    const recentRow = container.querySelector('.workbench-recent-row');
    expect(recentRow).not.toBeNull();
    const recentAvatar = recentRow!.querySelector('.workbench-recent-row__avatar .actor-avatar');
    expect(recentAvatar).not.toBeNull();
    expect(recentAvatar).toHaveStyle({ width: '14px', height: '14px' });
    expect(within(recentRow as HTMLElement).getByText('发布审查员')).toBeVisible();
    expect(within(recentRow as HTMLElement).getByText('feat/ui-m3-r2')).toBeVisible();
  });

  it('keeps named agent rows lean while other chats show their agent name and empty metadata stays absent', () => {
    const { container } = render(
      <WorkbenchSidebar
        active="chats"
        chats={[chatSummary, idleChat, otherChat, plainChat]}
        roles={[role, archivedRole, plainRole]}
        configs={[config]}
        runtimes={[runtime]}
        workspaceByChatId={{
          [chatId]: workspace(chatSummary),
          [otherChatId]: workspace(otherChat)
        }}
        grouping="by-agent"
        onOpenChats={() => undefined}
        onOpenRoles={() => undefined}
        onOpenSkills={() => undefined}
        onOpenRuntimes={() => undefined}
        onOpenConnections={() => undefined}
      />
    );

    const namedGroup = Array.from(container.querySelectorAll('.workbench-agent-group')).find(
      (group) => group.textContent?.includes('发布审查员')
    );
    expect(namedGroup).not.toBeUndefined();
    const namedRows = namedGroup!.querySelectorAll('.workbench-session-row');
    expect(namedRows).toHaveLength(2);
    for (const row of namedRows) {
      expect(row.querySelector('.workbench-project-row__agent-name')).toBeNull();
      expect(row.querySelector('.workbench-session-row__avatar .actor-avatar')).not.toBeNull();
    }
    expect(namedGroup!.querySelectorAll('.workbench-project-row__branch')).toHaveLength(1);

    const idleRow = Array.from(namedRows).find((row) =>
      row.textContent?.includes('空闲会话')
    ) as HTMLElement;
    expect(idleRow).not.toBeUndefined();
    expect(idleRow.querySelector('.workbench-project-row__sub')).toBeNull();

    const plainGroup = Array.from(container.querySelectorAll('.workbench-agent-group')).find(
      (group) => group.textContent?.includes('无头像助手')
    );
    const fallback = plainGroup!.querySelector<HTMLElement>(
      '.workbench-session-row .workbench-status-slot__idle'
    );
    expect(fallback).not.toBeNull();

    const otherGroup = Array.from(container.querySelectorAll('.workbench-agent-group')).find(
      (group) => group.textContent?.includes('其他会话')
    );
    expect(otherGroup).not.toBeUndefined();
    const otherRow = otherGroup!.querySelector('.workbench-session-row') as HTMLElement;
    expect(within(otherRow).getByText('归档审查员')).toBeVisible();
    expect(within(otherRow).getByText('feat/ui-m3-r2')).toBeVisible();
  });
});

describe('UI-M3 MCP dialog polish', () => {
  it('labels the transport segmented control and removes the stray Chinese space', () => {
    render(
      <McpServerDialog
        credentials={[]}
        onClose={() => undefined}
        onSaved={() => undefined}
      />
    );
    expect(screen.getByText('传输协议')).toBeVisible();
    expect(screen.getByRole('group', { name: '传输方式' })).toBeVisible();
    expect(screen.getByText('没有环境变量。')).toBeVisible();
    expect(screen.queryByText('没有 环境变量。')).not.toBeInTheDocument();
  });
});
