// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import fs from 'node:fs';
import path from 'node:path';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { middleEllipsis } from '../src/shared/ui/middleEllipsis.js';
import type {
  ChatSummary,
  ChatWorkspaceSummary,
  ResourceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeStatus
} from '../src/features/chat/types.js';
import type { ExecutionTrace } from '../src/features/chat/trace.js';

const api = vi.hoisted(() => ({
  browseWorkspaceDirectories: vi.fn(),
  pickSystemPath: vi.fn(),
  getLocalApps: vi.fn(),
  createChat: vi.fn(),
  searchChats: vi.fn(),
  getChat: vi.fn(),
  registerRuntime: vi.fn(),
  nativeStatus: vi.fn(),
  createRuntimeConfig: vi.fn(),
  createRole: vi.fn(),
  openRuntimeLogin: vi.fn(),
  startAgentBuilderTurn: vi.fn(),
  interruptAgentBuilderTurn: vi.fn(),
  createResource: vi.fn(),
  listDirectorySkillCandidates: vi.fn(),
  importSkillDirectory: vi.fn()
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

const { WorkspaceDirectoryPicker } = await import(
  '../src/features/chat/WorkspaceDirectoryPicker.js'
);
const {
  ChatDraftHero,
  NEW_CHAT_DRAFT_KEY,
  deriveInitialTitle
} = await import('../src/features/chat/ChatDraftHero.js');
const {
  loadChatDraft,
  updateChatDraft,
  clearChatDraft,
  clearNewChatDraftMeta
} = await import('../src/features/chat/draft.js');
const { clearAllObjectSaves } = await import('../src/app/objectSave.js');
const { clearAllDrafts } = await import('../src/app/objectDrafts.js');
const { clearLocalAppsCacheForTest } = await import(
  '../src/features/chat/OpenInAppButton.js'
);
const { ChatHeaderBar } = await import('../src/features/chat/ChatHeaderBar.js');
const { WorkbenchSidebar } = await import('../src/app/WorkbenchSidebar.js');
const { ChatMarkdown } = await import('../src/features/chat/ChatMarkdown.js');
const { parseWorkspaceFileReference } = await import(
  '../src/features/chat/MarkdownFileLink.js'
);
const {
  classifySingleTool,
  extractCodeModeSummary
} = await import('../src/features/chat/activitySummary.js');
const { TurnActivityTimeline } = await import(
  '../src/features/chat/TurnActivityTimeline.js'
);
const { CommandPalette } = await import('../src/shared/ui/CommandPalette.js');
const { NewAgentDialog } = await import('../src/features/roles/NewAgentDialog.js');
const { SkillCreateDialog } = await import('../src/features/skills/SkillCreateDialog.js');
const {
  publicTodoSummary,
  stripTodoInlineMarkdown
} = await import('../src/features/chat/todoSummary.js');
const { deriveChatTaskTitle } = await import('../src/features/chat/chatOverview.js');

const AT = '2026-12-11T00:00:00.000Z';
const ROLE_ID = '11111111-1111-4111-8111-111111111111';
const ROLE_ID_2 = '11111111-1111-4111-8111-222222222222';
const RUNTIME_ID = '22222222-2222-4222-8222-222222222222';
const RUNTIME_SINGLE_ID = '22222222-2222-4222-8222-333333333333';
const CONFIG_ID = '33333333-3333-4333-8333-333333333333';

const ROLE: RoleSummary = {
  roleId: ROLE_ID,
  name: 'dev',
  description: '工程智能体',
  instructions: '直接修',
  revision: 1,
  createdAt: AT,
  updatedAt: AT,
  archived: false,
  runtimeConfigId: CONFIG_ID,
  resources: [],
  missing: [],
  runnable: true
};

const ROLE_REVIEW: RoleSummary = {
  ...ROLE,
  roleId: ROLE_ID_2,
  name: 'reviewer'
};

const MULTI_PERM_RUNTIME: RuntimeInstallation = {
  runtimeId: RUNTIME_ID,
  kind: 'opencode',
  executablePath: '/opt/opencode',
  version: '2.4.6',
  capabilities: {
    execution: { status: 'supported', reasonCode: 'ok', constraints: { images: true } },
    permissionModes: {
      status: 'supported',
      reasonCode: 'ok',
      constraints: { supportedModes: ['full-access', 'plan'], defaultMode: 'full-access' }
    }
  },
  registeredAt: AT
};

const SINGLE_PERM_RUNTIME: RuntimeInstallation = {
  ...MULTI_PERM_RUNTIME,
  runtimeId: RUNTIME_SINGLE_ID,
  kind: 'codex',
  executablePath: '/opt/codex',
  version: '0.12.0',
  capabilities: {
    execution: { status: 'supported', reasonCode: 'ok', constraints: { images: true } },
    permissionModes: {
      status: 'supported',
      reasonCode: 'ok',
      constraints: { supportedModes: ['full-access'], defaultMode: 'full-access' }
    }
  }
};

const MULTI_PERM_STATUS: RuntimeNativeStatus = {
  runtimeId: RUNTIME_ID,
  executablePath: MULTI_PERM_RUNTIME.executablePath,
  executableVersion: MULTI_PERM_RUNTIME.version,
  checkedAt: AT,
  models: [
    {
      providerId: 'opencode-go',
      modelId: 'deepseek-v4.1-flash-1017-high-reasoning',
      displayName: 'DeepSeek V4.1 Flash 1017',
      isDefault: true,
      efforts: ['low', 'high']
    },
    { providerId: 'opencode-go', modelId: 'glm-5', displayName: 'GLM-5' }
  ],
  auth: { providerId: 'opencode-go', status: 'present' }
};

const SINGLE_PERM_STATUS: RuntimeNativeStatus = {
  runtimeId: RUNTIME_SINGLE_ID,
  executablePath: SINGLE_PERM_RUNTIME.executablePath,
  executableVersion: SINGLE_PERM_RUNTIME.version,
  checkedAt: AT,
  models: [{ providerId: 'openai', modelId: 'gpt-6.2-sol', displayName: 'GPT 6.2 Sol', isDefault: true }],
  auth: { providerId: 'openai', status: 'present' }
};

const CONFIG: RuntimeConfigSummary = {
  runtimeConfigId: CONFIG_ID,
  name: '默认配置',
  description: '',
  runtimeId: RUNTIME_ID,
  revision: 1,
  createdAt: AT,
  updatedAt: AT,
  archived: false,
  authSource: 'native_current',
  credentialIds: [],
  missing: [],
  runnable: true
};

const CREATED_ROLE: RoleSummary = {
  ...ROLE,
  roleId: '55555555-5555-4555-8555-555555555555',
  name: '权限助手'
};

const SKILL_RESOURCE: ResourceSummary = {
  resourceId: '66666666-6666-4666-8666-666666666666',
  kind: 'skill',
  name: 'code-review',
  description: '代码审查',
  revision: 1,
  createdAt: AT,
  updatedAt: AT,
  archived: false,
  ownership: { kind: 'shared' },
  configuration: {},
  missing: [],
  runnable: true
};

function makeChat(overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    chatId: 'aaaa1111-1111-4111-8111-111111111111',
    roleId: ROLE_ID,
    title: '默认对话',
    directory: '/repo/sidera-workspace',
    status: 'active',
    queuePaused: false,
    settings: {},
    revision: 1,
    createdAt: AT,
    updatedAt: AT,
    ...overrides
  };
}

function makeWorkspace(
  chat: ChatSummary,
  overrides: {
    readonly isWorktree?: boolean;
    readonly branch?: string | null;
    readonly dirty?: number;
  } = {}
): ChatWorkspaceSummary {
  const dirty = overrides.dirty ?? 0;
  return {
    chatId: chat.chatId,
    status: 'ready',
    workspaceDirectory: chat.directory ?? '/repo/sidera-workspace',
    directoryName: 'sidera-workspace',
    projectContextAuthorized: true,
    isGitRepo: true,
    git: {
      isGitRepo: true,
      branch: overrides.branch === undefined ? 'main' : overrides.branch,
      detached: false,
      headShortSha: 'abc1234',
      ahead: 0,
      behind: 0,
      worktreeRoot: chat.directory ?? '/repo/sidera-workspace',
      repoRoot: '/repo/sidera-workspace',
      isWorktree: overrides.isWorktree ?? false,
      statusAvailable: true,
      dirtySummary: {
        modified: dirty,
        added: 0,
        deleted: 0,
        renamed: 0,
        untracked: 0,
        conflicted: 0,
        total: dirty
      },
      changedFiles: [],
      changedFilesTruncated: false
    }
  } as ChatWorkspaceSummary;
}

const initialInnerHeight = window.innerHeight;
const initialInnerWidth = window.innerWidth;

beforeEach(() => {
  cleanup();
  clearAllDrafts();
  clearChatDraft(NEW_CHAT_DRAFT_KEY);
  clearNewChatDraftMeta();
  clearAllObjectSaves();
  clearLocalAppsCacheForTest();
  localStorage.clear();
  sessionStorage.clear();
  vi.clearAllMocks();
  Object.defineProperty(window, 'innerHeight', { writable: true, configurable: true, value: 900 });
  Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1280 });
  api.getLocalApps.mockResolvedValue({
    apps: [{ id: 'cursor', name: 'Cursor', kind: 'editor', available: true, supportsLine: true }]
  });
  api.browseWorkspaceDirectories.mockResolvedValue({
    authorized: true,
    currentPath: '/repo/sidera-workspace',
    parentPath: '/repo',
    roots: [{ name: 'sidera-workspace', path: '/repo/sidera-workspace' }],
    directories: [{ name: 'apps', path: '/repo/sidera-workspace/apps' }],
    quickLocations: []
  });
  api.registerRuntime.mockResolvedValue(MULTI_PERM_RUNTIME);
  api.nativeStatus.mockImplementation(async (runtimeId: string) =>
    runtimeId === RUNTIME_SINGLE_ID ? SINGLE_PERM_STATUS : MULTI_PERM_STATUS
  );
  api.createRuntimeConfig.mockResolvedValue(CONFIG);
  api.createRole.mockResolvedValue(CREATED_ROLE);
  api.openRuntimeLogin.mockResolvedValue({ status: 'opened', runtimeId: RUNTIME_ID });
  api.startAgentBuilderTurn.mockResolvedValue({
    executionId: '77777777-7777-4777-8777-777777777777',
    sessionId: 'builder-1',
    state: 'preparing'
  });
  api.interruptAgentBuilderTurn.mockResolvedValue({});
  api.searchChats.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  clearAllDrafts();
  clearChatDraft(NEW_CHAT_DRAFT_KEY);
  clearNewChatDraftMeta();
  clearAllObjectSaves();
  Object.defineProperty(window, 'innerHeight', {
    writable: true,
    configurable: true,
    value: initialInnerHeight
  });
  Object.defineProperty(window, 'innerWidth', {
    writable: true,
    configurable: true,
    value: initialInnerWidth
  });
  vi.restoreAllMocks();
});

describe('SIM-POLISH-1 live dogfood fixes regression suite', () => {
  it('SIM-01: WorkspaceDirectoryPicker adapts vertical direction, keeps manual footer outside scroll container, and ChatDraftHero uses 确定 until directory is set', async () => {
    const user = userEvent.setup();
    Object.defineProperty(window, 'innerHeight', { writable: true, configurable: true, value: 600 });

    const { rerender } = render(
      <WorkspaceDirectoryPicker
        value="/repo/very-long-project-directory-name"
        suggestions={[{ path: '/repo/other', label: 'other', authorized: true, isCurrent: false }]}
        suggestionsState="ready"
        onRequestSuggestions={vi.fn()}
        onSelect={vi.fn(async () => true)}
      />
    );
    const trigger = screen.getByRole('button', { name: '选择工作区目录' });
    expect(trigger).toHaveTextContent('very-long…ory-name');
    trigger.getBoundingClientRect = () =>
      ({
        top: 100,
        bottom: 136,
        left: 200,
        right: 340,
        width: 140,
        height: 36,
        x: 200,
        y: 100,
        toJSON: () => ({})
      }) as DOMRect;

    await user.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: '选择工作区目录' });
    expect(dialog.querySelector('.composer-dir-popover__scroll')).not.toBeNull();
    const manual = dialog.querySelector('.composer-dir-popover__manual') as HTMLElement;
    expect(manual).not.toBeNull();
    expect(manual.closest('.composer-dir-popover__scroll')).toBeNull();
    expect(dialog.style.top).toBe('142px');
    expect(dialog.style.bottom).toBe('auto');
    expect(within(dialog).getByRole('button', { name: '确定' })).toBeVisible();

    // Close, shrink viewport below 460 and push trigger down so spaceAbove > spaceBelow
    await user.keyboard('{Escape}');
    Object.defineProperty(window, 'innerHeight', { writable: true, configurable: true, value: 460 });
    trigger.getBoundingClientRect = () =>
      ({
        top: 280,
        bottom: 316,
        left: 200,
        right: 340,
        width: 140,
        height: 36,
        x: 200,
        y: 280,
        toJSON: () => ({})
      }) as DOMRect;
    await user.click(trigger);
    const upwardDialog = await screen.findByRole('dialog', { name: '选择工作区目录' });
    expect(upwardDialog.style.bottom).toBe('186px');
    expect(upwardDialog.style.top).toBe('auto');
    expect(Number.parseInt(upwardDialog.style.maxHeight, 10)).toBeLessThanOrEqual(264);

    rerender(
      <WorkspaceDirectoryPicker
        value="/repo/taskpulse-wt-checkpoint-resume"
        recentDirectories={[
          '/tmp/repos/taskpulse',
          '/Users/test/sidera-playground/taskpulse',
          '/repo/unique-app'
        ]}
        suggestedRoots={[]}
        onSelect={vi.fn(async () => true)}
      />
    );
    expect(screen.getByRole('button', { name: '选择工作区目录' })).toHaveTextContent(
      'taskpulse…t-resume'
    );
    const recentGroup = within(upwardDialog).getByRole('group', { name: '最近使用' });
    expect(within(recentGroup).getByRole('button', { name: 'repos/taskpulse' })).toBeVisible();
    expect(
      within(recentGroup).getByRole('button', { name: 'sidera-playground/taskpulse' })
    ).toBeVisible();
    expect(within(recentGroup).getByRole('button', { name: 'unique-app' })).toBeVisible();

    // ChatDraftHero initial directory absent ('确定') vs present ('切换目录')
    rerender(
      <ChatDraftHero
        roles={[ROLE]}
        loading={false}
        error={null}
        onCreated={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    await user.click(screen.getByRole('button', { name: /工作区目录/ }));
    const emptyDirDialog = await screen.findByRole('dialog', { name: '选择工作区目录' });
    expect(within(emptyDirDialog).getByRole('button', { name: '确定' })).toBeVisible();

    rerender(
      <ChatDraftHero
        roles={[ROLE]}
        loading={false}
        error={null}
        initialDirectory="/repo/sidera-workspace"
        onCreated={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    expect(within(await screen.findByRole('dialog', { name: '选择工作区目录' })).getByRole('button', { name: '切换目录' })).toBeVisible();
  });

  it('SIM-02: cleans Todo markdown, resets isolated / or @ draft triggers on new chat focus, and derives concise initial title', async () => {
    expect(
      stripTodoInlineMarkdown('**排查** `ChatDraftHero.tsx` 中的 [草稿残余](https://example.com) 与 `__init__.py`')
    ).toBe('排查 ChatDraftHero.tsx 中的 草稿残余 与 __init__.py');
    expect(
      stripTodoInlineMarkdown('检查 src/__init__.py 与 __init__.py 和 __main__.py 导出，Done __bold__.')
    ).toBe('检查 src/__init__.py 与 __init__.py 和 __main__.py 导出，Done bold.');
    expect(deriveChatTaskTitle(makeChat({ title: 'dev' }), 'dev', '检查 src/__init__.py 导出')).toBe(
      '检查 src/__init__.py 导出'
    );
    expect(
      publicTodoSummary({
        total: 1,
        completed: 0,
        inProgress: 1,
        pending: 0,
        source: 'markdown',
        updatedAt: AT,
        activeText: '**校验** `*.ts`',
        items: [{ content: '**校验** `*.ts`', status: 'in_progress' }]
      })
    ).toMatchObject({
      activeText: '校验 *.ts',
      items: [{ content: '校验 *.ts', status: 'in_progress' }]
    });

    const draftTitle = deriveInitialTitle(
      '/ 请帮我深入排查一下为什么左侧导航栏多工作区列表中分支名称过长以及 `ChatHeaderBar.tsx` 依然出现标签截断和冗余计数的问题'
    );
    expect(draftTitle).toMatch(/^ChatHeaderBar\.tsx · /);
    expect(deriveInitialTitle('/ 请帮我重构 `WorkspaceDirectoryPicker.tsx` 弹出框的高度逻辑')).not.toContain(
      '`'
    );
    expect(deriveChatTaskTitle(makeChat({ title: 'dev' }), 'dev', '/ 请帮我 修复登录流程')).toBe(
      '修复登录流程'
    );

    updateChatDraft(NEW_CHAT_DRAFT_KEY, '/');
    const { rerender } = render(
      <ChatDraftHero
        roles={[ROLE]}
        loading={false}
        error={null}
        focusNonce={1}
        onCreated={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    await waitFor(() => {
      expect(screen.getByRole('textbox', { name: '给 dev 发消息' })).toHaveValue('');
    });
    expect(loadChatDraft(NEW_CHAT_DRAFT_KEY).text).toBe('');

    updateChatDraft(NEW_CHAT_DRAFT_KEY, '@');
    rerender(
      <ChatDraftHero
        roles={[ROLE]}
        loading={false}
        error={null}
        focusNonce={2}
        onCreated={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    await waitFor(() => {
      expect(screen.getByRole('textbox', { name: '给 dev 发消息' })).toHaveValue('');
    });
  });

  it('SIM-03 & SIM-04: middle-ellipsizes long branches/directories, hides redundant sidebar worktree role names, and suppresses clean 0/+0 header diff badges', async () => {
    const midBranch = middleEllipsis('feat/sim-polish-very-long-branch-name', 22);
    expect(midBranch.startsWith('feat/')).toBe(true);
    expect(midBranch).toContain('…');
    expect(midBranch.endsWith('name')).toBe(true);
    expect(Array.from(midBranch).length).toBeLessThanOrEqual(22);

    const chat = makeChat({ title: '头栏分支测试' });
    const longBranch = 'feat/very-long-branch-name-that-keeps-going';
    const cleanWorkspace = makeWorkspace(chat, { branch: longBranch, dirty: 0 });
    const onOpenWorkspaceTab = vi.fn();

    render(
      <ChatHeaderBar
        chat={chat}
        role={ROLE}
        headerRuntime={MULTI_PERM_RUNTIME}
        projectLabel="very-long-project-directory-name"
        workspaceSummary={cleanWorkspace}
        workspaceDrawerOpen={false}
        workspaceTab="tree"
        workspaceFilePreviewOpen={false}
        latestTurnDiff={{
          chatId: chat.chatId,
          executionId: 'exec-1',
          summary: {
            source: 'authoritative',
            fileCount: 2,
            additions: 12,
            deletions: 4,
            more: false,
            truncated: false,
            files: []
          }
        }}
        turnDiffReview={null}
        gitDirtyCount={0}
        workspaceToggleRef={{ current: null }}
        onToggleWorkspaceFiles={vi.fn()}
        onOpenWorkspaceTab={onOpenWorkspaceTab}
        onToggleTurnDiff={vi.fn()}
        directorySuggestions={[]}
        directorySuggestionsState="ready"
        dirSwitchBlockedReason={null}
        onRequestDirectorySuggestions={vi.fn()}
        onSelectDirectory={vi.fn(async () => true)}
        rightRailVisible={false}
        onStartNewChat={vi.fn()}
        menuOpen={false}
        menuRef={{ current: null }}
        menuTriggerRef={{ current: null }}
        onMenuOpenChange={vi.fn()}
        onMenuKeyDown={vi.fn()}
        onOpenRolePicker={vi.fn()}
        roleSwitchBlocked={false}
        settingsOpen={false}
        onOpenTrajectory={vi.fn()}
        unknown={false}
        onReconcile={vi.fn()}
        onArchive={vi.fn()}
        onExportMarkdown={vi.fn()}
        onStartNewChatInDirectory={vi.fn()}
        onChatChanged={vi.fn()}
        onError={vi.fn()}
      />
    );

    const branchEl = document.querySelector('.chat-header__git-branch') as HTMLElement;
    expect(branchEl).not.toBeNull();
    expect(branchEl).toHaveAttribute('title', longBranch);
    expect(branchEl.textContent).toContain('…');
    expect(branchEl.textContent?.startsWith('feat/')).toBe(true);
    expect(branchEl.textContent?.endsWith('going')).toBe(true);
    expect(Array.from(branchEl.textContent ?? '').length).toBeLessThanOrEqual(18);

    // Clean workspace: no visible +12 -4 pill inline, moved to button title, click still opens diff
    const gitBtn = branchEl.closest('button') as HTMLButtonElement;
    expect(gitBtn).toHaveAttribute(
      'title',
      '工作区已干净 · 本轮累计变更 +12 -4（点击查看变更对比）'
    );
    expect(gitBtn).not.toHaveTextContent('+12');
    expect(gitBtn).not.toHaveTextContent('工作区干净');
    await userEvent.click(gitBtn);
    expect(onOpenWorkspaceTab).toHaveBeenCalledWith('diff');

    // Header bar 18-char branch calibration: short 14-char branch stays exact, 22-char keeps -resume
    const headerView = render(
      <ChatHeaderBar
        chat={makeChat({ chatId: 'c-hdr-short', title: '短分支校验' })}
        role={ROLE}
        headerRuntime={MULTI_PERM_RUNTIME}
        projectLabel="taskpulse"
        workspaceSummary={makeWorkspace(chat, { isWorktree: true, branch: 'feat/m4-header', dirty: 0 })}
        workspaceDrawerOpen={false}
        workspaceTab="tree"
        workspaceFilePreviewOpen={false}
        latestTurnDiff={null}
        turnDiffReview={null}
        gitDirtyCount={0}
        workspaceToggleRef={{ current: null }}
        onToggleWorkspaceFiles={vi.fn()}
        onOpenWorkspaceTab={vi.fn()}
        onToggleTurnDiff={vi.fn()}
        directorySuggestions={[]}
        directorySuggestionsState="ready"
        dirSwitchBlockedReason={null}
        onRequestDirectorySuggestions={vi.fn()}
        onSelectDirectory={vi.fn(async () => true)}
        rightRailVisible={false}
        onStartNewChat={vi.fn()}
        menuOpen={false}
        menuRef={{ current: null }}
        menuTriggerRef={{ current: null }}
        onMenuOpenChange={vi.fn()}
        onMenuKeyDown={vi.fn()}
        onOpenRolePicker={vi.fn()}
        roleSwitchBlocked={false}
        settingsOpen={false}
        onOpenTrajectory={vi.fn()}
        unknown={false}
        onReconcile={vi.fn()}
        onArchive={vi.fn()}
        onExportMarkdown={vi.fn()}
        onStartNewChatInDirectory={vi.fn()}
        onChatChanged={vi.fn()}
        onError={vi.fn()}
      />
    );
    expect(headerView.container.querySelector('.chat-header__git-branch')).toHaveTextContent(
      'feat/m4-header'
    );
    const emojiEl = headerView.container.querySelector('.chat-git-pill__emoji');
    expect(emojiEl).not.toBeNull();
    expect(emojiEl).toHaveTextContent('🌿');
    headerView.unmount();

    // Sidebar worktree agent-name visibility & 14-char child branch calibration (§4.2 + R2-02)
    const rootChat = makeChat({ chatId: 'c-root', title: '主分支会话', roleId: ROLE_ID });
    const wtRunning = makeChat({
      chatId: 'c-wt-run',
      title: '运行中 Worktree',
      parentChatId: rootChat.chatId,
      roleId: ROLE_ID,
      directory: '/repo/wt-run',
      currentExecutionState: 'running',
      todoSummary: {
        total: 1,
        completed: 0,
        inProgress: 1,
        activeText: '**清理** `Todo` 格式',
        updatedAt: AT,
        items: [{ content: '**清理** `Todo` 格式', status: 'in_progress' }]
      }
    });
    const wtIdleOtherRole = makeChat({
      chatId: 'c-wt-idle-other',
      title: '独立角色空闲 Worktree',
      roleId: ROLE_ID_2,
      directory: '/repo/sidera-workspace'
    });
    const wtSharedIdle = makeChat({
      chatId: 'c-wt-shared-idle',
      title: '同角色空闲 Worktree',
      parentChatId: rootChat.chatId,
      roleId: ROLE_ID,
      directory: '/repo/wt-shared'
    });
    const wtChildReport = makeChat({
      chatId: 'c-wt-report',
      title: '报表子任务 Worktree',
      parentChatId: rootChat.chatId,
      roleId: ROLE_ID,
      directory: '/repo/wt-report'
    });
    const wtChildShort = makeChat({
      chatId: 'c-wt-short',
      title: '短分支子任务 Worktree',
      parentChatId: rootChat.chatId,
      roleId: ROLE_ID,
      directory: '/repo/wt-short'
    });
    const wtBranchLong = 'feat/checkpoint-resume';
    const { container: sidebarContainer, rerender: rerenderSidebar } = render(
      <WorkbenchSidebar
        active="chats"
        chats={[rootChat, wtRunning, wtSharedIdle, wtChildReport, wtChildShort, wtIdleOtherRole]}
        roles={[ROLE, ROLE_REVIEW]}
        configs={[CONFIG]}
        runtimes={[MULTI_PERM_RUNTIME]}
        workspaceByChatId={{
          [rootChat.chatId]: makeWorkspace(rootChat, { isWorktree: false, branch: 'main' }),
          [wtRunning.chatId]: makeWorkspace(wtRunning, { isWorktree: true, branch: wtBranchLong }),
          [wtSharedIdle.chatId]: makeWorkspace(wtSharedIdle, {
            isWorktree: true,
            branch: wtBranchLong
          }),
          [wtChildReport.chatId]: makeWorkspace(wtChildReport, {
            isWorktree: true,
            branch: 'feat/markdown-report'
          }),
          [wtChildShort.chatId]: makeWorkspace(wtChildShort, {
            isWorktree: true,
            branch: 'feat/m4-header'
          }),
          [wtIdleOtherRole.chatId]: makeWorkspace(wtIdleOtherRole, {
            isWorktree: true,
            branch: 'feat/sidebar-worktree-very-long-branch-suffix'
          })
        }}
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
      />
    );

    const wtRunRow = within(sidebarContainer)
      .getByText('运行中 Worktree')
      .closest('.workbench-row-wrap') as HTMLElement;
    expect(wtRunRow.style.paddingLeft).toBe('18px');
    expect((wtRunRow.querySelector('.workbench-todo-pill') as HTMLElement).style.left).toBe('45px');
    expect(wtRunRow.querySelector('.workbench-project-row__agent-name')).toBeNull();
    expect(wtRunRow).toHaveTextContent('清理 Todo 格式');
    const branchMeta = wtRunRow.querySelector('.workbench-project-row__worktree') as HTMLElement;
    expect(branchMeta).not.toBeNull();
    expect(branchMeta).toHaveTextContent('🌿 feat/…t-resume');

    const wtReportRow = within(sidebarContainer)
      .getByText('报表子任务 Worktree')
      .closest('.workbench-row-wrap') as HTMLElement;
    expect(wtReportRow.querySelector('.workbench-project-row__worktree')).toHaveTextContent(
      '🌿 feat/…n-report'
    );

    const wtShortRow = within(sidebarContainer)
      .getByText('短分支子任务 Worktree')
      .closest('.workbench-row-wrap') as HTMLElement;
    expect(wtShortRow.querySelector('.workbench-project-row__worktree')).toHaveTextContent(
      '🌿 feat/m4-header'
    );

    // Shared-role idle worktree chat in the same group also hides redundant agent name
    const wtSharedRow = within(sidebarContainer)
      .getByText('同角色空闲 Worktree')
      .closest('.workbench-row-wrap') as HTMLElement;
    expect(wtSharedRow.querySelector('.workbench-project-row__agent-name')).toBeNull();

    // WSF-03: multi-branch project groups roots by branch lanes; root agent name stays visible while redundant inline branch pill moves to lane header
    const branchHeaders = Array.from(
      sidebarContainer.querySelectorAll('.workbench-branch-group__header')
    );
    expect(branchHeaders.some((el) => el.textContent?.includes('main'))).toBe(true);
    const featLaneHeader = branchHeaders.find((el) =>
      el.textContent?.includes('🌿') && el.textContent?.includes('feat/')
    ) as HTMLElement | undefined;
    expect(featLaneHeader).toBeTruthy();
    const featLaneName = featLaneHeader!.querySelector('.workbench-branch-group__name') as HTMLElement;
    expect(Array.from(featLaneName.textContent ?? '').length).toBeLessThanOrEqual(22);

    const wtOtherRow = within(sidebarContainer)
      .getByText('独立角色空闲 Worktree')
      .closest('.workbench-row-wrap') as HTMLElement;
    expect(wtOtherRow.querySelector('.workbench-project-row__agent-name')).toHaveTextContent(
      'reviewer'
    );
    expect(wtOtherRow.querySelector('.workbench-project-row__worktree')).toBeNull();

    // Recent grouping hides agent name for worktree with branch
    rerenderSidebar(
      <WorkbenchSidebar
        active="chats"
        chats={[wtIdleOtherRole]}
        roles={[ROLE_REVIEW]}
        configs={[CONFIG]}
        runtimes={[MULTI_PERM_RUNTIME]}
        grouping="recent"
        workspaceByChatId={{
          [wtIdleOtherRole.chatId]: makeWorkspace(wtIdleOtherRole, {
            isWorktree: true,
            branch: wtBranchLong
          })
        }}
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
      />
    );
    const recentWtRow = within(sidebarContainer)
      .getByText('独立角色空闲 Worktree')
      .closest('.workbench-row-wrap') as HTMLElement;
    expect(recentWtRow.querySelector('.workbench-project-row__agent-name')).toBeNull();
  });

  it('SIM-05 & SIM-06: expands workspace file recognition, formats create_file and skill steps, and syntax-highlights TurnActivityTimeline previews', async () => {
    const user = userEvent.setup();
    expect(parseWorkspaceFileReference('vite.config.ts')).toMatchObject({ relativePath: 'vite.config.ts' });
    expect(parseWorkspaceFileReference('Makefile')).toMatchObject({ relativePath: 'Makefile' });
    expect(parseWorkspaceFileReference('.env.local')).toMatchObject({ relativePath: '.env.local' });
    expect(parseWorkspaceFileReference('.gitignore')).toMatchObject({ relativePath: '.gitignore' });
    expect(parseWorkspaceFileReference('styles/tokens.css')).toMatchObject({
      relativePath: 'styles/tokens.css'
    });
    expect(parseWorkspaceFileReference('v1.2.3')).toBeNull();
    expect(parseWorkspaceFileReference('feat/checkpoint-resume')).toBeNull();
    expect(parseWorkspaceFileReference('feat/markdown-report')).toBeNull();
    expect(parseWorkspaceFileReference('origin/main')).toBeNull();

    const onOpenFile = vi.fn();
    const mdView = render(
      <ChatMarkdown
        chatId="c-md"
        chatDirectory="/repo/sidera-workspace"
        source={
          '修改 `vite.config.ts`、`Makefile` 与 `.env.local` 配置，保留分支 `feat/checkpoint-resume`、`feat/markdown-report` 与 `origin/main`。'
        }
        onOpenWorkspaceFile={onOpenFile}
      />
    );
    await user.click(screen.getByRole('button', { name: /vite\.config\.ts/ }));
    await user.click(screen.getByRole('button', { name: /Makefile/ }));
    expect(onOpenFile).toHaveBeenCalledTimes(2);
    for (const branchCode of ['feat/checkpoint-resume', 'feat/markdown-report', 'origin/main']) {
      expect(mdView.container.querySelector(`button[title*="${branchCode}"]`)).toBeNull();
      const inlineCode = Array.from(mdView.container.querySelectorAll('code')).find(
        (node) => node.textContent === branchCode
      );
      expect(inlineCode).toBeDefined();
      expect(inlineCode?.closest('button')).toBeNull();
    }

    // activitySummary create_file & skill formatting (§4.3 Option A)
    const createdStep = classifySingleTool({
      executionId: 'exec-1',
      toolCallId: 'tool-create',
      assistantMessageId: 'msg-1',
      identity: 'exact',
      name: 'create_file',
      status: 'completed',
      ok: true,
      input: { state: 'available', format: 'json', text: '{"filepath":"src/newHelper.ts"}', reason: null },
      output: { state: 'available', format: 'diff', text: '+export const ok = true;', reason: null },
      error: { state: 'missing', format: 'text', text: null, reason: null },
      fragments: [],
      firstSequence: 1,
      lastSequence: 2,
      startMissing: false,
      resultMissing: false
    });
    expect(createdStep.headline).toBe('新建 newHelper.ts');

    const namedSkillStep = classifySingleTool({
      executionId: 'exec-1',
      toolCallId: 'tool-skill-1',
      assistantMessageId: 'msg-1',
      identity: 'exact',
      name: 'mcp__sidera-skills__read_role_skill',
      status: 'completed',
      ok: true,
      input: { state: 'available', format: 'json', text: '{"skill":"code-review"}', reason: null },
      output: { state: 'available', format: 'text', text: 'loaded', reason: null },
      error: { state: 'missing', format: 'text', text: null, reason: null },
      fragments: [],
      firstSequence: 3,
      lastSequence: 4,
      startMissing: false,
      resultMissing: false
    });
    expect(namedSkillStep.headline).toBe('调用技能 code-review');

    const mountedSkillStep = classifySingleTool({
      executionId: 'exec-1',
      toolCallId: 'tool-skill-2',
      assistantMessageId: 'msg-1',
      identity: 'exact',
      name: 'read_role_skill',
      status: 'completed',
      ok: true,
      input: { state: 'available', format: 'json', text: '{"skill":"read_role_skill"}', reason: null },
      output: { state: 'available', format: 'text', text: 'loaded', reason: null },
      error: { state: 'missing', format: 'text', text: null, reason: null },
      fragments: [],
      firstSequence: 5,
      lastSequence: 6,
      startMissing: false,
      resultMissing: false
    });
    expect(mountedSkillStep.headline).toBe('加载已挂载技能');

    const createTool = {
      key: 'tool-create',
      executionId: 'exec-1',
      toolCallId: 'tool-create',
      assistantMessageId: 'msg-1',
      identity: 'exact' as const,
      name: 'create_file',
      status: 'completed' as const,
      ok: true,
      input: {
        state: 'available' as const,
        format: 'json' as const,
        text: JSON.stringify({ filepath: 'src/newHelper.ts', content: 'export const ok = true;\n' }),
        reason: null
      },
      output: {
        state: 'available' as const,
        format: 'text' as const,
        text: '--- a/src/newHelper.ts\n+++ b/src/newHelper.ts\n@@ -0,0 +1 @@\n+export const ok = true;',
        reason: null
      },
      error: { state: 'missing' as const, format: 'text' as const, text: null, reason: null },
      fragments: [],
      firstSequence: 1,
      lastSequence: 2,
      startMissing: false,
      resultMissing: false
    };
    const trace: ExecutionTrace = {
      executionId: 'exec-1',
      items: [{ kind: 'tool', tool: createTool }],
      events: [],
      tools: [createTool],
      usage: null,
      terminalOutcome: 'succeeded',
      hasGap: false,
      hasUnknown: false,
      recordCount: 1
    };

    expect(extractCodeModeSummary).toBeTypeOf('function');
    const { container } = render(
      <TurnActivityTimeline
        trace={trace}
        reasoning=""
        isRunning={false}
        hasReplyText
        chatDirectory="/repo/sidera-workspace"
        onOpenWorkspaceFile={onOpenFile}
      />
    );
    await user.click(container.querySelector('.turn-activity__trigger') as HTMLElement);
    expect(screen.getByText('新建')).toBeVisible();
    await user.click(container.querySelector('.turn-activity__step-toggle') as HTMLElement);
    const pres = Array.from(container.querySelectorAll('.turn-activity__preview-pre'));
    expect(pres.length).toBeGreaterThan(0);
    expect(
      pres.some(
        (pre) =>
          pre.querySelector('.chat-code__token--string, .chat-code__token--diff-add') !== null
      )
    ).toBe(true);
  });

  it('SIM-07 & SIM-08: renders 🌿 Worktree hint in CommandPalette, exposes permission select and concise model labels in NewAgentDialog, and renders dynamic SkillCreateDialog footnote', async () => {
    const user = userEvent.setup();
    const wtChat = makeChat({
      chatId: 'c-palette-wt',
      title: '重构调色板',
      directory: '/repo/wt-palette'
    });
    const onSelectChat = vi.fn();

    const { rerender } = render(
      <CommandPalette
        open
        chats={[wtChat]}
        roles={[ROLE]}
        workspaceByChatId={{
          [wtChat.chatId]: makeWorkspace(wtChat, { isWorktree: true, branch: 'feat/palette-fix' })
        }}
        theme="light"
        onClose={vi.fn()}
        onSelectChat={onSelectChat}
        onNewChatWithRole={vi.fn()}
        onNewChat={vi.fn()}
        onNewChatInDirectory={vi.fn()}
        onOpenArchived={vi.fn()}
        onToggleSidebar={vi.fn()}
        onToggleTheme={vi.fn()}
      />
    );

    const option = screen.getByRole('option', { name: /重构调色板/ });
    const emoji = option.querySelector('.command-palette__hint-emoji');
    expect(emoji).toHaveTextContent('🌿');
    expect(option).toHaveTextContent('Worktree · feat/palette-fix');
    const paletteSearch = screen.getByRole('textbox', { name: '搜索会话、智能体或动作' });
    await user.type(paletteSearch, 'worktree');
    expect(screen.getByRole('option', { name: /重构调色板/ })).toBeVisible();

    // NewAgentDialog + QuickCreateAgentPane concise model labels, permission select, and dynamic footnote
    rerender(
      <NewAgentDialog
        runtimes={[MULTI_PERM_RUNTIME, SINGLE_PERM_RUNTIME]}
        runtimePreferences={{}}
        runtimeStatuses={{
          [MULTI_PERM_RUNTIME.runtimeId]: MULTI_PERM_STATUS,
          [SINGLE_PERM_RUNTIME.runtimeId]: SINGLE_PERM_STATUS
        }}
        resources={[SKILL_RESOURCE]}
        discovery={null}
        discoveryLoading={false}
        discoveryError={null}
        credentials={[]}
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onRefreshDiscovery={vi.fn()}
        onRuntimeRegistered={vi.fn()}
        onOpenConnections={vi.fn()}
        onOpenRuntimes={vi.fn()}
      />
    );

    const modelCombo = screen.getByRole('combobox', { name: '默认模型' });
    await waitFor(() =>
      expect(modelCombo).toHaveTextContent('DeepSeek V4.1 Flash (1017)')
    );
    await user.click(modelCombo);
    expect(screen.getByText('opencode-go · deepseek-v4.1-flash-1017-high-reasoning')).toBeVisible();
    await user.keyboard('{Escape}');

    expect(screen.getByRole('combobox', { name: '默认权限' })).toBeVisible();
    expect(
      document.querySelector('.field.quick-create__permission')
    ).not.toBeNull();
    expect(
      screen.getByText('「创建并开始对话」会直接进入新会话（发消息前不调用模型）；「仅创建」只保存智能体。')
    ).toBeVisible();
    await user.click(screen.getByRole('combobox', { name: '默认权限' }));
    await user.click(screen.getByRole('option', { name: /仅规划/ }));
    await user.type(screen.getByRole('textbox', { name: '名称' }), '权限测试助手');
    await user.click(screen.getByRole('button', { name: '创建并开始对话' }));

    await waitFor(() => expect(api.createRole).toHaveBeenCalledTimes(1));
    expect(api.createRole).toHaveBeenCalledWith(
      expect.objectContaining({
        permissionMode: 'plan'
      })
    );

    // Switching to a single-mode runtime resets permissionMode selector to static text note
    await user.click(screen.getByRole('combobox', { name: '运行环境' }));
    await user.click(screen.getByRole('option', { name: /Codex CLI/i }));
    await waitFor(() => {
      expect(screen.queryByRole('combobox', { name: '默认权限' })).toBeNull();
    });
    expect(screen.getByText(/默认权限：全自动/)).toBeVisible();

    // SkillCreateDialog dynamic footnote
    rerender(<SkillCreateDialog roles={[ROLE]} onClose={vi.fn()} onCreated={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: '本地目录' }));
    expect(screen.getByText('仅导入你选定的本地技能文件，不会联网下载或自动执行脚本。')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '手工 SKILL.md' }));
    expect(
      screen.getByText('技能保存在本机工作台目录中，不会联网上传或自动执行脚本。')
    ).toBeVisible();
  });

  it('SIM-09 & style tokens: places mobile timeline rules after unconditional rules in CSS cascade and calibrates worktree widths', () => {
    const css = fs.readFileSync(
      path.resolve(__dirname, '../src/styles/editorial-studio.css'),
      'utf8'
    );
    const lastBaseTriggerIdx = css.lastIndexOf('.turn-activity__trigger {\n  flex-wrap: nowrap;');
    const lastBaseToggleIdx = css.lastIndexOf('.turn-activity__step-toggle {\n  flex: 0 1 auto;');
    expect(lastBaseTriggerIdx).toBeGreaterThan(0);
    expect(lastBaseToggleIdx).toBeGreaterThan(0);

    const mobileTimelineMatch =
      /@media\s*\(max-width:\s*640px\)\s*\{\s*\.turn-activity__trigger\s*\{[\s\S]*?min-height:\s*34px;[\s\S]*?padding:\s*4px 8px;[\s\S]*?\.turn-activity__step-toggle\s*\{[\s\S]*?min-height:\s*30px;[\s\S]*?\.turn-activity__step-raw\s*\{[\s\S]*?text-overflow:\s*ellipsis;/.exec(
        css
      );
    expect(mobileTimelineMatch).not.toBeNull();
    expect(mobileTimelineMatch!.index).toBeGreaterThan(lastBaseTriggerIdx);
    expect(mobileTimelineMatch!.index).toBeGreaterThan(lastBaseToggleIdx);

    expect(css).toContain('[data-theme="dark"] .chat-code__token--type');
    expect(css).toContain('[data-theme="dark"] .chat-code__token--diff-add');
    const containerBreakpoints = Array.from(
      css.matchAll(/@container\s+chat-header\s*\(max-width:\s*(\d+)px\)/g)
    ).map((match) => Number(match[1]));
    expect(containerBreakpoints).toEqual([1080, 700, 620, 480, 440]);
    expect(css).toMatch(
      /@container chat-header \(max-width:\s*620px\)[\s\S]*?\.chat-header__project-group\s*\{[\s\S]*?flex:\s*0 0 auto;[\s\S]*?\.chat-header__dir-btn\s*\{[\s\S]*?flex:\s*0 0 auto;/
    );

    expect(css).toContain('.chat-git-pill__emoji');
    expect(css).toMatch(/\.diff-review-pane__source\s*\{[\s\S]*?flex-wrap:\s*wrap;/);
    expect(css).toMatch(/\.diff-review-pane__source-label\s*\{[\s\S]*?white-space:\s*nowrap;/);
    expect(css).toMatch(/\.diff-review-pane__source \.segmented button\s*\{[\s\S]*?white-space:\s*nowrap;/);
    expect(css).toMatch(
      /@media\s*\(max-width:\s*640px\)[\s\S]*?\.turn-changes-card__actions\s+\.open-in-app__label\s*\{\s*display:\s*none;/
    );

    const gitPillMaxWidthMatch = /\.chat-git-pill\s*\{[\s\S]*?max-width:\s*(\d+)px;/.exec(css);
    expect(gitPillMaxWidthMatch).not.toBeNull();
    expect(Number(gitPillMaxWidthMatch![1])).toBe(260);
    expect(Number(gitPillMaxWidthMatch![1])).toBeGreaterThanOrEqual(240);
    expect(css).toMatch(/\.chat-header__project\s*\{[\s\S]*max-width:\s*216px/);
    expect(css).toMatch(/\.chat-header__git-branch\s*\{[\s\S]*max-width:\s*184px/);
    expect(css).toMatch(/@container chat-header \(max-width:\s*700px\)[\s\S]*\.chat-git-pill\s*\{\s*max-width:\s*204px;/);
    expect(css).toMatch(/@container chat-header \(max-width:\s*700px\)[\s\S]*\.chat-header__git-branch\s*\{\s*max-width:\s*136px;/);
    expect(css).toMatch(/\.workbench-project-row__branch\s*\{[\s\S]*max-width:\s*184px/);
    expect(css).toMatch(/\.workbench-project-row__worktree\s*\{[\s\S]*max-width:\s*196px/);
    expect(css).toMatch(
      /\.workbench-project-row__sub--child\s+\.workbench-project-row__worktree\s*\{[\s\S]*max-width:\s*100%;[\s\S]*font-size:\s*10\.5px;/
    );
    expect(css).toMatch(
      /\.workbench-row-wrap\.is-child\s+\.workbench-project-row\s*\{[\s\S]*gap:\s*6px;[\s\S]*padding-left:\s*5px;[\s\S]*padding-right:\s*5px;/
    );
    expect(css).toMatch(/\.quick-create__permission\s*>\s*\.studio-select\s*\{[\s\S]*max-width:\s*280px;/);
  });
});
