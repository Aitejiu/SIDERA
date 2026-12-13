// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import fs from 'node:fs';
import path from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkbenchSidebar } from '../src/app/WorkbenchSidebar.js';
import { ChatDraftHero } from '../src/features/chat/ChatDraftHero.js';
import { ChatHeaderBar } from '../src/features/chat/ChatHeaderBar.js';
import { clearChatDraft, clearNewChatDraftMeta } from '../src/features/chat/draft.js';
import type {
  ChatSummary,
  ChatWorkspaceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from '../src/features/chat/types.js';

const NOW = '2026-12-13T00:00:00.000Z';
const ROLE: RoleSummary = {
  roleId: '11111111-1111-4111-8111-111111111111',
  name: '全栈工程师',
  description: '负责研发与架构',
  instructions: '',
  runtimeConfigId: '22222222-2222-4222-8222-222222222222',
  revision: 1,
  createdAt: NOW,
  updatedAt: NOW,
  archived: false,
  resources: [],
  missing: [],
  runnable: true
};

const CONFIG: RuntimeConfigSummary = {
  runtimeConfigId: '22222222-2222-4222-8222-222222222222',
  name: 'Codex Default',
  description: '',
  runtimeId: '33333333-3333-4333-8333-333333333333',
  authSource: 'native_current',
  credentialIds: [],
  model: { providerId: 'codex', modelId: 'gpt-5' },
  revision: 1,
  createdAt: NOW,
  updatedAt: NOW,
  archived: false
};

const RUNTIME = {
  runtimeId: '33333333-3333-4333-8333-333333333333',
  kind: 'codex',
  executablePath: '/opt/bin/codex',
  version: '0.175.0',
  capabilities: {
    execution: { status: 'supported', constraints: { images: true } },
    metadata: { status: 'supported' }
  },
  registeredAt: NOW
} as RuntimeInstallation;

function makeChat(overrides: Partial<ChatSummary> & { chatId: string; title: string }): ChatSummary {
  return {
    roleId: ROLE.roleId,
    status: 'active',
    queuePaused: false,
    settings: {},
    revision: 1,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides
  };
}

function makeWorkspace(
  chatId: string,
  dir: string,
  repoRoot: string,
  branch: string,
  isWorktree: boolean
): ChatWorkspaceSummary {
  return {
    chatId,
    status: 'ready',
    workspaceDirectory: dir,
    directoryName: dir.split('/').at(-1) ?? dir,
    projectContextAuthorized: true,
    isGitRepo: true,
    git: {
      isGitRepo: true,
      branch,
      detached: false,
      headShortSha: 'abc1234',
      ahead: 0,
      behind: 0,
      worktreeRoot: dir,
      repoRoot,
      isWorktree,
      statusAvailable: true,
      dirtySummary: { modified: 0, added: 0, deleted: 0, renamed: 0, untracked: 0, conflicted: 0 },
      changedFiles: [],
      changedFilesTruncated: false
    }
  } as ChatWorkspaceSummary;
}

afterEach(() => {
  cleanup();
  clearChatDraft('__new__');
  clearNewChatDraftMeta();
  vi.restoreAllMocks();
});

describe('CLI-TOPIC-M4 GUI three-tier topic/subtopic/title & draft auto_initial', () => {
  it('renders same-worktree multi-subtopic lanes, cross-worktree branch hint, inline topic/subtopic group renaming, and chat context actions', async () => {
    const user = userEvent.setup();
    const onRenameTopicGroup = vi.fn();
    const onUpdateChatMetadata = vi.fn().mockResolvedValue(undefined);
    const onSummarizeChatTitle = vi.fn().mockResolvedValue(undefined);
    const onNewChatInTopic = vi.fn();

    const chat1 = makeChat({
      chatId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      title: '设计评审会',
      directory: '/repos/taskpulse',
      topic: 'TaskPulse v0.3 多端编排',
      subtopic: '需求与架构评审',
      updatedAt: '2026-12-13T03:00:00.000Z'
    });
    const chat2 = makeChat({
      chatId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
      title: '补齐 E2E 回归',
      directory: '/repos/taskpulse',
      topic: 'TaskPulse v0.3 多端编排',
      subtopic: '回归测试与文档',
      updatedAt: '2026-12-13T02:00:00.000Z'
    });
    const chat3 = makeChat({
      chatId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
      title: '登录刷新修复',
      directory: '/repos/taskpulse-wt-auth',
      topic: 'TaskPulse v0.3 多端编排',
      subtopic: '认证改造',
      updatedAt: '2026-12-13T01:00:00.000Z'
    });

    const workspaceByChatId: Record<string, ChatWorkspaceSummary> = {
      [chat1.chatId]: makeWorkspace(chat1.chatId, '/repos/taskpulse', '/repos/taskpulse', 'main', false),
      [chat2.chatId]: makeWorkspace(chat2.chatId, '/repos/taskpulse', '/repos/taskpulse', 'main', false),
      [chat3.chatId]: makeWorkspace(
        chat3.chatId,
        '/repos/taskpulse-wt-auth',
        '/repos/taskpulse',
        'feat/auth-lane',
        true
      )
    };

    const { container } = render(
      <WorkbenchSidebar
        active="chats"
        chats={[chat1, chat2, chat3]}
        roles={[ROLE]}
        configs={[CONFIG]}
        runtimes={[RUNTIME]}
        workspaceByChatId={workspaceByChatId}
        grouping="by-project"
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
        onRenameTopicGroup={onRenameTopicGroup}
        onUpdateChatMetadata={onUpdateChatMetadata}
        onSummarizeChatTitle={onSummarizeChatTitle}
        onNewChatInTopic={onNewChatInTopic}
      />
    );

    // Primary topic header renders custom topic name
    expect(container.querySelector('.workbench-project-group__name')).toHaveTextContent(
      'TaskPulse v0.3 多端编排'
    );

    // Same worktree splits into distinct subtopic lanes + cross-worktree shows physical branch hint
    const lanes = [...container.querySelectorAll('.workbench-branch-group')];
    expect(lanes).toHaveLength(3);
    const laneNames = lanes.map(
      (lane) => lane.querySelector('.workbench-branch-group__name')?.textContent
    );
    expect(laneNames).toEqual(
      expect.arrayContaining(['需求与架构评审', '回归测试与文档', '认证改造'])
    );
    const authLane = lanes.find(
      (lane) => lane.querySelector('.workbench-branch-group__name')?.textContent === '认证改造'
    )!;
    expect(authLane.querySelector('.workbench-branch-group__physical-branch')).toHaveTextContent(
      '🌿 feat/auth-lane'
    );

    // Clicking '+' on subtopic lane prefills directory + topic + subtopic
    await user.click(screen.getByRole('button', { name: '在子话题 认证改造 新建对话' }));
    expect(onNewChatInTopic).toHaveBeenCalledWith({
      directory: '/repos/taskpulse-wt-auth',
      topic: 'TaskPulse v0.3 多端编排',
      subtopic: '认证改造'
    });

    // Inline rename primary topic header via right-click context menu
    fireEvent.contextMenu(screen.getByRole('button', { name: /^TaskPulse v0\.3 多端编排/ }));
    await user.click(screen.getByRole('menuitem', { name: '重命名主话题' }));
    const topicInput = screen.getByRole('textbox', {
      name: '重命名主话题 TaskPulse v0.3 多端编排'
    });
    await user.clear(topicInput);
    await user.type(topicInput, 'TaskPulse v0.4{Enter}');
    expect(onRenameTopicGroup).toHaveBeenCalledWith({
      scope: 'topic',
      chatIds: [chat1.chatId, chat2.chatId, chat3.chatId],
      toValue: 'TaskPulse v0.4',
      projectDirectory: '/repos/taskpulse'
    });

    // Inline rename subtopic header via right-click context menu
    fireEvent.contextMenu(screen.getByRole('button', { name: /^需求与架构评审/ }));
    await user.click(screen.getByRole('menuitem', { name: '重命名子话题' }));
    const subtopicInput = screen.getByRole('textbox', { name: '重命名子话题 需求与架构评审' });
    await user.clear(subtopicInput);
    await user.type(subtopicInput, '架构定稿{Enter}');
    expect(onRenameTopicGroup).toHaveBeenCalledWith({
      scope: 'subtopic',
      chatIds: [chat1.chatId],
      toValue: '架构定稿',
      projectDirectory: '/repos/taskpulse'
    });

    // Chat context menu: 设置主话题 / 子话题 & 智能总结标题
    fireEvent.contextMenu(screen.getByText('设计评审会'));
    const menu = screen.getByRole('menu', { name: '设计评审会 的会话操作' });
    expect(within(menu).getByRole('menuitem', { name: '重命名对话' })).toBeInTheDocument();
    await user.click(within(menu).getByRole('menuitem', { name: '智能总结标题' }));
    expect(onSummarizeChatTitle).toHaveBeenCalledWith(chat1.chatId);

    fireEvent.contextMenu(screen.getByText('设计评审会'));
    const menu2 = screen.getByRole('menu', { name: '设计评审会 的会话操作' });
    await user.click(within(menu2).getByRole('menuitem', { name: '设置主话题 / 子话题' }));
    const dialog = screen.getByRole('dialog', { name: '设置主话题 / 子话题' });
    const topicField = within(dialog).getByLabelText('主话题');
    const subField = within(dialog).getByLabelText('子话题');
    await user.clear(topicField);
    await user.type(topicField, '新主话题');
    await user.clear(subField);
    await user.type(subField, '新子话题');
    await user.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(onUpdateChatMetadata).toHaveBeenCalledWith(chat1.chatId, {
        topic: '新主话题',
        subtopic: '新子话题'
      })
    );
  });

  it('supports active chat topbar click-to-edit and topbar menu rename/topics/summarize-title while preserving exact menuitem contract', async () => {
    const user = userEvent.setup();
    const chat = makeChat({
      chatId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
      title: '原顶栏对话名',
      directory: '/repos/sidera',
      topic: 'SIDERA',
      subtopic: '顶栏交互'
    });
    const onChatChanged = vi.fn();
    const onUpdateChatMetadata = vi.fn(async (_id, patch) => ({
      ...chat,
      topic: patch.topic ?? undefined,
      subtopic: patch.subtopic ?? undefined,
      revision: chat.revision + 1
    }));
    const onSummarizeChatTitle = vi.fn(async () => ({
      ...chat,
      title: '顶栏自动总结标题',
      titleSource: 'auto_summary' as const,
      revision: chat.revision + 1
    }));
    const onMenuOpenChange = vi.fn();

    const baseProps = {
      chat,
      role: ROLE,
      headerRuntime: RUNTIME,
      projectLabel: 'sidera',
      workspaceSummary: makeWorkspace(chat.chatId, '/repos/sidera', '/repos/sidera', 'main', false),
      workspaceDrawerOpen: false,
      workspaceTab: 'files' as const,
      workspaceFilePreviewOpen: false,
      latestTurnDiff: null,
      turnDiffReview: null,
      gitDirtyCount: 0,
      workspaceToggleRef: createRef<HTMLButtonElement>(),
      onToggleWorkspaceFiles: vi.fn(),
      onOpenWorkspaceTab: vi.fn(),
      onToggleTurnDiff: vi.fn(),
      directorySuggestions: [],
      directorySuggestionsState: 'idle' as const,
      dirSwitchBlockedReason: null,
      onRequestDirectorySuggestions: vi.fn(),
      onSelectDirectory: vi.fn(async () => true),
      menuOpen: true,
      menuRef: createRef<HTMLDivElement>(),
      menuTriggerRef: createRef<HTMLButtonElement>(),
      onMenuOpenChange,
      onMenuKeyDown: vi.fn(),
      onOpenRolePicker: vi.fn(),
      roleSwitchBlocked: false,
      settingsOpen: false,
      onOpenTrajectory: vi.fn(),
      unknown: false,
      onReconcile: vi.fn(),
      onArchive: vi.fn(),
      onExportMarkdown: vi.fn(),
      onUpdateChatMetadata,
      onSummarizeChatTitle,
      onChatChanged,
      onError: vi.fn()
    };

    render(<ChatHeaderBar {...baseProps} />);
    const menu = screen.getByRole('menu');
    // Existing test contract: exact name '重命名' stays absent; new item is '重命名对话'
    expect(within(menu).queryByRole('menuitem', { name: '重命名' })).toBeNull();
    expect(within(menu).getByRole('menuitem', { name: '重命名对话' })).toBeInTheDocument();

    // Trigger '智能总结标题'
    await user.click(within(menu).getByRole('menuitem', { name: '智能总结标题' }));
    await waitFor(() => expect(onSummarizeChatTitle).toHaveBeenCalledWith(chat.chatId));
    expect(onChatChanged).toHaveBeenCalledWith(
      expect.objectContaining({ title: '顶栏自动总结标题' })
    );

    // Trigger '设置主话题 / 子话题'
    await user.click(within(menu).getByRole('menuitem', { name: '设置主话题 / 子话题' }));
    const dialog = screen.getByRole('dialog', { name: '设置主话题 / 子话题' });
    expect(within(dialog).getByLabelText('主话题')).toHaveAttribute('name', 'topic');
    expect(within(dialog).getByLabelText('主话题')).toHaveAttribute('autocomplete', 'off');
    expect(within(dialog).getByLabelText('子话题')).toHaveAttribute('name', 'subtopic');
    expect(within(dialog).getByLabelText('子话题')).toHaveAttribute('autocomplete', 'off');
    const headerResetBtn = within(dialog).getByRole('button', { name: '恢复默认' });
    expect(headerResetBtn).toHaveClass('chat-topic-dialog__reset');
    expect(headerResetBtn).toBeEnabled();
    await user.click(headerResetBtn);
    expect(headerResetBtn).toBeDisabled();
    await user.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(onUpdateChatMetadata).toHaveBeenCalledWith(chat.chatId, {
        topic: null,
        subtopic: null
      })
    );

    // Trigger '重命名对话' -> opens inline title input & Esc cancels
    await user.click(within(menu).getByRole('menuitem', { name: '重命名对话' }));
    const titleInput = screen.getByRole('textbox', { name: '聊天标题' });
    expect(titleInput).toHaveValue('原顶栏对话名');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('textbox', { name: '聊天标题' })).toBeNull();
  });

  it('sends topic, subtopic, and titleSource=auto_initial on real HTTP wire from ChatDraftHero', async () => {
    const user = userEvent.setup();
    const capturedBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const createdChat = makeChat({
      chatId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
      title: '梳理多端编排方案',
      titleSource: 'auto_initial',
      directory: '/repos/taskpulse',
      topic: 'TaskPulse v0.3',
      subtopic: '需求评审'
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const bodyText = typeof init?.body === 'string' ? init.body : undefined;
      if (bodyText !== undefined) {
        capturedBodies.push({ url, body: JSON.parse(bodyText) as Record<string, unknown> });
      }
      if (url.endsWith('/api/chats') && init?.method === 'POST') {
        return new Response(JSON.stringify({ data: createdChat }), {
          status: 201,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (url.includes('/inputs') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            data: { inputId: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1', chatId: createdChat.chatId, status: 'accepted' }
          }),
          { status: 201, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ data: { entries: [], relativePath: '', totalEntries: 0, truncated: false } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    });

    const onCreated = vi.fn();
    render(
      <ChatDraftHero
        roles={[ROLE]}
        configs={[CONFIG]}
        runtimes={[RUNTIME]}
        initialRoleId={ROLE.roleId}
        initialDirectory="/repos/taskpulse"
        initialTopic="TaskPulse v0.3"
        initialSubtopic="需求评审"
        loading={false}
        error={null}
        onCreated={onCreated}
        onCancel={vi.fn()}
      />
    );

    expect(screen.getByText('主话题：TaskPulse v0.3')).toBeInTheDocument();
    expect(screen.getByText('子话题：需求评审')).toBeInTheDocument();

    const composer = screen.getByRole('textbox', { name: `给 ${ROLE.name} 发消息` });
    await user.type(composer, '梳理多端编排方案{Enter}');

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(createdChat));
    const createCall = capturedBodies.find((entry) => entry.url.endsWith('/api/chats'));
    expect(createCall).toBeDefined();
    expect(createCall!.body).toMatchObject({
      roleId: ROLE.roleId,
      directory: '/repos/taskpulse',
      topic: 'TaskPulse v0.3',
      subtopic: '需求评审',
      titleSource: 'auto_initial'
    });
  });

  it('M4-R1-02 / QA-02: detaches parented child chats with explicit distinct subtopics into 4 independent lanes while keeping non-subtopic children nested and excluded from parent lane rename chatIds', async () => {
    const user = userEvent.setup();
    const onRenameTopicGroup = vi.fn();

    const managerChat = makeChat({
      chatId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
      title: '任务统计、周报导出与发布验收',
      directory: '/repos/pulseboard',
      topic: 'PulseBoard v0.2 迭代',
      subtopic: '总控调度台',
      updatedAt: '2026-12-13T05:00:00.000Z'
    });
    const architectChild = makeChat({
      chatId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2',
      parentChatId: managerChat.chatId,
      title: '发布清单与架构评审',
      directory: '/repos/pulseboard',
      topic: 'PulseBoard v0.2 迭代',
      subtopic: '架构与发布清单',
      updatedAt: '2026-12-13T04:00:00.000Z'
    });
    const statsChild = makeChat({
      chatId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee3',
      parentChatId: managerChat.chatId,
      title: '实现优先级与逾期统计',
      directory: '/repos/pulseboard-wt-stats',
      topic: 'PulseBoard v0.2 迭代',
      subtopic: '优先级与逾期统计',
      updatedAt: '2026-12-13T03:00:00.000Z'
    });
    const cliChild = makeChat({
      chatId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee4',
      parentChatId: managerChat.chatId,
      title: '实现 Markdown 周报导出',
      directory: '/repos/pulseboard-wt-md',
      topic: 'PulseBoard v0.2 迭代',
      subtopic: 'Markdown 周报导出',
      updatedAt: '2026-12-13T02:00:00.000Z'
    });
    // A child WITHOUT explicit subtopic on another branch stays nested under managerChat
    // (preserving ux-ws-fix-1 contract) and must NOT be swept into manager lane rename chatIds.
    const nestedHelperChild = makeChat({
      chatId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee5',
      parentChatId: managerChat.chatId,
      title: '辅助核对子任务',
      directory: '/repos/pulseboard-wt-helper',
      topic: 'PulseBoard v0.2 迭代',
      updatedAt: '2026-12-13T01:00:00.000Z'
    });

    const workspaceByChatId: Record<string, ChatWorkspaceSummary> = {
      [managerChat.chatId]: makeWorkspace(
        managerChat.chatId,
        '/repos/pulseboard',
        '/repos/pulseboard',
        'main',
        false
      ),
      [architectChild.chatId]: makeWorkspace(
        architectChild.chatId,
        '/repos/pulseboard',
        '/repos/pulseboard',
        'main',
        false
      ),
      [statsChild.chatId]: makeWorkspace(
        statsChild.chatId,
        '/repos/pulseboard-wt-stats',
        '/repos/pulseboard',
        'feat/priority-stats',
        true
      ),
      [cliChild.chatId]: makeWorkspace(
        cliChild.chatId,
        '/repos/pulseboard-wt-md',
        '/repos/pulseboard',
        'feat/weekly-md',
        true
      ),
      [nestedHelperChild.chatId]: makeWorkspace(
        nestedHelperChild.chatId,
        '/repos/pulseboard-wt-helper',
        '/repos/pulseboard',
        'feat/helper-check',
        true
      )
    };

    const { container } = render(
      <WorkbenchSidebar
        active="chats"
        chats={[managerChat, architectChild, statsChild, cliChild, nestedHelperChild]}
        roles={[ROLE]}
        configs={[CONFIG]}
        runtimes={[RUNTIME]}
        workspaceByChatId={workspaceByChatId}
        grouping="by-project"
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
        onRenameTopicGroup={onRenameTopicGroup}
      />
    );

    const lanes = [...container.querySelectorAll('.workbench-branch-group')];
    expect(lanes).toHaveLength(4);
    const laneNames = lanes.map(
      (lane) => lane.querySelector('.workbench-branch-group__name')?.textContent
    );
    expect(laneNames).toEqual(
      expect.arrayContaining([
        '总控调度台',
        '架构与发布清单',
        '优先级与逾期统计',
        'Markdown 周报导出'
      ])
    );

    // Manager lane keeps visible subtree count = 2 (managerChat + nestedHelperChild)
    const managerLane = lanes.find(
      (lane) => lane.querySelector('.workbench-branch-group__name')?.textContent === '总控调度台'
    )!;
    expect(managerLane.querySelector('.workbench-branch-group__count')).toHaveTextContent('2');

    // Cross-worktree explicit subtopic lanes show compact physical branch hints
    const statsLane = lanes.find(
      (lane) =>
        lane.querySelector('.workbench-branch-group__name')?.textContent === '优先级与逾期统计'
    )!;
    const statsBadge = statsLane.querySelector('.workbench-branch-group__physical-branch')!;
    expect(statsBadge).toHaveAttribute('title', '物理 Git 分支：feat/priority-stats');
    expect(statsBadge).toHaveTextContent('🌿 feat/prio…-stats');
    const cliLane = lanes.find(
      (lane) =>
        lane.querySelector('.workbench-branch-group__name')?.textContent === 'Markdown 周报导出'
    )!;
    expect(cliLane.querySelector('.workbench-branch-group__physical-branch')).toHaveTextContent(
      '🌿 feat/weekly-md'
    );

    // Renaming Manager's lane ONLY passes [managerChat.chatId], NEVER touching detached subtopic
    // children or the cross-branch nestedHelperChild!
    fireEvent.contextMenu(screen.getByRole('button', { name: /^总控调度台/ }));
    await user.click(screen.getByRole('menuitem', { name: '重命名子话题' }));
    const laneInput = screen.getByRole('textbox', { name: '重命名子话题 总控调度台' });
    await user.clear(laneInput);
    await user.type(laneInput, '调度总控 v2{Enter}');
    expect(onRenameTopicGroup).toHaveBeenCalledWith({
      scope: 'subtopic',
      chatIds: [managerChat.chatId],
      toValue: '调度总控 v2',
      projectDirectory: '/repos/pulseboard'
    });
  });

  it('CLI-TOPIC-M4-UX-01: renders GitBranch icon (without 🌿) for non-worktree main subtopics, applies two-row grid/UI-font classes, and avoids premature truncation', () => {
    const mainChat = makeChat({
      chatId: 'ffffffff-ffff-4fff-8fff-fffffffffff1',
      title: '主干总控任务',
      directory: '/repos/pulseboard',
      topic: 'PulseBoard v0.2 迭代',
      subtopic: '主干发布与跨工作树总控调度台',
      updatedAt: '2026-12-13T05:00:00.000Z'
    });
    const wtChat = makeChat({
      chatId: 'ffffffff-ffff-4fff-8fff-fffffffffff2',
      title: '周报导出任务',
      directory: '/repos/pulseboard-wt-md',
      topic: 'PulseBoard v0.2 迭代',
      subtopic: 'Markdown 周报导出',
      updatedAt: '2026-12-13T04:00:00.000Z'
    });

    const workspaceByChatId: Record<string, ChatWorkspaceSummary> = {
      [mainChat.chatId]: makeWorkspace(
        mainChat.chatId,
        '/repos/pulseboard',
        '/repos/pulseboard',
        'main',
        false
      ),
      [wtChat.chatId]: makeWorkspace(
        wtChat.chatId,
        '/repos/pulseboard-wt-md',
        '/repos/pulseboard',
        'feat/weekly-md',
        true
      )
    };

    const { container } = render(
      <WorkbenchSidebar
        active="chats"
        chats={[mainChat, wtChat]}
        roles={[ROLE]}
        configs={[CONFIG]}
        runtimes={[RUNTIME]}
        workspaceByChatId={workspaceByChatId}
        grouping="by-project"
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
        onRenameTopicGroup={vi.fn()}
      />
    );

    const lanes = [...container.querySelectorAll('.workbench-branch-group')];
    expect(lanes).toHaveLength(2);

    const mainLane = lanes.find((lane) =>
      lane.querySelector('.workbench-branch-group__name')?.textContent?.includes('总控调度台')
    )!;
    const mainToggle = mainLane.querySelector('.workbench-branch-group__toggle')!;
    const mainName = mainLane.querySelector('.workbench-branch-group__name')!;
    const mainBadge = mainLane.querySelector('.workbench-branch-group__physical-branch')!;
    expect(mainToggle).toHaveClass('has-branch-hint');
    expect(mainName).toHaveClass('is-subtopic');
    expect(mainName).toHaveTextContent('主干发布与跨工作树总控调度台');
    expect(mainBadge).toHaveAttribute('title', '物理 Git 分支：main');
    expect(mainBadge).toHaveTextContent('main');
    expect(mainBadge.textContent).not.toContain('🌿');
    expect(mainBadge.querySelector('svg')).not.toBeNull();

    const wtLane = lanes.find(
      (lane) =>
        lane.querySelector('.workbench-branch-group__name')?.textContent === 'Markdown 周报导出'
    )!;
    const wtBadge = wtLane.querySelector('.workbench-branch-group__physical-branch')!;
    expect(wtLane.querySelector('.workbench-branch-group__toggle')).toHaveClass('has-branch-hint');
    expect(wtBadge).toHaveTextContent('🌿 feat/weekly-md');
    expect(wtBadge.querySelector('svg')).toBeNull();

    // CSS contracts for UX-01..03
    const css = fs.readFileSync(
      path.resolve(__dirname, '../src/styles/editorial-studio.css'),
      'utf8'
    );
    expect(css).toMatch(
      /\.workbench-project-group__header:hover \.workbench-project-group__toggle,[\s\S]*?padding-right:\s*28px;/
    );
    expect(css).toMatch(
      /\.workbench-branch-group__header:hover \.workbench-branch-group__toggle,[\s\S]*?padding-right:\s*28px;/
    );
    expect(css).toMatch(/\.workbench-branch-group__toggle\.has-branch-hint\s*\{[\s\S]*?display:\s*grid;/);
    expect(css).toMatch(/\.workbench-branch-group__physical-branch\s*\{[\s\S]*?max-width:\s*100%;/);
    expect(css).not.toMatch(/\.workbench-branch-group__physical-branch\s*\{[^}]*max-width:\s*112px;/);
    expect(css).toMatch(/\.inline-title-input\s*\{[^}]*border:\s*1px solid var\(--control-border\);/);
    expect(css).toMatch(/\.chat-draft-hero__topic-pill\s*\{[^}]*min-height:\s*var\(--control-h-sm\);/);
  });

  it('CLI-TOPIC-M4-UX-02: clicking inline rename reset after typing triggers toValue=null once (not premature pointerdown submit) and restores toggle focus', async () => {
    const user = userEvent.setup();
    const onRenameTopicGroup = vi.fn();

    const chat = makeChat({
      chatId: '12121212-1212-4121-8121-121212121212',
      title: '测试会话',
      directory: '/repos/taskpulse',
      topic: 'TaskPulse v0.3 多端编排',
      subtopic: '需求与架构评审',
      updatedAt: '2026-12-13T05:00:00.000Z'
    });

    const workspaceByChatId: Record<string, ChatWorkspaceSummary> = {
      [chat.chatId]: makeWorkspace(chat.chatId, '/repos/taskpulse', '/repos/taskpulse', 'main', false)
    };

    const { container } = render(
      <WorkbenchSidebar
        active="chats"
        chats={[chat]}
        roles={[ROLE]}
        configs={[CONFIG]}
        runtimes={[RUNTIME]}
        workspaceByChatId={workspaceByChatId}
        grouping="by-project"
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
        onRenameTopicGroup={onRenameTopicGroup}
      />
    );

    // 1. Primary topic inline rename -> type new text -> fire real capture pointerdown + click on reset button
    fireEvent.contextMenu(screen.getByRole('button', { name: /^TaskPulse v0\.3 多端编排/ }));
    await user.click(screen.getByRole('menuitem', { name: '重命名主话题' }));
    const topicInput = screen.getByRole('textbox', {
      name: '重命名主话题 TaskPulse v0.3 多端编排'
    });
    await user.clear(topicInput);
    await user.type(topicInput, '临时草稿主话题');

    const topicResetBtn = screen.getByRole('button', { name: '恢复默认主话题' });
    expect(topicResetBtn).toHaveAttribute('data-inline-rename-action', 'true');
    fireEvent.pointerDown(topicResetBtn);
    await user.click(topicResetBtn);

    expect(onRenameTopicGroup).toHaveBeenCalledTimes(1);
    expect(onRenameTopicGroup).toHaveBeenCalledWith({
      scope: 'topic',
      chatIds: [chat.chatId],
      toValue: null,
      projectDirectory: '/repos/taskpulse'
    });
    await waitFor(() => {
      const topicToggle = container.querySelector<HTMLButtonElement>('[data-topic-toggle-key]');
      expect(topicToggle).not.toBeNull();
      expect(document.activeElement).toBe(topicToggle);
    });

    // 2. Subtopic inline rename -> type new text -> fire real capture pointerdown + click on reset button
    onRenameTopicGroup.mockClear();
    fireEvent.contextMenu(screen.getByRole('button', { name: /^需求与架构评审/ }));
    await user.click(screen.getByRole('menuitem', { name: '重命名子话题' }));
    const subtopicInput = screen.getByRole('textbox', { name: '重命名子话题 需求与架构评审' });
    await user.clear(subtopicInput);
    await user.type(subtopicInput, '临时草稿子话题');

    const subtopicResetBtn = screen.getByRole('button', { name: '恢复默认分支名' });
    expect(subtopicResetBtn).toHaveAttribute('data-inline-rename-action', 'true');
    fireEvent.pointerDown(subtopicResetBtn);
    await user.click(subtopicResetBtn);

    expect(onRenameTopicGroup).toHaveBeenCalledTimes(1);
    expect(onRenameTopicGroup).toHaveBeenCalledWith({
      scope: 'subtopic',
      chatIds: [chat.chatId],
      toValue: null,
      projectDirectory: '/repos/taskpulse'
    });
    await waitFor(() => {
      const branchToggle = container.querySelector<HTMLButtonElement>('[data-branch-toggle-key]');
      expect(branchToggle).not.toBeNull();
      expect(document.activeElement).toBe(branchToggle);
    });

    // 3. Escape cancels without submitting and restores focus to toggle
    onRenameTopicGroup.mockClear();
    fireEvent.contextMenu(screen.getByRole('button', { name: /^需求与架构评审/ }));
    await user.click(screen.getByRole('menuitem', { name: '重命名子话题' }));
    await user.keyboard('{Escape}');
    expect(onRenameTopicGroup).not.toHaveBeenCalled();
    await waitFor(() => {
      const branchToggle = container.querySelector<HTMLButtonElement>('[data-branch-toggle-key]');
      expect(branchToggle).not.toBeNull();
      expect(document.activeElement).toBe(branchToggle);
    });
  });

  it('CLI-TOPIC-M4-UX-03: topic dialogs set name/autocomplete, disable reset when both fields are empty, and guard Esc while busy', async () => {
    const user = userEvent.setup();
    let resolveSave: (() => void) | undefined;
    const onUpdateChatMetadata = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve;
        })
    );

    const chat = makeChat({
      chatId: '34343434-3434-4343-8343-343434343434',
      title: '弹窗表单检查',
      directory: '/repos/taskpulse',
      topic: '主话题 A',
      subtopic: '子话题 B'
    });

    render(
      <WorkbenchSidebar
        active="chats"
        chats={[chat]}
        roles={[ROLE]}
        configs={[CONFIG]}
        runtimes={[RUNTIME]}
        workspaceByChatId={{
          [chat.chatId]: makeWorkspace(chat.chatId, '/repos/taskpulse', '/repos/taskpulse', 'main', false)
        }}
        grouping="by-project"
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
        onUpdateChatMetadata={onUpdateChatMetadata}
      />
    );

    fireEvent.contextMenu(screen.getByText('弹窗表单检查'));
    const menu = screen.getByRole('menu', { name: '弹窗表单检查 的会话操作' });
    await user.click(within(menu).getByRole('menuitem', { name: '设置主话题 / 子话题' }));

    const dialog = screen.getByRole('dialog', { name: '设置主话题 / 子话题' });
    const topicField = within(dialog).getByLabelText('主话题');
    const subtopicField = within(dialog).getByLabelText('子话题');
    expect(topicField).toHaveAttribute('name', 'topic');
    expect(topicField).toHaveAttribute('autocomplete', 'off');
    expect(subtopicField).toHaveAttribute('name', 'subtopic');
    expect(subtopicField).toHaveAttribute('autocomplete', 'off');

    const resetBtn = within(dialog).getByRole('button', { name: '恢复默认' });
    expect(resetBtn).toHaveClass('chat-topic-dialog__reset');
    expect(resetBtn).toBeEnabled();
    await user.click(resetBtn);
    expect(resetBtn).toBeDisabled();

    // Trigger save and verify Dialog busy blocks Escape dismissal while saving
    await user.click(within(dialog).getByRole('button', { name: '保存' }));
    await user.keyboard('{Escape}');
    expect(screen.getByRole('dialog', { name: '设置主话题 / 子话题' })).toBeInTheDocument();

    resolveSave?.();
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '设置主话题 / 子话题' })).toBeNull()
    );
  });
});
