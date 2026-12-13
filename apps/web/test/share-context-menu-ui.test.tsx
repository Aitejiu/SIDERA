// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { useState } from 'react';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkbenchSidebar } from '../src/app/WorkbenchSidebar.js';
import { ChatComposer } from '../src/features/chat/ChatComposer.js';
import { ChatWorkspace } from '../src/features/chat/ChatWorkspace.js';
import { ChatWorkspaceDrawer } from '../src/features/chat/ChatWorkspaceDrawer.js';
import type {
  ChatSummary,
  ChatWorkspaceSummary,
  ResourceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeDiscoveryResult,
  SkillPackageManifest
} from '../src/features/chat/types.js';
import { RolesPage } from '../src/features/roles/RolesPage.js';
import { SkillsPage } from '../src/features/skills/SkillsPage.js';
import {
  ConversationShareMessageBlock,
  ProjectTaskSpacePage,
  composeStagedShareOutgoingText,
  parseConversationShareMessage,
  resetStagedShareDraftsForTests,
  resetTaskSpaceClientCacheForTests,
  setStagedShareDraft,
  type ProjectTaskBoardResponse,
  type TaskItemView,
  type TaskShare
} from '../src/features/task-space/index.js';

const NOW = '2026-12-14T00:15:00.000Z';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' }
  });
}

const MANAGER_ROLE: RoleSummary = {
  roleId: '11111111-1111-4111-8111-111111111111',
  name: '架构师 Manager',
  description: '统筹需求与架构拆解',
  instructions: '',
  runtimeConfigId: 'cfg-1',
  revision: 1,
  createdAt: NOW,
  updatedAt: NOW,
  archived: false,
  resources: [],
  missing: [],
  runnable: true
};

const CODER_ROLE: RoleSummary = {
  roleId: '22222222-2222-4222-8222-222222222222',
  name: '全栈开发',
  description: '实现功能与测试',
  instructions: '',
  runtimeConfigId: 'cfg-1',
  revision: 1,
  createdAt: NOW,
  updatedAt: NOW,
  archived: false,
  resources: [],
  missing: [],
  runnable: true
};

const CONFIG: RuntimeConfigSummary = {
  runtimeConfigId: 'cfg-1',
  name: '默认配置',
  runtimeId: 'rt-1',
  model: { providerId: 'google', modelId: 'gemini-4-neon' },
  revision: 1,
  createdAt: NOW,
  updatedAt: NOW,
  archived: false,
  missing: [],
  runnable: true
};

const DISCOVERY: RuntimeDiscoveryResult = {
  observedAt: NOW,
  status: 'complete',
  candidates: []
};

const SKILL_MANIFEST: SkillPackageManifest = {
  format: 'sidera-skill-v1',
  root: 'SKILL.md',
  files: [
    {
      path: 'SKILL.md',
      encoding: 'utf8',
      mediaType: 'text/markdown',
      size: 64,
      sha256: 'sha256:skill'
    }
  ],
  totalBytes: 64,
  packageHash: 'sha256:pkg'
};

function makeChat(overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    chatId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    title: '重试超时排查讨论',
    roleId: MANAGER_ROLE.roleId,
    directory: '/repos/sidera',
    status: 'active',
    revision: 2,
    settings: {},
    queuePaused: false,
    pendingInputs: 0,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides
  };
}

function makeShare(overrides: Partial<TaskShare> = {}): TaskShare {
  return {
    shareId: 'shr_aabbccdd1122',
    projectKey: '/repos/sidera',
    taskId: null,
    targetKind: 'chat',
    targetChatId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    sourceChatId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    sourceTitle: '重试超时排查讨论',
    mode: 'summary_and_index',
    title: '重试超时排查结论',
    summaryMarkdown: '1. 重试间隔过短导致网关限流。\n2. 建议改为指数退避并增加抖动。',
    selectedTurns: [],
    snapshotTurnCount: 4,
    searchable: true,
    createdBy: 'human',
    createdAt: NOW,
    revokedAt: null,
    ...overrides
  };
}

function makeTask(overrides: Partial<TaskItemView> = {}): TaskItemView {
  return {
    taskId: 'tsk_share_ctx_1',
    projectKey: '/repos/sidera',
    title: '实现独立对话分享块',
    category: 'feature',
    status: 'in_progress',
    needsMeReason: null,
    goalSummary: '统一人类与智能体的对话分享展示',
    progressSummary: '已完成后端协议与前端挂卡',
    ownerRoleId: CODER_ROLE.roleId,
    activeChatId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    branch: 'feat/share-and-context-menu',
    worktreeDir: '/repos/sidera',
    revision: 3,
    archived: false,
    createdAt: NOW,
    updatedAt: NOW,
    effectiveStatus: 'in_progress',
    effectiveNeedsMeReason: null,
    sessionDetached: false,
    ...overrides
  };
}

function makeBoard(tasks: readonly TaskItemView[]): ProjectTaskBoardResponse {
  return {
    space: {
      projectKey: '/repos/sidera',
      displayName: 'sidera',
      managerRoleId: MANAGER_ROLE.roleId,
      blackboardMarkdown: '# 共享黑板',
      revision: 1,
      createdAt: NOW,
      updatedAt: NOW
    },
    currentBranch: 'feat/share-and-context-menu',
    stats: {
      total: tasks.length,
      backlog: tasks.filter((t) => t.effectiveStatus === 'backlog').length,
      inProgress: tasks.filter((t) => t.effectiveStatus === 'in_progress').length,
      needsMe: tasks.filter((t) => t.effectiveStatus === 'needs_me').length,
      done: tasks.filter((t) => t.effectiveStatus === 'done').length
    },
    tasks,
    blackboardShares: []
  };
}

beforeEach(() => {
  resetTaskSpaceClientCacheForTests();
  resetStagedShareDraftsForTests();
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetTaskSpaceClientCacheForTests();
  resetStagedShareDraftsForTests();
});

describe('SHARE-CONTEXT-M1 Envelope Parser & Composer Helper', () => {
  it('parses structured human/agent envelopes, strips raw XML/UUID/CLI, and keeps legacy compatibility', () => {
    const structured = [
      '<sidera_conversation_share id="shr_0123456789ab" source_chat="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" source_title="登录 &amp; &quot;OAuth&quot; 排查" mode="summary_and_index" turns="6" searchable="true" sender="agent">',
      '已定位回调地址未转义导致的 401，建议统一走 URLSearchParams。',
      '',
      'On-demand history search authorized for this snapshot:',
      '- `sidera task search-shared shr_0123456789ab --query "<keywords>"`',
      '- `sidera task read-shared shr_0123456789ab --around <turnIndex> --radius 1`',
      '</sidera_conversation_share>',
      '',
      '请根据这份背景补齐单测并提交。'
    ].join('\n');

    const parsed = parseConversationShareMessage(structured);
    expect(parsed).not.toBeNull();
    expect(parsed!.shareId).toBe('shr_0123456789ab');
    expect(parsed!.sourceTitle).toBe('登录 & "OAuth" 排查');
    expect(parsed!.sender).toBe('agent');
    expect(parsed!.searchable).toBe(true);
    expect(parsed!.turnCount).toBe(6);
    expect(parsed!.trailingNote).toBe('请根据这份背景补齐单测并提交。');
    expect(parsed!.cleanBodyMarkdown).toContain('URLSearchParams');
    expect(parsed!.cleanBodyMarkdown).not.toContain('sidera task search-shared');
    expect(parsed!.cleanBodyMarkdown).not.toContain('shr_0123456789ab');

    const legacy = [
      '[SIDERA Shared Conversation: 旧版分享]',
      '- Source: 旧版源对话 (aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa)',
      '- Share ID: shr_legacy999 (summary_and_index, 3 turns snapshot)',
      '',
      '历史决策摘要正文。',
      '',
      'Retrieve detailed turns from the previous conversation on demand with:',
      '- `sidera task search-shared shr_legacy999 --query "<keywords>"`'
    ].join('\n');

    const parsedLegacy = parseConversationShareMessage(legacy);
    expect(parsedLegacy).not.toBeNull();
    expect(parsedLegacy!.legacy).toBe(true);
    expect(parsedLegacy!.shareId).toBe('shr_legacy999');
    expect(parsedLegacy!.sourceTitle).toBe('旧版源对话');
    expect(parsedLegacy!.searchable).toBe(true);
    expect(parsedLegacy!.cleanBodyMarkdown).toBe('历史决策摘要正文。');

    expect(parseConversationShareMessage('普通聊天文本')).toBeNull();
    expect(composeStagedShareOutgoingText('<sidera_conversation_share id="shr_1">hi</sidera_conversation_share>', '帮我接着做')).toBe(
      '<sidera_conversation_share id="shr_1">hi</sidera_conversation_share>\n\n帮我接着做'
    );
  });
});

describe('SHARE-CONTEXT-M1 End-to-End Share Stage-Draft -> Composer -> Message Block -> Reader Drawer', () => {
  it('stages a share card from sidebar right-click, composes outgoing envelope with note, renders clean card, and opens reader drawer', async () => {
    const user = userEvent.setup();
    const chatA = makeChat({
      chatId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      title: '重试超时排查讨论'
    });
    const chatB = makeChat({
      chatId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      title: '前端修复执行对话',
      roleId: CODER_ROLE.roleId
    });
    const shareObj = makeShare();
    const stagedEnvelope = [
      `<sidera_conversation_share id="${shareObj.shareId}" source_chat="${chatA.chatId}" source_title="${chatA.title}" mode="summary_and_index" turns="4" searchable="true" sender="human">`,
      shareObj.summaryMarkdown,
      '',
      'On-demand history search authorized for this snapshot:',
      `- \`sidera task search-shared ${shareObj.shareId} --query "<keywords>"\``,
      '</sidera_conversation_share>'
    ].join('\n');

    const sharePostBodies: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/api/task-space/shares/preview')) {
        return jsonResponse({
          ok: true,
          data: {
            sourceChatId: chatA.chatId,
            title: chatA.title,
            directory: chatA.directory,
            totalTurns: 2,
            summaryDraft: shareObj.summaryMarkdown,
            turns: [
              { turnIndex: 1, userText: '为什么会超时？', assistantText: '网关限流导致。', timestamp: NOW },
              { turnIndex: 2, userText: '怎么修？', assistantText: '改为指数退避。', timestamp: NOW }
            ]
          }
        });
      }
      if (url.includes('/api/task-space/summaries')) {
        return jsonResponse({ ok: true, data: [] });
      }
      if (url.endsWith('/api/task-space/shares') && method === 'POST') {
        sharePostBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return jsonResponse(
          {
            ok: true,
            data: {
              share: shareObj,
              targetChatId: chatB.chatId,
              stagedEnvelopeMarkdown: stagedEnvelope
            }
          },
          201
        );
      }
      if (url.endsWith(`/api/task-space/shares/${shareObj.shareId}`) && method === 'GET') {
        return jsonResponse({ ok: true, data: shareObj });
      }
      if (url.includes(`/api/task-space/shares/${shareObj.shareId}/search`)) {
        return jsonResponse({
          ok: true,
          data: {
            shareId: shareObj.shareId,
            query: '退避',
            hits: [{ shareId: shareObj.shareId, turnIndex: 2, snippet: 'Assistant: 改为指数退避。', rank: -1 }]
          }
        });
      }
      if (url.includes(`/api/task-space/shares/${shareObj.shareId}/turns`)) {
        return jsonResponse({
          ok: true,
          data: {
            shareId: shareObj.shareId,
            turns: [{ turnIndex: 2, userText: '怎么修？', assistantText: '改为指数退避。', timestamp: NOW }]
          }
        });
      }
      return jsonResponse({ ok: true, data: [] });
    });

    const onSelectChat = vi.fn();
    const sidebarView = render(
      <WorkbenchSidebar
        active="chats"
        chats={[chatA, chatB]}
        roles={[MANAGER_ROLE, CODER_ROLE]}
        activeChatId={chatA.chatId}
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
        onSelectChat={onSelectChat}
        onRenameChat={vi.fn()}
        onPinChat={vi.fn()}
        onArchiveChat={vi.fn()}
      />
    );

    // 1. Active chat rows have ZERO hover button clusters
    expect(sidebarView.container.querySelectorAll('.workbench-row-actions')).toHaveLength(0);

    // 2. Right-click Chat A -> top item is "分享到其他对话…"
    const chatABtn = screen.getByRole('button', { name: /重试超时排查讨论/ });
    fireEvent.contextMenu(chatABtn, { clientX: 120, clientY: 160 });
    const menu = await screen.findByRole('menu');
    const menuItems = within(menu).getAllByRole('menuitem');
    expect(menuItems[0]).toHaveTextContent('分享到其他对话…');

    await user.click(menuItems[0]!);
    const modal = await screen.findByRole('dialog', { name: '分享 / 转发对话' });
    await within(modal).findByLabelText('摘要内容（可按需修订）');

    // Target is pre-selected to chat and default delivery mode is stage_draft
    expect(
      within(modal).getByRole('button', { name: '放入目标输入框补充指令' })
    ).toHaveAttribute('aria-pressed', 'true');

    await user.click(within(modal).getByRole('combobox', { name: '选择已有目标对话' }));
    await user.click(await screen.findByRole('option', { name: /前端修复执行对话/ }));
    await user.click(within(modal).getByRole('button', { name: '确认分享' }));

    await waitFor(() => {
      expect(sharePostBodies).toHaveLength(1);
      expect(sharePostBodies[0]).toMatchObject({
        sourceChatId: chatA.chatId,
        targetKind: 'chat',
        targetChatId: chatB.chatId,
        deliveryMode: 'stage_draft'
      });
      expect(onSelectChat).toHaveBeenCalledWith(chatB);
    });
    sidebarView.unmount();

    // 3. Target Chat B composer renders StagedShareDraftSlot above textarea and combines note on submit
    const sentPayloads: string[] = [];
    const onSend = vi.fn(async (text: string) => {
      sentPayloads.push(text);
      return true;
    });

    function ComposerHarness() {
      const [composerText, setComposerText] = useState('');
      return (
        <ChatComposer
          chatId={chatB.chatId}
          draftStorageChatId={chatB.chatId}
          value={composerText}
          onChange={setComposerText}
          projectRefs={[]}
          onProjectRefsChange={vi.fn()}
          projectContext={null}
          draftUnsaved={false}
          attachments={[]}
          onFiles={vi.fn()}
          onRemoveAttachment={vi.fn()}
          onCheckAttachment={vi.fn()}
          onRetryAttachment={vi.fn()}
          onSend={onSend}
          onStop={vi.fn()}
          sending={false}
          stopping={false}
          running={false}
          disabled={false}
          error={null}
          blockedReason={null}
          roleName="全栈开发"
        />
      );
    }

    const composerView = render(<ComposerHarness />);

    expect(screen.getByRole('group', { name: `待发送对话分享：${chatA.title}` })).toBeVisible();
    const textarea = screen.getByRole('textbox');
    await user.type(textarea, '帮我按指数退避改一下');
    await user.click(screen.getByRole('button', { name: '发送消息' }));

    await waitFor(() => expect(sentPayloads).toHaveLength(1));
    const outgoing = sentPayloads[0]!;
    expect(outgoing).toContain(`<sidera_conversation_share id="${shareObj.shareId}"`);
    expect(outgoing).toContain('帮我按指数退避改一下');
    // Staged card cleared after successful submit
    expect(screen.queryByRole('group', { name: /待发送对话分享/ })).toBeNull();
    composerView.unmount();

    // 4. Message stream block hides raw XML/UUID/CLI and opens ShareBlockReaderDrawer on click
    const onOpenSourceChat = vi.fn();
    render(
      <ConversationShareMessageBlock
        rawText={outgoing}
        onOpenChat={onOpenSourceChat}
      />
    );

    const cardBtn = screen.getByRole('button', { name: `查看对话分享：${chatA.title}` });
    expect(cardBtn).toBeVisible();
    expect(document.body.textContent).not.toContain('<sidera_conversation_share');
    expect(document.body.textContent).not.toContain('sidera task search-shared');
    expect(document.body.textContent).not.toContain(shareObj.shareId);
    expect(document.body.textContent).not.toContain(chatA.chatId);
    expect(screen.getByText('帮我按指数退避改一下')).toBeVisible();

    await user.click(cardBtn);
    const reader = await screen.findByRole('dialog', { name: /对话分享详情/ });
    expect(within(reader).getByText(/重试间隔过短导致网关限流/)).toBeVisible();

    // Search inside reader drawer
    const searchInput = within(reader).getByLabelText('检索分享对话原文');
    await user.type(searchInput, '退避');
    await user.click(within(reader).getByRole('button', { name: '搜索' }));
    expect(await within(reader).findByText(/助手：改为指数退避/)).toBeVisible();

    // Jump to source chat
    await user.click(within(reader).getByRole('button', { name: '跳转到原对话' }));
    expect(onOpenSourceChat).toHaveBeenCalledWith(chatA.chatId);
  });

  it('shows revoked notice cleanly when GET /api/task-space/shares/:shareId returns 410', async () => {
    const user = userEvent.setup();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(
        { ok: false, error: { code: 'share_revoked', message: 'Share has been revoked.' } },
        410
      )
    );
    const raw =
      '<sidera_conversation_share id="shr_revoked123" source_chat="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" source_title="敏感会话" mode="summary_and_index" turns="2" searchable="true" sender="agent">\n旧摘要\n</sidera_conversation_share>';

    render(<ConversationShareMessageBlock rawText={raw} />);
    expect(screen.getByText('由智能体分享')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '查看对话分享：敏感会话' }));
    const reader = await screen.findByRole('dialog');
    expect(await within(reader).findByRole('alert')).toHaveTextContent('已被吊销');
    expect(within(reader).queryByLabelText('检索分享对话原文')).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('SHARE-CONTEXT-M1 All 5 Right-Click Context Menu Surfaces', () => {
  it('Surface ① & ② (WorkbenchSidebar): keeps only + on headers, clamps menu to viewport, returns focus on Escape, and opens task space / subtopic actions', async () => {
    const user = userEvent.setup();
    const onOpenTaskSpace = vi.fn();
    const onRenameTopicGroup = vi.fn();
    const onUnarchiveChat = vi.fn();

    const mainChat = makeChat({
      chatId: 'c-main',
      title: '主干任务',
      topic: '核心工作台',
      subtopic: '接口改造',
      directory: '/repos/sidera',
      currentExecutionState: 'running'
    });
    const secondChat = makeChat({
      chatId: 'c-other',
      title: '第二泳道',
      topic: '核心工作台',
      subtopic: '前端卡片',
      directory: '/repos/sidera'
    });
    const archivedChat = makeChat({
      chatId: 'c-arch',
      title: '历史归档对话',
      status: 'archived'
    });

    const view = render(
      <WorkbenchSidebar
        active="chats"
        chats={[mainChat, secondChat]}
        archivedChats={[archivedChat]}
        roles={[MANAGER_ROLE, CODER_ROLE]}
        grouping="by-project"
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
        onNewChatInProject={vi.fn()}
        onRenameTopicGroup={onRenameTopicGroup}
        onOpenTaskSpace={onOpenTaskSpace}
        onStopChat={vi.fn()}
        onUnarchiveChat={onUnarchiveChat}
      />
    );

    // Project header & subtopic header keep ONLY + inline (no hover rename pencil button)
    expect(screen.queryByRole('button', { name: /重命名主话题/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /重命名子话题/ })).toBeNull();
    expect(screen.getByRole('button', { name: '在 核心工作台 新建对话' })).toBeVisible();
    expect(screen.getByRole('button', { name: '在子话题 接口改造 新建对话' })).toBeVisible();

    // Right-click project header -> open project task space
    const projectToggle = screen.getByRole('button', { name: /^核心工作台/ });
    fireEvent.contextMenu(projectToggle, { clientX: 1265, clientY: 790 });
    const topicMenu = await screen.findByRole('menu', { name: /核心工作台 的主话题操作/ });
    // 4-edge viewport clamping: left + minWidth must stay within innerWidth (1280)
    expect(parseFloat(topicMenu.style.left)).toBeLessThanOrEqual(1280 - 224 - 8);
    expect(parseFloat(topicMenu.style.top)).toBeLessThan(790);
    expect(within(topicMenu).getByRole('menuitem', { name: /重命名主话题/ })).toBeVisible();
    expect(within(topicMenu).getByRole('menuitem', { name: /恢复默认项目名/ })).toBeVisible();
    await user.click(within(topicMenu).getByRole('menuitem', { name: '打开项目任务空间' }));
    expect(onOpenTaskSpace).toHaveBeenCalledWith('/repos/sidera');

    // Right-click active running chat -> includes 停止运行, Escape returns focus
    const runningBtn = screen.getByRole('button', { name: /主干任务/ });
    fireEvent.contextMenu(runningBtn, { clientX: 80, clientY: 200 });
    const chatMenu = await screen.findByRole('menu');
    expect(within(chatMenu).getByRole('menuitem', { name: '停止运行' })).toBeVisible();
    expect(within(chatMenu).getByRole('menuitem', { name: '在外部应用打开' })).toBeVisible();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(document.activeElement).toBe(runningBtn);

    // Switch to archived view -> right-click archived chat -> 恢复对话
    await user.click(screen.getByRole('button', { name: /已归档/ }));
    const archivedRow = view.container.querySelector('.workbench-archive-row') as HTMLElement;
    fireEvent.contextMenu(archivedRow, { clientX: 100, clientY: 220 });
    const archMenu = await screen.findByRole('menu');
    await user.click(within(archMenu).getByRole('menuitem', { name: '恢复对话' }));
    expect(onUnarchiveChat).toHaveBeenCalledWith(archivedChat);
  });

  it('Surface ③ (ChatWorkspace turn bubble): right-click opens share modal pre-selecting that exact turnIndex', async () => {
    const user = userEvent.setup();
    const chat = makeChat();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(`/api/chats/${chat.chatId}/inputs`)) {
        return jsonResponse({
          ok: true,
          data: [
            {
              inputId: 'inp-1',
              chatId: chat.chatId,
              kind: 'message',
              text: '第一轮问题',
              status: 'succeeded',
              queueOrder: 1,
              executionId: 'exec-1',
              createdAt: NOW,
              updatedAt: NOW
            },
            {
              inputId: 'inp-2',
              chatId: chat.chatId,
              kind: 'message',
              text: '第二轮问题',
              status: 'succeeded',
              queueOrder: 2,
              executionId: 'exec-2',
              createdAt: NOW,
              updatedAt: NOW
            }
          ]
        });
      }
      if (url.includes(`/api/chats/${chat.chatId}/records`)) {
        return jsonResponse({
          ok: true,
          data: {
            records: [
              {
                sequence: 1,
                kind: 'reply.delta',
                chatId: chat.chatId,
                inputId: 'inp-1',
                executionId: 'exec-1',
                createdAt: NOW,
                data: { delta: '第一轮回答' }
              },
              {
                sequence: 2,
                kind: 'terminal',
                chatId: chat.chatId,
                inputId: 'inp-1',
                executionId: 'exec-1',
                createdAt: NOW,
                data: { outcome: 'succeeded', text: '第一轮回答' }
              },
              {
                sequence: 3,
                kind: 'reply.delta',
                chatId: chat.chatId,
                inputId: 'inp-2',
                executionId: 'exec-2',
                createdAt: NOW,
                data: { delta: '第二轮回答' }
              },
              {
                sequence: 4,
                kind: 'terminal',
                chatId: chat.chatId,
                inputId: 'inp-2',
                executionId: 'exec-2',
                createdAt: NOW,
                data: { outcome: 'succeeded', text: '第二轮回答' }
              }
            ],
            hasMore: false,
            nextSequence: 4
          }
        });
      }
      if (url.includes(`/api/chats/${chat.chatId}/workspace/summary`)) {
        return jsonResponse({
          ok: true,
          data: {
            chatId: chat.chatId,
            directory: chat.directory,
            directoryName: 'sidera',
            status: 'ready',
            projectContextAuthorized: true,
            isGitRepo: false,
            git: null
          }
        });
      }
      if (url.includes('/api/executions/')) {
        return jsonResponse(
          { ok: false, error: { code: 'not_found', message: 'not found' } },
          404
        );
      }
      if (url.endsWith(`/api/chats/${chat.chatId}`)) {
        return jsonResponse({ ok: true, data: chat });
      }
      if (url.includes('/api/task-space/shares/preview')) {
        return jsonResponse({
          ok: true,
          data: {
            sourceChatId: chat.chatId,
            title: chat.title,
            directory: chat.directory,
            totalTurns: 2,
            summaryDraft: '两轮摘要',
            turns: [
              { turnIndex: 1, userText: '第一轮问题', assistantText: '第一轮回答', timestamp: NOW },
              { turnIndex: 2, userText: '第二轮问题', assistantText: '第二轮回答', timestamp: NOW }
            ]
          }
        });
      }
      return jsonResponse({ ok: true, data: [] });
    });

    render(
      <ChatWorkspace
        chat={chat}
        role={MANAGER_ROLE}
        roles={[MANAGER_ROLE, CODER_ROLE]}
        configs={[CONFIG]}
        chats={[chat]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn(async () => {})}
      />
    );

    const secondReply = await screen.findByText('第二轮回答');
    const assistantBubble = secondReply.closest('article.turn--assistant') as HTMLElement;
    fireEvent.contextMenu(assistantBubble, { clientX: 300, clientY: 260 });

    const menu = await screen.findByRole('menu', { name: '对话消息操作菜单' });
    await user.click(within(menu).getByRole('menuitem', { name: '分享此轮到其他对话…' }));

    const modal = await screen.findByRole('dialog', { name: '分享 / 转发对话' });
    await within(modal).findByText('已选 1 / 2 轮');
    expect(within(modal).getByRole('checkbox', { name: '选择第 2 轮' })).toBeChecked();
    expect(within(modal).getByRole('checkbox', { name: '选择第 1 轮' })).not.toBeChecked();
  });

  it('Surface ④ (ChatWorkspaceDrawer): removes row hover action clusters and drives @ref / diff / open via right-click', async () => {
    const user = userEvent.setup();
    const onAddProjectRef = vi.fn();
    const onTabChange = vi.fn();
    const onOpenFilePreview = vi.fn();
    const onClose = vi.fn();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/workspace/tree')) {
        return jsonResponse({
          ok: true,
          data: {
            chatId: 'chat-1',
            directory: '/repos/sidera',
            relativePath: '',
            status: 'ready',
            totalEntries: 1,
            truncated: false,
            entries: [
              {
                name: 'app.ts',
                path: 'src/app.ts',
                kind: 'file',
                sizeBytes: 512,
                expandable: false,
                referenceable: true,
                ignoredOrHeavy: false
              }
            ]
          }
        });
      }
      return jsonResponse({ ok: true, data: {} });
    });

    const summary: ChatWorkspaceSummary = {
      chatId: 'chat-1',
      directory: '/repos/sidera',
      directoryName: 'sidera',
      status: 'ready',
      projectContextAuthorized: true,
      isGitRepo: true,
      git: {
        repoRoot: '/repos/sidera',
        worktreeRoot: '/repos/sidera',
        isWorktree: false,
        branch: 'feat/share-and-context-menu',
        detached: false,
        headShortSha: 'c8d9ea9',
        ahead: 0,
        behind: 0,
        statusAvailable: true,
        dirtySummary: { total: 1, modified: 1, added: 0, deleted: 0, renamed: 0, untracked: 0, conflicted: 0 },
        changedFiles: [
          {
            path: 'src/app.ts',
            status: 'modified',
            staged: false,
            unstaged: true,
            referenceable: true
          }
        ],
        changedFilesTruncated: false
      }
    };

    const view = render(
      <ChatWorkspaceDrawer
        chatId="chat-1"
        chatDirectory="/repos/sidera"
        workspaceSummary={summary}
        summaryState="ready"
        summaryError={null}
        open={true}
        isOverlay={true}
        activeTab="tree"
        onTabChange={onTabChange}
        onRefresh={vi.fn()}
        refreshToken={0}
        projectRefs={[]}
        onInsertPath={vi.fn()}
        onAddProjectRef={onAddProjectRef}
        onClose={onClose}
        onOpenFilePreview={onOpenFilePreview}
      />
    );

    const fileBtn = await screen.findByRole('button', { name: 'app.ts' });
    // No inline hover action button cluster on file rows
    expect(view.container.querySelectorAll('.workspace-tree__actions')).toHaveLength(0);

    // Left-click filename still previews file
    await user.click(fileBtn);
    expect(onOpenFilePreview).toHaveBeenCalledWith({ relativePath: 'src/app.ts' });

    // Right-click file row -> Escape closes menu WITHOUT closing drawer
    fireEvent.contextMenu(fileBtn, { clientX: 900, clientY: 220 });
    const fileMenu = await screen.findByRole('menu', { name: 'src/app.ts 的文件操作' });
    expect(within(fileMenu).getByRole('menuitem', { name: '查看变更对比' })).toBeVisible();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(onClose).not.toHaveBeenCalled();

    // Right-click again -> click "引用到输入框 (@)"
    fireEvent.contextMenu(fileBtn, { clientX: 900, clientY: 220 });
    const fileMenu2 = await screen.findByRole('menu', { name: 'src/app.ts 的文件操作' });
    await user.click(within(fileMenu2).getByRole('menuitem', { name: '引用到输入框 (@)' }));
    expect(onAddProjectRef).toHaveBeenCalledWith('src/app.ts');
  });

  it('Surface ⑤ (ProjectTaskSpacePage, RolesPage, SkillsPage): removes RowMenu ... and supports right-click + Shift+F10 context menus', async () => {
    const user = userEvent.setup();
    const patchPayloads: Record<string, unknown>[] = [];
    const task = makeTask();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/api/task-space/board')) {
        return jsonResponse({ ok: true, data: makeBoard([task]) });
      }
      if (url.includes(`/api/task-space/tasks/${task.taskId}`) && method === 'PATCH') {
        patchPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return jsonResponse({ ok: true, data: { ...task, archived: true, revision: 4 } });
      }
      if (url.includes('/api/skills/host-discovered')) {
        return jsonResponse({ ok: true, data: { skills: [] } });
      }
      return jsonResponse({ ok: true, data: [] });
    });

    // 1. ProjectTaskSpacePage task card right-click -> 归档任务
    const boardView = render(
      <ProjectTaskSpacePage
        project="/repos/sidera"
        roles={[MANAGER_ROLE, CODER_ROLE]}
        onOpenChat={vi.fn()}
      />
    );
    const taskTitle = await screen.findByRole('button', { name: task.title });
    const cardEl = taskTitle.closest('article.ts-card') as HTMLElement;
    fireEvent.contextMenu(cardEl, { clientX: 260, clientY: 320 });
    const taskMenu = await screen.findByRole('menu', { name: `${task.title} 的任务操作` });
    expect(within(taskMenu).getByRole('menuitem', { name: '打开关联对话' })).toBeVisible();
    expect(within(taskMenu).getByRole('menuitem', { name: '转交其他角色…' })).toBeVisible();
    await user.click(within(taskMenu).getByRole('menuitem', { name: '归档任务' }));
    await waitFor(() => {
      expect(patchPayloads).toHaveLength(1);
      expect(patchPayloads[0]).toMatchObject({ archived: true, expectedRevision: 3 });
    });
    boardView.unmount();

    // 2. RolesPage: ZERO RowMenu ... buttons; right-click & Shift+F10 open context menu
    const onOpenRole = vi.fn();
    const onChatWithRole = vi.fn();
    const rolesView = render(
      <RolesPage
        roles={[MANAGER_ROLE]}
        configs={[CONFIG]}
        chats={[]}
        runtimes={[]}
        discovery={DISCOVERY}
        discoveryLoading={false}
        discoveryError={null}
        credentials={[]}
        loading={false}
        error={null}
        onRetry={vi.fn()}
        onOpenRole={onOpenRole}
        onChatWithRole={onChatWithRole}
        onRolesChanged={vi.fn()}
        onRefreshDiscovery={vi.fn()}
        onRuntimeRegistered={vi.fn()}
        onOpenConnections={vi.fn()}
        onOpenRuntimes={vi.fn()}
      />
    );
    expect(rolesView.container.querySelectorAll('.row-menu')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: /更多操作/ })).toBeNull();

    const roleRow = screen.getByRole('row', { name: /架构师 Manager/ });
    roleRow.focus();
    fireEvent.keyDown(roleRow, { key: 'F10', shiftKey: true });
    const roleMenu = await screen.findByRole('menu', { name: /架构师 Manager 的智能体操作/ });
    await user.click(within(roleMenu).getByRole('menuitem', { name: '编辑配置' }));
    expect(onOpenRole).toHaveBeenCalledWith(MANAGER_ROLE.roleId);
    rolesView.unmount();

    // 3. SkillsPage: ZERO RowMenu ... buttons; right-click opens context menu
    const skill: ResourceSummary = {
      resourceId: '33333333-3333-4333-8333-333333333333',
      kind: 'skill',
      name: '代码审查技能',
      description: '自动检查边界',
      revision: 1,
      createdAt: NOW,
      updatedAt: NOW,
      archived: false,
      ownership: { kind: 'shared' },
      configuration: { sources: ['agents'] },
      package: SKILL_MANIFEST,
      missing: [],
      runnable: true
    };
    const onOpenSkill = vi.fn();
    const skillsView = render(
      <SkillsPage
        resources={[skill]}
        roles={[MANAGER_ROLE]}
        loading={false}
        error={null}
        onRetry={vi.fn()}
        onOpenSkill={onOpenSkill}
        onChanged={vi.fn()}
      />
    );
    expect(skillsView.container.querySelectorAll('.row-menu')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: /更多操作/ })).toBeNull();

    const skillRow = screen.getByRole('listitem', { name: '打开 代码审查技能' });
    fireEvent.contextMenu(skillRow, { clientX: 300, clientY: 220 });
    const skillMenu = await screen.findByRole('menu', { name: '代码审查技能 的技能操作' });
    expect(within(skillMenu).getByRole('menuitem', { name: '挂载到智能体…' })).toBeVisible();
    await user.click(within(skillMenu).getByRole('menuitem', { name: '查看 / 编辑详情' }));
    expect(onOpenSkill).toHaveBeenCalledWith(skill.resourceId);
  });
});

describe('SHARE-CONTEXT-M1 R2 Regression Closures (QA-SHARECTX-R1-01/02 & SCM1-R1-01)', () => {
  it('QA-SHARECTX-R1-01: relaxes StudioContextMenu maxHeight to 520px/viewport cap, flips bottom-edge tall menus accurately, and scrolls focused items into view on keyboard navigation', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });

    const scrollSpy = vi.fn();
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollSpy;
    try {
      const runningDirChat = makeChat({
        chatId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        title: '带目录运行中会话',
        directory: '/repos/sidera',
        currentExecutionState: 'running'
      });

      render(
        <WorkbenchSidebar
          active="chats"
          chats={[runningDirChat]}
          roles={[MANAGER_ROLE]}
          workspaceByChatId={{
            [runningDirChat.chatId]: {
              chatId: runningDirChat.chatId,
              directory: '/repos/sidera',
              directoryName: 'sidera',
              status: 'ready',
              projectContextAuthorized: true,
              isGitRepo: true,
              git: {
                repoRoot: '/repos/sidera',
                worktreeRoot: '/repos/sidera',
                isWorktree: false,
                branch: 'feat/share-and-context-menu',
                detached: false,
                headShortSha: '6ed866e',
                ahead: 0,
                behind: 0,
                statusAvailable: true,
                dirtySummary: {
                  total: 0,
                  modified: 0,
                  added: 0,
                  deleted: 0,
                  renamed: 0,
                  untracked: 0,
                  conflicted: 0
                },
                changedFiles: [],
                changedFilesTruncated: false
              }
            }
          }}
          onOpenChats={vi.fn()}
          onOpenRoles={vi.fn()}
          onOpenSkills={vi.fn()}
          onOpenRuntimes={vi.fn()}
          onOpenConnections={vi.fn()}
          onRenameChat={vi.fn()}
          onUpdateChatMetadata={vi.fn()}
          onSummarizeChatTitle={vi.fn()}
          onPinChat={vi.fn()}
          onMarkUnread={vi.fn()}
          onNewChatInProject={vi.fn()}
          onStopChat={vi.fn()}
          onArchiveChat={vi.fn()}
        />
      );

      const chatBtn = screen.getByRole('button', { name: /带目录运行中会话/ });
      fireEvent.contextMenu(chatBtn, { clientX: 160, clientY: 860 });
      const menu = await screen.findByRole('menu', { name: '带目录运行中会话 的会话操作' });
      const items = within(menu).getAllByRole('menuitem');
      expect(items.length).toBeGreaterThanOrEqual(12);
      expect(items[0]).toHaveTextContent('分享到其他对话…');
      expect(items[items.length - 1]).toHaveTextContent('归档');
      expect(menu.style.maxHeight).toMatch(/min\(.*100vh.*520px\)/);
      // Upward flip from y=860 must place top well above 480 so the full 13-item menu (~420px+) fits inside 900px viewport
      expect(parseFloat(menu.style.top)).toBeLessThanOrEqual(900 - 410);

      // Keyboard navigation must scroll focused item into view
      scrollSpy.mockClear();
      fireEvent.keyDown(document, { key: 'End' });
      fireEvent.keyDown(document, { key: 'ArrowUp' });
      fireEvent.keyDown(document, { key: 'Home' });
      fireEvent.keyDown(document, { key: 'ArrowDown' });
      expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest' });
      expect(scrollSpy.mock.calls.length).toBeGreaterThanOrEqual(4);
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it('QA-SHARECTX-R1-02: prevents raw <sidera_conversation_share> XML/UUID/CLI leakage in editAndResend, ArrowUp sentHistory, unnamed sidebar titles, and Markdown export', async () => {
    const user = userEvent.setup();
    const targetChat = makeChat({
      chatId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      title: '目标复核对话'
    });
    const shareOnlyEnvelope = [
      '<sidera_conversation_share id="shr_only1111" source_chat="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" source_title="纯分享来源" mode="summary_and_index" turns="2" searchable="true" sender="human">',
      '只含摘要无附言的分享内容。',
      '',
      'On-demand history search authorized for this snapshot:',
      '- `sidera task search-shared shr_only1111 --query "<keywords>"`',
      '</sidera_conversation_share>'
    ].join('\n');
    const shareWithNoteEnvelope = [
      '<sidera_conversation_share id="shr_edit2222" source_chat="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" source_title="架构评审记录" mode="summary_and_index" turns="3" searchable="true" sender="human">',
      '已确认私聊围栏必须坚持 null !== null。',
      '',
      'On-demand history search authorized for this snapshot:',
      '- `sidera task search-shared shr_edit2222 --query "<keywords>"`',
      '</sidera_conversation_share>',
      '',
      '请重点检查鉴权边界'
    ].join('\n');

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/executions/')) {
        return jsonResponse(
          { ok: false, error: { code: 'not_found', message: 'not found' } },
          404
        );
      }
      if (url.includes(`/api/chats/${targetChat.chatId}/inputs`)) {
        return jsonResponse({
          ok: true,
          data: [
            {
              inputId: 'inp-share-1',
              chatId: targetChat.chatId,
              kind: 'message',
              text: shareOnlyEnvelope,
              status: 'succeeded',
              queueOrder: 1,
              executionId: 'exec-share-1',
              createdAt: NOW,
              updatedAt: NOW
            },
            {
              inputId: 'inp-share-2',
              chatId: targetChat.chatId,
              kind: 'message',
              text: shareWithNoteEnvelope,
              status: 'succeeded',
              queueOrder: 2,
              executionId: 'exec-share-2',
              createdAt: NOW,
              updatedAt: NOW
            }
          ]
        });
      }
      if (url.includes(`/api/chats/${targetChat.chatId}/records`)) {
        return jsonResponse({
          ok: true,
          data: {
            records: [
              {
                sequence: 1,
                kind: 'reply.delta',
                chatId: targetChat.chatId,
                inputId: 'inp-share-1',
                executionId: 'exec-share-1',
                createdAt: NOW,
                data: { delta: '收到第一份分享。' }
              },
              {
                sequence: 2,
                kind: 'terminal',
                chatId: targetChat.chatId,
                inputId: 'inp-share-1',
                executionId: 'exec-share-1',
                createdAt: NOW,
                data: { outcome: 'succeeded', text: '收到第一份分享。' }
              },
              {
                sequence: 3,
                kind: 'reply.delta',
                chatId: targetChat.chatId,
                inputId: 'inp-share-2',
                executionId: 'exec-share-2',
                createdAt: NOW,
                data: { delta: '已核对鉴权边界。' }
              },
              {
                sequence: 4,
                kind: 'terminal',
                chatId: targetChat.chatId,
                inputId: 'inp-share-2',
                executionId: 'exec-share-2',
                createdAt: NOW,
                data: { outcome: 'succeeded', text: '已核对鉴权边界。' }
              }
            ],
            hasMore: false,
            nextSequence: 4
          }
        });
      }
      if (url.includes(`/api/chats/${targetChat.chatId}/workspace/summary`)) {
        return jsonResponse({
          ok: true,
          data: {
            chatId: targetChat.chatId,
            directory: targetChat.directory,
            directoryName: 'sidera',
            status: 'ready',
            projectContextAuthorized: true,
            isGitRepo: false,
            git: null
          }
        });
      }
      if (url.endsWith(`/api/chats/${targetChat.chatId}`)) {
        return jsonResponse({ ok: true, data: targetChat });
      }
      return jsonResponse({ ok: true, data: [] });
    });

    const workspaceView = render(
      <ChatWorkspace
        chat={targetChat}
        role={MANAGER_ROLE}
        roles={[MANAGER_ROLE, CODER_ROLE]}
        configs={[CONFIG]}
        chats={[targetChat]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn(async () => {})}
      />
    );

    await screen.findByText('已核对鉴权边界。');

    // (b) ArrowUp on empty composer recalls ONLY the clean trailing note and skips the share-only turn
    const composer = screen.getByRole('textbox') as HTMLTextAreaElement;
    composer.focus();
    fireEvent.keyDown(composer, { key: 'ArrowUp' });
    expect(composer.value).toBe('请重点检查鉴权边界');
    fireEvent.keyDown(composer, { key: 'ArrowUp' });
    expect(composer.value).toBe('请重点检查鉴权边界');
    expect(composer.value).not.toContain('<sidera_conversation_share');
    expect(composer.value).not.toContain('shr_');
    expect(composer.value).not.toContain('sidera task search-shared');
    await user.clear(composer);

    // (a) Clicking "编辑并重发" on shared turn restores StagedShareDraftSlot and populates ONLY clean trailingNote
    const editButtons = screen.getAllByRole('button', { name: '编辑并重发' });
    expect(editButtons).toHaveLength(2);
    await user.click(editButtons[1]!);
    expect(screen.getByRole('group', { name: '待发送对话分享：架构评审记录' })).toBeVisible();
    expect(composer.value).toBe('请重点检查鉴权边界');
    expect(composer.value).not.toContain('<sidera_conversation_share');
    expect(composer.value).not.toContain('shr_edit2222');
    expect(composer.value).not.toContain('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');

    // Clicking "编辑并重发" on pure share turn (no note) restores StagedShareDraftSlot and leaves textarea empty
    await user.click(editButtons[0]!);
    expect(screen.getByRole('group', { name: '待发送对话分享：纯分享来源' })).toBeVisible();
    expect(composer.value).toBe('');

    // (d) Exporting conversation Markdown outputs human-readable blockquote with ZERO raw XML/UUID/CLI
    let exportedBlob: Blob | null = null;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      exportedBlob = blob as Blob;
      return 'blob:mock-export';
    });
    URL.revokeObjectURL = vi.fn();
    try {
      await user.click(screen.getByRole('button', { name: '聊天菜单' }));
      await user.click(await screen.findByRole('menuitem', { name: '导出对话为 Markdown' }));
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
    expect(exportedBlob).not.toBeNull();
    const exportedText = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () => reject(reader.error ?? new Error('read failed'));
      reader.readAsText(exportedBlob!);
    });
    expect(exportedText).toContain('> **对话分享：架构评审记录**（智能总结 · 可检索）');
    expect(exportedText).toContain('已确认私聊围栏必须坚持 null !== null。');
    expect(exportedText).toContain('请重点检查鉴权边界');
    expect(exportedText).not.toContain('<sidera_conversation_share');
    expect(exportedText).not.toContain('shr_edit2222');
    expect(exportedText).not.toContain('shr_only1111');
    expect(exportedText).not.toContain('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    expect(exportedText).not.toContain('sidera task search-shared');
    workspaceView.unmount();

    // (c) Unnamed default-title chats in WorkbenchSidebar derive clean human titles from share messages
    const unnamedPure = makeChat({
      chatId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
      title: '新对话'
    });
    const unnamedWithNote = makeChat({
      chatId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2',
      title: '新对话'
    });
    const sidebarView = render(
      <WorkbenchSidebar
        active="chats"
        chats={[unnamedPure, unnamedWithNote]}
        roles={[MANAGER_ROLE]}
        firstMessageByChatId={{
          [unnamedPure.chatId]: shareOnlyEnvelope,
          [unnamedWithNote.chatId]: shareWithNoteEnvelope
        }}
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
      />
    );
    expect(screen.getByText('分享：纯分享来源')).toBeVisible();
    expect(screen.getByText('请重点检查鉴权边界')).toBeVisible();
    expect(sidebarView.container.textContent).not.toContain('<sidera_conversation_share');
    expect(sidebarView.container.textContent).not.toContain('shr_only1111');
    expect(sidebarView.container.textContent).not.toContain('shr_edit2222');
  });

  it('SCM1-R1-01: allows sending unknown single-line /slash text via 作为普通消息发送 while a staged share draft is attached', async () => {
    const user = userEvent.setup();
    const chat = makeChat({
      chatId: 'ffffffff-ffff-4fff-8fff-fffffffffff9',
      title: '普通斜杠消息测试'
    });
    const envelope =
      '<sidera_conversation_share id="shr_ord123" source_chat="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" source_title="接口排查" mode="summary_and_index" turns="1" searchable="false" sender="human">\n接口摘要\n</sidera_conversation_share>';

    setStagedShareDraft({
      shareId: 'shr_ord123',
      targetChatId: chat.chatId,
      sourceChatId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      sourceTitle: '接口排查',
      title: '接口排查',
      mode: 'summary_and_index',
      turnCount: 1,
      searchable: false,
      stagedEnvelopeMarkdown: envelope,
      summaryPreview: '接口摘要',
      stagedAt: NOW
    });

    const submittedTexts: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes(`/api/chats/${chat.chatId}/inputs`) && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { text?: string };
        if (typeof body.text === 'string') submittedTexts.push(body.text);
        return jsonResponse(
          {
            ok: true,
            data: {
              chat,
              input: {
                inputId: 'inp-ord-1',
                chatId: chat.chatId,
                kind: 'message',
                text: body.text ?? '',
                status: 'pending',
                queueOrder: 1,
                createdAt: NOW,
                updatedAt: NOW
              },
              receipt: 'accepted'
            }
          },
          201
        );
      }
      if (url.includes(`/api/chats/${chat.chatId}/inputs`)) {
        return jsonResponse({ ok: true, data: [] });
      }
      if (url.includes(`/api/chats/${chat.chatId}/records`)) {
        return jsonResponse({ ok: true, data: { records: [], hasMore: false, nextSequence: 0 } });
      }
      if (url.endsWith(`/api/chats/${chat.chatId}`)) {
        return jsonResponse({ ok: true, data: chat });
      }
      return jsonResponse({ ok: true, data: [] });
    });

    render(
      <ChatWorkspace
        chat={chat}
        role={MANAGER_ROLE}
        roles={[MANAGER_ROLE]}
        configs={[CONFIG]}
        chats={[chat]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn(async () => {})}
      />
    );

    expect(await screen.findByRole('group', { name: '待发送对话分享：接口排查' })).toBeVisible();
    const composer = screen.getByRole('textbox');
    await user.type(composer, '/unknowncmd 帮我看看这个路由');
    await user.click(await screen.findByRole('button', { name: '作为普通消息发送' }));

    await waitFor(() => expect(submittedTexts).toHaveLength(1));
    expect(submittedTexts[0]).toBe(`${envelope}\n\n/unknowncmd 帮我看看这个路由`);
    expect(screen.queryByText(/草稿已变化/)).toBeNull();
    expect(screen.queryByRole('group', { name: '待发送对话分享：接口排查' })).toBeNull();
  });
});

describe('SHARE-CONTEXT-M1 Static Web Redline Gate', () => {
  it('ensures zero forbidden Web redlines across all new and modified SHARE-CONTEXT-M1 UI files', () => {
    const files = [
      'apps/web/src/shared/ui/StudioContextMenu.tsx',
      'apps/web/src/features/task-space/shareEnvelope.ts',
      'apps/web/src/features/task-space/ConversationShareCard.tsx',
      'apps/web/src/features/task-space/ShareConversationModal.tsx',
      'apps/web/src/features/task-space/ProjectTaskSpacePage.tsx',
      'apps/web/src/features/task-space/task-space.css',
      'apps/web/src/features/chat/ChatComposer.tsx',
      'apps/web/src/features/chat/ChatWorkspace.tsx',
      'apps/web/src/features/chat/ChatWorkspaceDrawer.tsx',
      'apps/web/src/app/WorkbenchSidebar.tsx',
      'apps/web/src/features/roles/RolesPage.tsx',
      'apps/web/src/features/skills/SkillsPage.tsx'
    ];
    for (const rel of files) {
      const content = readFileSync(resolve(process.cwd(), rel), 'utf8');
      expect(content, `${rel}: <select>`).not.toMatch(/<select[\s>]/i);
      expect(content, `${rel}: var(--text)`).not.toContain('var(--text)');
      expect(content, `${rel}: bare var(--accent)`).not.toMatch(/var\(--accent\)/);
      expect(content, `${rel}: transition: all`).not.toMatch(/transition:\s*all\b/i);
      expect(content, `${rel}: personal path`).not.toMatch(/\/Users\/[a-zA-Z0-9._-]+\//);
    }
  });
});
