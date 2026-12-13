// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import fs from 'node:fs';
import path from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../src/App.js';
import { WorkbenchSidebar } from '../src/app/WorkbenchSidebar.js';
import { ChatHeaderBar } from '../src/features/chat/ChatHeaderBar.js';
import type {
  ChatSummary,
  ChatWorkspaceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from '../src/features/chat/types.js';
import {
  ProjectTaskSpacePage,
  ShareConversationModal,
  TaskDetailDrawer,
  TaskSpaceApiError,
  notifyTaskSpaceUpdated,
  resetTaskSpaceClientCacheForTests,
  taskSpaceApi,
  type ConversationSharePreview,
  type ProjectTaskBoardView,
  type ProjectTaskSpaceSummary,
  type TaskDetailView,
  type TaskItemView,
  type TaskShare
} from '../src/features/task-space/index.js';

const NOW = '2026-12-13T12:00:00.000Z';

const MANAGER_ROLE: RoleSummary = {
  roleId: 'role-manager',
  name: '产品架构师',
  description: '拆解任务与把控验收',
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
  roleId: 'role-coder',
  name: '全栈开发',
  description: '实现功能与补齐单测',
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

const REVIEWER_ROLE: RoleSummary = {
  roleId: 'role-reviewer',
  name: '代码审查员',
  description: '合同审查与质量把关',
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
  name: 'Codex Default',
  description: '',
  runtimeId: 'rt-1',
  authSource: 'native_current',
  credentialIds: [],
  model: { providerId: 'codex', modelId: 'gpt-5' },
  revision: 1,
  createdAt: NOW,
  updatedAt: NOW,
  archived: false
};

const RUNTIME = {
  runtimeId: 'rt-1',
  kind: 'codex',
  executablePath: '/opt/bin/codex',
  version: '0.175.0',
  capabilities: {
    execution: { status: 'supported', constraints: { images: true } },
    metadata: { status: 'supported' }
  },
  registeredAt: NOW
} as RuntimeInstallation;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function makeChat(overrides: Partial<ChatSummary> & { chatId: string; title: string }): ChatSummary {
  return {
    roleId: CODER_ROLE.roleId,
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
      branch,
      detached: false,
      headShortSha: 'abc1234',
      ahead: 0,
      behind: 0,
      worktreeRoot: dir,
      repoRoot,
      isWorktree,
      statusAvailable: true,
      dirtySummary: {
        total: 0,
        staged: 0,
        unstaged: 0,
        untracked: 0,
        conflicts: 0
      },
      changedFiles: [],
      changedFilesTruncated: false
    }
  };
}

function makeTask(overrides: Partial<TaskItemView> & { taskId: string; title: string }): TaskItemView {
  const status = overrides.status ?? 'backlog';
  const effectiveStatus = overrides.effectiveStatus ?? status;
  return {
    projectKey: '/repos/sidera',
    category: 'feature',
    status,
    needsMeReason: null,
    goalSummary: '实现核心目标',
    progressSummary: '',
    ownerRoleId: CODER_ROLE.roleId,
    activeChatId: null,
    activeDispatchId: null,
    worktreePath: null,
    branch: 'feat/task-space',
    sortOrder: 1,
    revision: 1,
    archivedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    effectiveStatus,
    effectiveNeedsMeReason: overrides.effectiveNeedsMeReason ?? overrides.needsMeReason ?? null,
    pulse: null,
    sessionDetached: false,
    ...overrides
  };
}

function makeShare(overrides: Partial<TaskShare> = {}): TaskShare {
  return {
    shareId: 'share-1',
    projectKey: '/repos/sidera',
    taskId: null,
    targetKind: 'blackboard',
    targetChatId: null,
    sourceChatId: 'chat-source-1',
    sourceTitle: '需求头脑风暴',
    mode: 'summary_and_index',
    title: '架构拍板结论',
    summaryMarkdown: '已决定使用 SQLite FTS5 进行脱敏检索。',
    selectedTurns: [],
    snapshotTurnCount: 6,
    searchable: true,
    revokedAt: null,
    createdBy: 'local_owner',
    createdAt: NOW,
    ...overrides
  };
}

function makeBoard(overrides: Partial<ProjectTaskBoardView> = {}): ProjectTaskBoardView {
  const tasks = overrides.tasks ?? [];
  return {
    space: {
      projectKey: '/repos/sidera',
      displayName: 'SIDERA',
      managerRoleId: MANAGER_ROLE.roleId,
      managerChatId: null,
      blackboardMarkdown: '## 项目共识\n\n保持低耦合深模块设计。',
      revision: 2,
      createdAt: NOW,
      updatedAt: NOW,
      ...overrides.space
    },
    currentBranch: 'feat/task-space',
    isWorktree: true,
    stats: overrides.stats ?? {
      total: tasks.length,
      backlog: tasks.filter((t) => t.effectiveStatus === 'backlog').length,
      inProgress: tasks.filter((t) => t.effectiveStatus === 'in_progress').length,
      needsMe: tasks.filter((t) => t.effectiveStatus === 'needs_me').length,
      done: tasks.filter((t) => t.effectiveStatus === 'done').length
    },
    tasks,
    blackboardShares: overrides.blackboardShares ?? []
  };
}

beforeEach(() => {
  resetTaskSpaceClientCacheForTests();
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetTaskSpaceClientCacheForTests();
});

describe('TASK-SPACE-M2 Sidebar Nav Slot & Daily-Chat Zero Intrusion', () => {
  it('hides task space completely for daily chats, keeps 0-task projects quiet, and matches linked worktree repoRoot pills', async () => {
    const user = userEvent.setup();
    const onOpenTaskSpace = vi.fn();

    const summaries: ProjectTaskSpaceSummary[] = [
      {
        projectKey: '/repos/sidera',
        displayName: 'SIDERA',
        total: 4,
        backlog: 1,
        inProgress: 2,
        needsMe: 1,
        done: 0,
        hasBlackboard: true,
        managerRoleId: MANAGER_ROLE.roleId
      },
      {
        projectKey: '/repos/done-only',
        displayName: 'done-only',
        total: 3,
        backlog: 0,
        inProgress: 0,
        needsMe: 0,
        done: 3,
        hasBlackboard: false,
        managerRoleId: null
      }
    ];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/task-space/summaries')) {
        return jsonResponse({ ok: true, data: summaries });
      }
      return jsonResponse({ ok: false, error: { code: 'not_found', message: 'not found' } }, 404);
    });

    const dailyChat = makeChat({
      chatId: 'chat-daily',
      title: '周末旅行规划',
      directory: undefined
    });
    const worktreeChat = makeChat({
      chatId: 'chat-wt',
      title: '任务空间前端联调',
      directory: '/repos/sidera-wt-m2'
    });
    const quietProjectChat = makeChat({
      chatId: 'chat-empty-proj',
      title: '看看目录结构',
      directory: '/repos/quiet-proj'
    });
    const doneOnlyChat = makeChat({
      chatId: 'chat-done-only',
      title: '收尾发布',
      directory: '/repos/done-only'
    });

    const { container } = render(
      <WorkbenchSidebar
        active="chats"
        grouping="by-project"
        chats={[dailyChat, worktreeChat, quietProjectChat, doneOnlyChat]}
        roles={[MANAGER_ROLE, CODER_ROLE]}
        configs={[CONFIG]}
        runtimes={[RUNTIME]}
        workspaceByChatId={{
          [worktreeChat.chatId]: makeWorkspace(
            worktreeChat.chatId,
            '/repos/sidera-wt-m2',
            '/repos/sidera',
            'feat/task-space',
            true
          ),
          [quietProjectChat.chatId]: makeWorkspace(
            quietProjectChat.chatId,
            '/repos/quiet-proj',
            '/repos/quiet-proj',
            'main',
            false
          ),
          [doneOnlyChat.chatId]: makeWorkspace(
            doneOnlyChat.chatId,
            '/repos/done-only',
            '/repos/done-only',
            'main',
            false
          )
        }}
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
        onOpenTaskSpace={onOpenTaskSpace}
      />
    );

    // 1. Daily chat group has 0 task space nodes
    const groups = [...container.querySelectorAll('.workbench-project-group')];
    const dailyGroup = groups.find(
      (el) => el.querySelector('.workbench-project-group__name')?.textContent === '日常对话'
    );
    expect(dailyGroup).toBeDefined();
    expect(dailyGroup!.querySelector('.ts-nav-slot')).toBeNull();

    // 2. Active linked-worktree project resolves via repoRoot and shows needsMe + running pills
    await waitFor(() => {
      const sideraSlot = container.querySelector<HTMLButtonElement>(
        '.ts-nav-slot[data-task-space-project="/repos/sidera"]'
      );
      expect(sideraSlot).not.toBeNull();
      expect(sideraSlot).toHaveTextContent('任务空间');
      expect(sideraSlot).toHaveTextContent('待处理 1');
      expect(sideraSlot).toHaveTextContent('运行 2');
    });

    // 3. 0-task project stays quiet with zero numeric pills
    const quietSlot = container.querySelector<HTMLButtonElement>(
      '.ts-nav-slot[data-task-space-project="/repos/quiet-proj"]'
    );
    expect(quietSlot).not.toBeNull();
    expect(quietSlot).toHaveTextContent('任务空间');
    expect(quietSlot!.querySelectorAll('.ts-nav-slot__pill')).toHaveLength(0);

    // 4. Done-only project shows subtle 3/3 ratio
    const doneSlot = container.querySelector<HTMLButtonElement>(
      '.ts-nav-slot[data-task-space-project="/repos/done-only"]'
    );
    expect(doneSlot).toHaveTextContent('3/3');

    // 5. Clicking opens project task space with canonical repoRoot path
    await user.click(
      container.querySelector<HTMLButtonElement>(
        '.ts-nav-slot[data-task-space-project="/repos/sidera"]'
      )!
    );
    expect(onOpenTaskSpace).toHaveBeenCalledWith('/repos/sidera');
  });
});

describe('TASK-SPACE-M2 ProjectTaskSpacePage interactions', () => {
  it('handles needs-me inline reply with IME protection, collapses strip at 0, approves/reworks review, and prioritizes sessionDetached over paused_error', async () => {
    const user = userEvent.setup();
    const onOpenChat = vi.fn();

    let currentTasks: TaskItemView[] = [
      makeTask({
        taskId: 'task-q',
        title: '确认数据迁移策略',
        status: 'needs_me',
        effectiveStatus: 'needs_me',
        needsMeReason: 'question',
        effectiveNeedsMeReason: 'question',
        activeChatId: 'chat-live-1',
        pulse: {
          chatId: 'chat-live-1',
          exists: true,
          archived: false,
          title: '迁移讨论',
          runState: 'waiting_answer',
          pendingQuestion: {
            dispatchId: 'disp-1',
            questionId: 'q-1',
            prompt: '是否允许在停机窗口执行索引重建？',
            options: ['允许在凌晨执行', '在线无锁迁移']
          }
        }
      }),
      makeTask({
        taskId: 'task-rev',
        title: '验收共享黑板 API',
        status: 'needs_me',
        effectiveStatus: 'needs_me',
        needsMeReason: 'review',
        effectiveNeedsMeReason: 'review',
        progressSummary: '已完成 102 项黑盒校验，等待最终确认。',
        activeChatId: 'chat-live-2'
      }),
      makeTask({
        taskId: 'task-detached',
        title: '遗留归档会话任务',
        status: 'in_progress',
        effectiveStatus: 'in_progress',
        activeChatId: 'chat-archived-old',
        sessionDetached: true,
        pulse: {
          chatId: 'chat-archived-old',
          exists: true,
          archived: true,
          title: '已归档会话',
          runState: 'paused_error',
          sessionDetached: true
        }
      }),
      makeTask({
        taskId: 'task-running',
        title: '实现看板与抽屉',
        status: 'in_progress',
        effectiveStatus: 'in_progress',
        activeChatId: 'chat-run-1',
        pulse: {
          chatId: 'chat-run-1',
          exists: true,
          archived: false,
          title: 'M2 实现',
          runState: 'running',
          todoSummary: { completed: 3, total: 5, activeText: '编写前端测试' }
        }
      })
    ];

    const blackboardShare = makeShare({
      shareId: 'share-bb-1',
      title: 'M1 黑盒验收提示'
    });

    const handoffBodies: Array<Record<string, unknown>> = [];
    const boardPatchBodies: Array<Record<string, unknown>> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();

      if (url.includes('/api/task-space/board') && method === 'GET') {
        return jsonResponse({
          ok: true,
          data: makeBoard({ tasks: currentTasks, blackboardShares: [blackboardShare] })
        });
      }
      if (url.includes('/api/task-space/board') && method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        boardPatchBodies.push(body);
        return jsonResponse({
          ok: true,
          data: {
            ...makeBoard().space,
            blackboardMarkdown:
              typeof body.blackboardMarkdown === 'string'
                ? body.blackboardMarkdown
                : makeBoard().space.blackboardMarkdown,
            revision: 3
          }
        });
      }
      if (url.includes('/handoff') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        handoffBodies.push(body);
        const taskId = url.split('/tasks/')[1]!.split('/handoff')[0]!;
        if (body.kind === 'human_reply') {
          currentTasks = currentTasks.map((t) =>
            t.taskId === taskId
              ? {
                  ...t,
                  status: 'in_progress',
                  effectiveStatus: 'in_progress',
                  needsMeReason: null,
                  effectiveNeedsMeReason: null,
                  pulse: { ...t.pulse!, runState: 'running', pendingQuestion: undefined },
                  revision: t.revision + 1
                }
              : t
          );
        } else if (body.kind === 'review_verdict' && body.verdict === 'approve') {
          currentTasks = currentTasks.map((t) =>
            t.taskId === taskId
              ? {
                  ...t,
                  status: 'done',
                  effectiveStatus: 'done',
                  needsMeReason: null,
                  effectiveNeedsMeReason: null,
                  revision: t.revision + 1
                }
              : t
          );
        }
        const updated = currentTasks.find((t) => t.taskId === taskId)!;
        return jsonResponse({
          ok: true,
          data: {
            task: updated,
            handoff: {
              handoffId: 'hf-1',
              taskId,
              projectKey: '/repos/sidera',
              kind: body.kind,
              fromActor: 'local_owner',
              toRoleId: null,
              fromChatId: null,
              toChatId: null,
              worktreePath: null,
              branch: null,
              note: String(body.note ?? ''),
              shareId: null,
              createdAt: NOW
            }
          }
        });
      }
      if (url.includes('/api/task-space/shares/share-bb-1/search')) {
        return jsonResponse({
          ok: true,
          data: {
            shareId: 'share-bb-1',
            query: 'FTS5',
            totalHits: 1,
            hits: [
              {
                shareId: 'share-bb-1',
                turnIndex: 2,
                userText: '怎么索引共享原文？',
                assistantText: '使用 SQLite FTS5 建立倒排索引。',
                snippet: '使用 SQLite FTS5 建立倒排索引',
                score: 1,
                matchedVia: 'fts5'
              }
            ]
          }
        });
      }
      if (url.includes('/api/task-space/shares/share-bb-1/turns')) {
        return jsonResponse({
          ok: true,
          data: {
            shareId: 'share-bb-1',
            centerTurn: 2,
            window: 1,
            snapshotTurnCount: 6,
            turns: [
              {
                turnIndex: 1,
                userText: '第一轮背景',
                assistantText: '先调研脱敏策略。',
                timestamp: NOW
              },
              {
                turnIndex: 2,
                userText: '怎么索引共享原文？',
                assistantText: '使用 SQLite FTS5 建立倒排索引。',
                timestamp: NOW
              }
            ]
          }
        });
      }
      if (url.includes('/api/task-space/summaries')) {
        return jsonResponse({ ok: true, data: [] });
      }
      return jsonResponse({ ok: false, error: { code: 'not_found', message: 'unexpected' } }, 404);
    });

    const { container } = render(
      <ProjectTaskSpacePage
        project="/repos/sidera"
        roles={[MANAGER_ROLE, CODER_ROLE, REVIEWER_ROLE]}
        onOpenChat={onOpenChat}
      />
    );

    // Wait for board & Needs-Me focus strip
    const needsMeSection = await screen.findByRole('region', { name: '需要我处理' });
    expect(within(needsMeSection).getByText('是否允许在停机窗口执行索引重建？')).toBeVisible();

    // Check detached session priority over paused_error: calm neutral badge, no red blocked badge, no broken chat link
    const detachedCard = container.querySelector<HTMLElement>('[data-task-id="task-detached"]')!;
    expect(detachedCard).toBeInTheDocument();
    expect(within(detachedCard).getByText('关联会话已归档')).toBeVisible();
    expect(detachedCard.querySelector('.ts-badge--blocked')).toBeNull();
    expect(within(detachedCard).queryByRole('button', { name: '进入对话' })).toBeNull();

    // Check Todo ratio on running card
    const runningCard = container.querySelector<HTMLElement>('[data-task-id="task-running"]')!;
    expect(within(runningCard).getByText('Todo 3/5')).toBeVisible();

    // Quick-fill option populates reply input; IME composing Enter MUST NOT submit
    await user.click(within(needsMeSection).getByRole('button', { name: '在线无锁迁移' }));
    const replyInput = within(needsMeSection).getByRole('textbox', {
      name: '批复任务 确认数据迁移策略'
    });
    expect(replyInput).toHaveValue('在线无锁迁移');
    fireEvent.keyDown(replyInput, { key: 'Enter', isComposing: true });
    expect(handoffBodies).toHaveLength(0);

    // Non-composing Enter sends human_reply
    fireEvent.keyDown(replyInput, { key: 'Enter', isComposing: false });
    await waitFor(() => {
      expect(handoffBodies).toHaveLength(1);
      expect(handoffBodies[0]).toMatchObject({
        kind: 'human_reply',
        dispatchId: 'disp-1',
        questionId: 'q-1',
        note: '在线无锁迁移'
      });
    });

    // Approve the remaining review task -> Needs-Me section collapses completely when 0!
    await user.click(screen.getByRole('button', { name: '通过完成' }));
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: '需要我处理' })).toBeNull();
    });

    // Switch Kanban -> List view cleanly
    await user.click(screen.getByRole('button', { name: '列表' }));
    expect(screen.getByLabelText('任务列表视图')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '看板' }));
    expect(screen.getByLabelText('三态任务看板')).toBeVisible();

    // Open right blackboard panel (responsive default collapsed at jsdom 1024px) & edit/save markdown
    await user.click(screen.getByRole('button', { name: '展开共享黑板' }));
    const sidePanel = screen.getByRole('complementary', { name: '项目概况与共享黑板' });
    await user.click(within(sidePanel).getByRole('button', { name: '编辑' }));
    const bbTextarea = within(sidePanel).getByRole('textbox', { name: '项目共享黑板内容' });
    await user.clear(bbTextarea);
    await user.type(bbTextarea, '## 最新共识\n\n全部前端统一使用 StudioSelect。');
    await user.click(within(sidePanel).getByRole('button', { name: '保存黑板' }));
    await waitFor(() => {
      expect(boardPatchBodies).toHaveLength(1);
      expect(boardPatchBodies[0]).toMatchObject({
        project: '/repos/sidera',
        blackboardMarkdown: '## 最新共识\n\n全部前端统一使用 StudioSelect。',
        expectedRevision: 2
      });
    });

    // Search pinned blackboard share & expand turn window
    const shareSearchInput = within(sidePanel).getByRole('searchbox', {
      name: '检索共享对话 M1 黑盒验收提示'
    });
    await user.type(shareSearchInput, 'FTS5{Enter}');
    expect(await within(sidePanel).findByText('使用 SQLite FTS5 建立倒排索引')).toBeVisible();
    await user.click(within(sidePanel).getByRole('button', { name: '查看前后轮上下文' }));
    expect(await within(sidePanel).findByText('先调研脱敏策略。')).toBeVisible();
  });
});

describe('TASK-SPACE-M2 TaskDetailDrawer edit, handoff, share search/revoke & Escape focus return', () => {
  it('supports editing, role handoff with shareSourceChat, inline share search/turns/revoke, and Escape focus restoration', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onOpenChat = vi.fn();

    const triggerBtn = document.createElement('button');
    triggerBtn.textContent = 'open trigger';
    document.body.appendChild(triggerBtn);
    triggerBtn.focus();

    let currentShare = makeShare({
      shareId: 'share-task-1',
      taskId: 'task-42',
      targetKind: 'task',
      title: '上一棒开发记录'
    });

    let currentDetail: TaskDetailView = {
      task: makeTask({
        taskId: 'task-42',
        title: '实现任务抽屉与交接',
        status: 'in_progress',
        effectiveStatus: 'in_progress',
        activeChatId: 'chat-coder-1',
        revision: 3
      }),
      space: makeBoard().space,
      handoffs: [
        {
          handoffId: 'hf-0',
          taskId: 'task-42',
          projectKey: '/repos/sidera',
          kind: 'assign_role',
          fromActor: 'local_owner',
          toRoleId: CODER_ROLE.roleId,
          fromChatId: null,
          toChatId: 'chat-coder-1',
          worktreePath: '/repos/sidera',
          branch: 'feat/task-space',
          note: '先完成白盒测试',
          shareId: null,
          createdAt: NOW
        }
      ],
      shares: [currentShare]
    };

    const handoffCalls: Array<Record<string, unknown>> = [];
    const patchCalls: Array<Record<string, unknown>> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();

      if (url.endsWith('/api/task-space/tasks/task-42') && method === 'GET') {
        return jsonResponse({ ok: true, data: currentDetail });
      }
      if (url.endsWith('/api/task-space/tasks/task-42') && method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        patchCalls.push(body);
        currentDetail = {
          ...currentDetail,
          task: {
            ...currentDetail.task,
            title: String(body.title ?? currentDetail.task.title),
            revision: currentDetail.task.revision + 1
          }
        };
        return jsonResponse({ ok: true, data: currentDetail.task });
      }
      if (url.endsWith('/api/task-space/tasks/task-42/handoff') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        handoffCalls.push(body);
        return jsonResponse({
          ok: true,
          data: {
            task: { ...currentDetail.task, ownerRoleId: REVIEWER_ROLE.roleId, activeChatId: 'chat-rev-9' },
            handoff: {
              handoffId: 'hf-2',
              taskId: 'task-42',
              projectKey: '/repos/sidera',
              kind: 'role_relay',
              fromActor: 'local_owner',
              toRoleId: REVIEWER_ROLE.roleId,
              fromChatId: 'chat-coder-1',
              toChatId: 'chat-rev-9',
              worktreePath: '/repos/sidera',
              branch: 'feat/task-space',
              note: String(body.note ?? ''),
              shareId: 'share-new',
              createdAt: NOW
            },
            deliveredChatId: 'chat-rev-9'
          }
        });
      }
      if (url.includes('/api/task-space/shares/share-task-1/search')) {
        return jsonResponse({
          ok: true,
          data: {
            shareId: 'share-task-1',
            query: 'overlayStack',
            totalHits: 1,
            hits: [
              {
                shareId: 'share-task-1',
                turnIndex: 3,
                userText: '抽屉 Escape 怎么不误关弹窗？',
                assistantText: '接入 overlayStack 统一判定顶层覆盖层。',
                snippet: '接入 overlayStack 统一判定顶层覆盖层',
                score: 1,
                matchedVia: 'fts5'
              }
            ]
          }
        });
      }
      if (url.includes('/api/task-space/shares/share-task-1/turns')) {
        return jsonResponse({
          ok: true,
          data: {
            shareId: 'share-task-1',
            centerTurn: 3,
            window: 1,
            snapshotTurnCount: 6,
            turns: [
              {
                turnIndex: 3,
                userText: '抽屉 Escape 怎么不误关弹窗？',
                assistantText: '接入 overlayStack 统一判定顶层覆盖层。',
                timestamp: NOW
              }
            ]
          }
        });
      }
      if (url.endsWith('/api/task-space/shares/share-task-1/revoke') && method === 'POST') {
        currentShare = { ...currentShare, revokedAt: NOW };
        currentDetail = { ...currentDetail, shares: [currentShare] };
        return jsonResponse({ ok: true, data: currentShare });
      }
      if (url.includes('/api/task-space/summaries')) {
        return jsonResponse({ ok: true, data: [] });
      }
      return jsonResponse({ ok: false, error: { code: 'not_found', message: 'unexpected' } }, 404);
    });

    const { unmount } = render(
      <TaskDetailDrawer
        taskId="task-42"
        roles={[MANAGER_ROLE, CODER_ROLE, REVIEWER_ROLE]}
        returnFocusTo={triggerBtn}
        onClose={onClose}
        onOpenChat={onOpenChat}
      />
    );

    const dialog = await screen.findByRole('dialog', { name: '任务详情：实现任务抽屉与交接' });
    expect(within(dialog).getByText('先完成白盒测试')).toBeVisible();

    // Edit title & save
    const titleInput = within(dialog).getByLabelText('任务标题');
    await user.clear(titleInput);
    await user.type(titleInput, '实现任务抽屉与交接（已更新）');
    await user.click(within(dialog).getByRole('button', { name: '保存修改' }));
    await waitFor(() => {
      expect(patchCalls).toHaveLength(1);
      expect(patchCalls[0]).toMatchObject({
        title: '实现任务抽屉与交接（已更新）',
        expectedRevision: 3
      });
    });

    // Role handoff via StudioSelect (zero native <select>) with default shareSourceChat: true
    expect(dialog.querySelector('select')).toBeNull();
    const roleSelectBtn = within(dialog).getByRole('combobox', { name: '选择下一棒角色' });
    await user.click(roleSelectBtn);
    await user.click(await screen.findByRole('option', { name: /代码审查员/ }));
    await user.type(within(dialog).getByLabelText('交接说明'), '请审查 M2 前端合同');
    await user.click(within(dialog).getByRole('button', { name: '确认转交' }));
    await waitFor(() => {
      expect(handoffCalls).toHaveLength(1);
      expect(handoffCalls[0]).toMatchObject({
        kind: 'role_relay',
        toRoleId: REVIEWER_ROLE.roleId,
        shareSourceChat: true,
        note: '请审查 M2 前端合同'
      });
    });

    // Jump to delivered chat
    await user.click(await within(dialog).findByRole('button', { name: '打开接手对话' }));
    expect(onOpenChat).toHaveBeenCalledWith('chat-rev-9');

    // Search attached share -> read turns -> revoke
    const shareSearch = within(dialog).getByRole('searchbox', {
      name: '检索共享对话 上一棒开发记录'
    });
    await user.type(shareSearch, 'overlayStack{Enter}');
    expect(await within(dialog).findByText('接入 overlayStack 统一判定顶层覆盖层')).toBeVisible();
    await user.click(within(dialog).getByRole('button', { name: '查看前后轮上下文' }));
    expect(await within(dialog).findByText('抽屉 Escape 怎么不误关弹窗？')).toBeVisible();

    await user.click(within(dialog).getByRole('button', { name: '吊销检索权' }));
    expect(await within(dialog).findByText('已吊销检索权')).toBeVisible();
    expect(
      within(dialog).queryByRole('searchbox', { name: '检索共享对话 上一棒开发记录' })
    ).toBeNull();

    // Pressing Escape calls onClose and unmount returns focus to triggerBtn
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    unmount();
    expect(document.activeElement).toBe(triggerBtn);
    triggerBtn.remove();
  });
});

describe('TASK-SPACE-M2 ShareConversationTrigger & Dual-Mode Share Modal', () => {
  it('opens from ChatHeaderBar, consumes summaryDraft, supports Mode 1 turn multi-select and Mode 2 daily-chat promotion to new backlog task', async () => {
    const user = userEvent.setup();

    const preview: ConversationSharePreview = {
      chatId: 'chat-daily-1',
      title: '离线同步方案讨论',
      directory: null,
      turnCount: 4,
      turns: [
        { turnIndex: 1, userText: '聊聊离线缓存', assistantText: '建议先用 IndexedDB。', timestamp: NOW },
        { turnIndex: 2, userText: '冲突怎么解决？', assistantText: '采用乐观锁 revision 校验。', timestamp: NOW },
        { turnIndex: 3, userText: '测试策略呢？', assistantText: '补充并发冲突单测。', timestamp: NOW },
        { turnIndex: 4, userText: '总结一下结论', assistantText: '已整理成三步落地方案。', timestamp: NOW }
      ],
      summaryDraft: '已敲定离线缓存采用乐观锁 revision 校验，需补充并发冲突单测。'
    };

    const sharePayloads: Array<Record<string, unknown>> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();

      if (url.endsWith('/api/task-space/shares/preview') && method === 'POST') {
        return jsonResponse({ ok: true, data: preview });
      }
      if (url.includes('/api/task-space/summaries')) {
        return jsonResponse({
          ok: true,
          data: [
            {
              projectKey: '/repos/sidera',
              displayName: 'SIDERA',
              total: 1,
              backlog: 1,
              inProgress: 0,
              needsMe: 0,
              done: 0,
              hasBlackboard: true,
              managerRoleId: MANAGER_ROLE.roleId
            }
          ]
        });
      }
      if (url.includes('/api/roles')) {
        return jsonResponse([MANAGER_ROLE, CODER_ROLE]);
      }
      if (url.includes('/api/chats')) {
        return jsonResponse([
          makeChat({ chatId: 'chat-daily-1', title: '离线同步方案讨论' }),
          makeChat({ chatId: 'chat-target-2', title: '前端实现对话', directory: '/repos/sidera' })
        ]);
      }
      if (url.endsWith('/api/task-space/shares') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        sharePayloads.push(body);
        return jsonResponse(
          {
            ok: true,
            data: {
              share: makeShare({
                shareId: 'share-created-1',
                mode: body.mode as 'selected_turns' | 'summary_and_index',
                targetKind: body.targetKind as 'blackboard' | 'task' | 'chat',
                projectKey: typeof body.project === 'string' ? body.project : null
              }),
              ...(body.createTask !== undefined
                ? {
                    task: makeTask({
                      taskId: 'task-from-daily',
                      title: String((body.createTask as Record<string, unknown>).title)
                    })
                  }
                : {}),
              ...(body.targetKind === 'chat' ? { deliveredChatId: 'chat-target-2' } : {})
            }
          },
          201
        );
      }
      return jsonResponse({ ok: false, error: { code: 'not_found', message: 'unexpected' } }, 404);
    });

    // 1. Trigger from ChatHeaderBar for a no-directory daily chat -> promote to new project backlog task (Mode 2)
    const dailyChat = makeChat({
      chatId: 'chat-daily-1',
      title: '离线同步方案讨论',
      directory: undefined
    });

    const headerView = render(
      <ChatHeaderBar
        chat={dailyChat}
        role={CODER_ROLE}
        projectLabel="日常对话"
        chats={[
          dailyChat,
          makeChat({ chatId: 'chat-target-2', title: '前端实现对话', directory: '/repos/sidera' })
        ]}
        workspaceSummary={null}
        workspaceDrawerOpen={false}
        workspaceTab="tree"
        workspaceFilePreviewOpen={false}
        latestTurnDiff={null}
        turnDiffReview={null}
        gitDirtyCount={0}
        workspaceToggleRef={createRef()}
        onToggleWorkspaceFiles={vi.fn()}
        onOpenWorkspaceTab={vi.fn()}
        onToggleTurnDiff={vi.fn()}
        directorySuggestions={[]}
        directorySuggestionsState="ready"
        dirSwitchBlockedReason={null}
        onRequestDirectorySuggestions={vi.fn()}
        onSelectDirectory={vi.fn().mockResolvedValue(true)}
        menuOpen={false}
        menuRef={createRef()}
        menuTriggerRef={createRef()}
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
        onChatChanged={vi.fn()}
        onError={vi.fn()}
      />
    );

    await user.click(screen.getByRole('button', { name: '分享对话' }));
    const modal = await screen.findByRole('dialog', { name: '分享 / 转发对话' });
    expect(modal.querySelector('select')).toBeNull();

    // Mode 2 summary textarea hydrated from backend summaryDraft
    const summaryBox = await within(modal).findByLabelText('摘要内容（可按需修订）');
    expect(summaryBox).toHaveValue('已敲定离线缓存采用乐观锁 revision 校验，需补充并发冲突单测。');

    // Daily chat defaults to turning into a new backlog task card (createTask) with searchable: true
    await user.click(within(modal).getByRole('button', { name: '确认分享' }));
    await waitFor(() => {
      expect(sharePayloads).toHaveLength(1);
      expect(sharePayloads[0]).toMatchObject({
        sourceChatId: 'chat-daily-1',
        mode: 'summary_and_index',
        targetKind: 'task',
        project: '/repos/sidera',
        searchable: true,
        createTask: {
          title: '离线同步方案讨论',
          category: 'feature'
        }
      });
    });
    expect(await within(modal).findByText(/已转为任务卡「离线同步方案讨论」/)).toBeVisible();
    headerView.unmount();

    // 2. Mode 1 selected_turns: filter turns, select recent 3, and forward to another active chat
    const mode1View = render(
      <ShareConversationModal
        chatId="chat-daily-1"
        chatTitle="离线同步方案讨论"
        chatDirectory="/repos/sidera"
        knownRoles={[MANAGER_ROLE, CODER_ROLE]}
        knownChats={[
          dailyChat,
          makeChat({ chatId: 'chat-target-2', title: '前端实现对话', directory: '/repos/sidera' })
        ]}
        onClose={vi.fn()}
      />
    );

    const modal2 = await screen.findByRole('dialog', { name: '分享 / 转发对话' });
    await within(modal2).findByLabelText('摘要内容（可按需修订）');
    await user.click(within(modal2).getByRole('tab', { name: /勾选原话合并转发/ }));

    // Keyword filter finds turn 2
    const filterInput = within(modal2).getByRole('searchbox', { name: '按关键词筛选轮次' });
    await user.type(filterInput, '乐观锁');
    expect(within(modal2).getByText(/冲突怎么解决/)).toBeVisible();
    expect(within(modal2).queryByText(/聊聊离线缓存/)).toBeNull();
    await user.clear(filterInput);

    // Quick select recent 3 turns -> turns 2, 3, 4
    await user.click(within(modal2).getByRole('button', { name: '清空' }));
    await user.click(within(modal2).getByRole('button', { name: '最近 3 轮' }));
    expect(within(modal2).getByText('已选 3 / 4 轮')).toBeVisible();

    // Deliver to existing chat via StudioSelect
    await user.click(within(modal2).getByRole('button', { name: '转发给另一个对话' }));
    await user.click(within(modal2).getByRole('combobox', { name: '选择已有目标对话' }));
    await user.click(await screen.findByRole('option', { name: /前端实现对话/ }));
    await user.click(within(modal2).getByRole('button', { name: '确认分享' }));

    await waitFor(() => {
      expect(sharePayloads).toHaveLength(2);
      expect(sharePayloads[1]).toMatchObject({
        sourceChatId: 'chat-daily-1',
        mode: 'selected_turns',
        targetKind: 'chat',
        targetChatId: 'chat-target-2',
        selectedTurnIndices: [2, 3, 4]
      });
    });
    mode1View.unmount();
  });
});

describe('TASK-SPACE-M2 SSE live refresh & static Web redline audit', () => {
  it('refreshes board automatically when task_space.updated signal fires', async () => {
    let fetchCount = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/task-space/board')) {
        fetchCount += 1;
        return jsonResponse({
          ok: true,
          data: makeBoard({
            tasks:
              fetchCount === 1
                ? [makeTask({ taskId: 't-1', title: '初始任务' })]
                : [
                    makeTask({ taskId: 't-1', title: '初始任务' }),
                    makeTask({ taskId: 't-2', title: 'SSE 推送的新任务' })
                  ]
          })
        });
      }
      return jsonResponse({ ok: true, data: [] });
    });

    render(
      <ProjectTaskSpacePage
        project="/repos/sidera"
        roles={[MANAGER_ROLE, CODER_ROLE]}
      />
    );

    expect(await screen.findByText('初始任务')).toBeVisible();
    notifyTaskSpaceUpdated({ reason: 'task_space.updated', projectKey: '/repos/sidera' });
    expect(await screen.findByText('SSE 推送的新任务')).toBeVisible();
  });

  it('creates a new task via Dialog, submits review rework with note, and surfaces 409 blackboard conflict cleanly', async () => {
    const user = userEvent.setup();
    const createBodies: Array<Record<string, unknown>> = [];
    const reworkBodies: Array<Record<string, unknown>> = [];

    const initialTasks: TaskItemView[] = [
      makeTask({
        taskId: 'task-rev-2',
        title: '复核黑板并发锁',
        status: 'needs_me',
        effectiveStatus: 'needs_me',
        needsMeReason: 'review',
        effectiveNeedsMeReason: 'review',
        revision: 4
      })
    ];
    let boardTasks = [...initialTasks];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();

      if (url.includes('/api/task-space/board') && method === 'GET') {
        return jsonResponse({ ok: true, data: makeBoard({ tasks: boardTasks }) });
      }
      if (url.includes('/api/task-space/board') && method === 'PATCH') {
        return jsonResponse(
          { ok: false, error: { code: 'conflict', message: 'Revision conflict' } },
          409
        );
      }
      if (url.endsWith('/api/task-space/tasks') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        createBodies.push(body);
        const created = makeTask({
          taskId: 'task-created-1',
          title: String(body.title),
          category: (body.category as TaskItemView['category']) ?? 'feature',
          status: 'in_progress',
          effectiveStatus: 'in_progress',
          ownerRoleId: String(body.assignRoleId ?? '') || null
        });
        boardTasks = [...boardTasks, created];
        return jsonResponse({ ok: true, data: created }, 201);
      }
      if (url.endsWith('/api/task-space/tasks/task-rev-2/handoff') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        reworkBodies.push(body);
        boardTasks = boardTasks.map((t) =>
          t.taskId === 'task-rev-2'
            ? { ...t, status: 'in_progress', effectiveStatus: 'in_progress', needsMeReason: null, effectiveNeedsMeReason: null }
            : t
        );
        return jsonResponse({
          ok: true,
          data: {
            task: boardTasks.find((t) => t.taskId === 'task-rev-2')!,
            handoff: {
              handoffId: 'hf-rework',
              taskId: 'task-rev-2',
              projectKey: '/repos/sidera',
              kind: 'review_verdict',
              fromActor: 'local_owner',
              toRoleId: CODER_ROLE.roleId,
              fromChatId: null,
              toChatId: null,
              worktreePath: null,
              branch: null,
              note: String(body.note ?? ''),
              shareId: null,
              createdAt: NOW
            }
          }
        });
      }
      return jsonResponse({ ok: true, data: [] });
    });

    render(
      <ProjectTaskSpacePage
        project="/repos/sidera"
        roles={[MANAGER_ROLE, CODER_ROLE, REVIEWER_ROLE]}
      />
    );

    await screen.findByText('复核黑板并发锁');

    // Submit review rework with inline note
    await user.click(screen.getByRole('button', { name: '打回修改' }));
    const reworkInput = screen.getByRole('textbox', { name: '打回说明 复核黑板并发锁' });
    await user.type(reworkInput, '请补充 409 冲突重试按钮');
    await user.click(screen.getByRole('button', { name: '确认打回' }));
    await waitFor(() => {
      expect(reworkBodies).toHaveLength(1);
      expect(reworkBodies[0]).toMatchObject({
        kind: 'review_verdict',
        verdict: 'rework',
        note: '请补充 409 冲突重试按钮'
      });
    });

    // Open New Task dialog -> pick bugfix & assign role via StudioSelect -> create
    await user.click(screen.getByRole('button', { name: '新建任务' }));
    const dialog = await screen.findByRole('dialog', { name: '新建任务' });
    expect(dialog.querySelector('select')).toBeNull();
    await user.type(within(dialog).getByLabelText('任务标题'), '修复离线重试竞态');
    await user.click(within(dialog).getByRole('button', { name: '修 Bug' }));
    await user.click(within(dialog).getByRole('button', { name: '立即指派角色' }));
    await user.click(within(dialog).getByRole('combobox', { name: '选择立即指派的角色' }));
    await user.click(await screen.findByRole('option', { name: /全栈开发/ }));
    await user.click(within(dialog).getByRole('button', { name: '创建任务' }));

    await waitFor(() => {
      expect(createBodies).toHaveLength(1);
      expect(createBodies[0]).toMatchObject({
        project: '/repos/sidera',
        title: '修复离线重试竞态',
        category: 'bugfix',
        assignRoleId: CODER_ROLE.roleId
      });
    });
    expect(await screen.findByText('修复离线重试竞态')).toBeVisible();

    // Blackboard 409 conflict displays nested error recovery cleanly
    await user.click(screen.getByRole('button', { name: '展开共享黑板' }));
    const sidePanel = screen.getByRole('complementary', { name: '项目概况与共享黑板' });
    await user.click(within(sidePanel).getByRole('button', { name: '编辑' }));
    await user.click(within(sidePanel).getByRole('button', { name: '保存黑板' }));
    expect(await within(sidePanel).findByText(/版本冲突/)).toBeVisible();
    expect(within(sidePanel).getByRole('button', { name: '重新加载' })).toBeVisible();
  });

  it('mounts ProjectTaskSpacePage inside App for /task-space?project=... and bridges EventSource task_space.updated', async () => {
    const listeners = new Map<string, Set<(event: MessageEvent<string>) => void>>();
    class FakeEventSource {
      readonly url: string;
      constructor(url: string) {
        this.url = url;
      }
      addEventListener(type: string, cb: (event: MessageEvent<string>) => void) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(cb);
      }
      removeEventListener(type: string, cb: (event: MessageEvent<string>) => void) {
        listeners.get(type)?.delete(cb);
      }
      close() {}
    }
    const origEventSource = window.EventSource;
    window.EventSource = FakeEventSource as unknown as typeof EventSource;

    let boardFetchCount = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/task-space/board')) {
        boardFetchCount += 1;
        return jsonResponse({
          ok: true,
          data: makeBoard({
            tasks:
              boardFetchCount === 1
                ? [makeTask({ taskId: 'app-t1', title: 'App 路由挂载验证任务' })]
                : [
                    makeTask({ taskId: 'app-t1', title: 'App 路由挂载验证任务' }),
                    makeTask({ taskId: 'app-t2', title: 'SSE 实时增量任务' })
                  ]
          })
        });
      }
      if (url.includes('/api/task-space/summaries')) {
        return jsonResponse({
          ok: true,
          data: [
            {
              projectKey: '/repos/sidera',
              displayName: 'SIDERA',
              total: 1,
              backlog: 1,
              inProgress: 0,
              needsMe: 0,
              done: 0,
              hasBlackboard: true,
              managerRoleId: MANAGER_ROLE.roleId
            }
          ]
        });
      }
      if (url.includes('/api/chats')) {
        return jsonResponse([
          makeChat({ chatId: 'c-1', title: '主分支开发', directory: '/repos/sidera' })
        ]);
      }
      if (url.includes('/api/roles')) return jsonResponse([MANAGER_ROLE, CODER_ROLE]);
      if (url.includes('/api/runtime-configs')) return jsonResponse([CONFIG]);
      if (url.includes('/api/runtimes/brands')) return jsonResponse({});
      if (url.includes('/api/runtimes')) return jsonResponse({ installations: [RUNTIME], preferences: {} });
      if (url.includes('/api/credentials')) return jsonResponse([]);
      if (url.includes('/api/resources')) return jsonResponse([]);
      if (url.includes('/workspace')) {
        return jsonResponse(makeWorkspace('c-1', '/repos/sidera', '/repos/sidera', 'main', false));
      }
      if (url.includes('/inputs')) return jsonResponse([]);
      return jsonResponse({ ok: true, data: {} });
    });

    window.history.pushState({}, '', '/task-space?project=%2Frepos%2Fsidera');

    try {
      render(<App />);
      expect(await screen.findByText('App 路由挂载验证任务')).toBeVisible();
      expect(document.getElementById('workbench-sidebar')).not.toBeNull();

      const sseHandlers = listeners.get('task_space.updated');
      expect(sseHandlers && sseHandlers.size > 0).toBe(true);
      for (const handler of sseHandlers!) {
        handler(
          new MessageEvent('task_space.updated', {
            data: JSON.stringify({ projectKey: '/repos/sidera', taskId: 'app-t2' })
          })
        );
      }

      expect(await screen.findByText('SSE 实时增量任务')).toBeVisible();
    } finally {
      window.EventSource = origEventSource;
      window.history.pushState({}, '', '/');
    }
  });

  it('keeps apps/web/src/features/task-space 100% free of forbidden Web redlines and keeps overlays below StudioSelect z-index 70', () => {
    const dir = path.resolve(import.meta.dirname, '../src/features/task-space');
    const files = fs.readdirSync(dir).map((name) => path.join(dir, name));
    expect(files.length).toBeGreaterThanOrEqual(8);
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      expect(content).not.toMatch(/<select\b/);
      expect(content).not.toMatch(/var\(--text\)/);
      expect(content).not.toMatch(/var\(--font-sans\)/);
      expect(content).not.toMatch(/var\(--accent\)/);
      expect(content).not.toMatch(/transition\s*:\s*all\b/);
    }
    const css = fs.readFileSync(path.join(dir, 'task-space.css'), 'utf8');
    const zIndexes = [...css.matchAll(/z-index\s*:\s*(\d+)/g)].map((m) => Number(m[1]));
    expect(zIndexes.length).toBeGreaterThanOrEqual(3);
    for (const z of zIndexes) {
      expect(z).toBeLessThan(70);
    }
  });
});

describe('TASK-SPACE-M2 R2 regressions (R2-01..R2-05)', () => {
  it('R2-01: merges topic===defaultLabel [Task] chats into one project group and deduplicates ProjectTaskSpaceNavSlot across custom topic groups', async () => {
    const summaries: ProjectTaskSpaceSummary[] = [
      {
        projectKey: '/repos/billing-hub',
        displayName: 'billing-hub',
        total: 3,
        backlog: 1,
        inProgress: 2,
        needsMe: 0,
        done: 0,
        hasBlackboard: true,
        managerRoleId: MANAGER_ROLE.roleId
      }
    ];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/task-space/summaries')) {
        return jsonResponse({ ok: true, data: summaries });
      }
      return jsonResponse({ ok: true, data: [] });
    });

    const plainChat = makeChat({
      chatId: 'bh-plain',
      title: '普通项目对话',
      directory: '/repos/billing-hub'
    });
    const worktreeChat = makeChat({
      chatId: 'bh-wt',
      title: 'Worktree 导出改造',
      directory: '/repos/billing-hub-wt-export'
    });
    const taskChat = makeChat({
      chatId: 'bh-task',
      title: '[Task] 拆解账单任务',
      directory: '/repos/billing-hub',
      topic: 'billing-hub'
    });
    const customTopicChat = makeChat({
      chatId: 'bh-custom',
      title: '自定义主话题讨论',
      directory: '/repos/billing-hub',
      topic: 'PulseBoard v0.2'
    });

    const { container } = render(
      <WorkbenchSidebar
        active="chats"
        grouping="by-project"
        chats={[plainChat, worktreeChat, taskChat, customTopicChat]}
        roles={[MANAGER_ROLE, CODER_ROLE]}
        configs={[CONFIG]}
        runtimes={[RUNTIME]}
        workspaceByChatId={{
          [plainChat.chatId]: makeWorkspace(plainChat.chatId, '/repos/billing-hub', '/repos/billing-hub', 'main', false),
          [worktreeChat.chatId]: makeWorkspace(
            worktreeChat.chatId,
            '/repos/billing-hub-wt-export',
            '/repos/billing-hub',
            'feat/wt-export',
            true
          ),
          [taskChat.chatId]: makeWorkspace(taskChat.chatId, '/repos/billing-hub', '/repos/billing-hub', 'main', false),
          [customTopicChat.chatId]: makeWorkspace(
            customTopicChat.chatId,
            '/repos/billing-hub',
            '/repos/billing-hub',
            'main',
            false
          )
        }}
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
      />
    );

    const groupNames = [...container.querySelectorAll('.workbench-project-group__name')].map(
      (el) => el.textContent
    );
    expect(groupNames.filter((name) => name === 'billing-hub')).toHaveLength(1);
    expect(groupNames).toContain('PulseBoard v0.2');

    await waitFor(() => {
      const slots = container.querySelectorAll('.ts-nav-slot[data-task-space-project="/repos/billing-hub"]');
      expect(slots).toHaveLength(1);
      expect(slots[0]).toHaveTextContent('运行 2');
    });
  });

  it('R2-02: closes narrow blackboard on Escape returning focus, auto-collapses on <1200 resize, traps Tab in TaskDetailDrawer, and falls back focus when original trigger disconnects', async () => {
    const user = userEvent.setup();
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 });

    const task1 = makeTask({ taskId: 'task-focus-1', title: '焦点守卫测试任务', status: 'backlog' });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/task-space/board')) {
        return jsonResponse({ ok: true, data: makeBoard({ tasks: [task1] }) });
      }
      if (url.endsWith('/api/task-space/tasks/task-focus-1')) {
        return jsonResponse({
          ok: true,
          data: { task: task1, space: makeBoard().space, handoffs: [], shares: [] } satisfies TaskDetailView
        });
      }
      return jsonResponse({ ok: true, data: [] });
    });

    try {
      const view = render(
        <ProjectTaskSpacePage project="/repos/sidera" roles={[MANAGER_ROLE, CODER_ROLE]} />
      );
      await screen.findByText('焦点守卫测试任务');
      expect(screen.getByRole('complementary', { name: '项目概况与共享黑板' })).toBeVisible();

      // Resizing across 1200px into narrow mode automatically collapses default-open blackboard
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1100 });
      fireEvent(window, new Event('resize'));
      await waitFor(() => {
        expect(screen.queryByRole('complementary', { name: '项目概况与共享黑板' })).toBeNull();
      });

      // Re-opening in narrow mode and pressing Escape closes blackboard and restores focus to toggle button
      const toggleBtn = screen.getByRole('button', { name: '展开共享黑板' });
      await user.click(toggleBtn);
      expect(screen.getByRole('complementary', { name: '项目概况与共享黑板' })).toBeVisible();
      fireEvent.keyDown(document, { key: 'Escape' });
      await waitFor(() => {
        expect(screen.queryByRole('complementary', { name: '项目概况与共享黑板' })).toBeNull();
      });
      expect(document.activeElement).toBe(toggleBtn);

      // Drawer Tab focus trap & disconnected-trigger fallback to card title button
      const detachedTrigger = document.createElement('button');
      const onDrawerClose = vi.fn();
      const drawerView = render(
        <TaskDetailDrawer
          taskId="task-focus-1"
          roles={[MANAGER_ROLE, CODER_ROLE]}
          returnFocusTo={detachedTrigger}
          onClose={onDrawerClose}
        />
      );
      const dialog = await screen.findByRole('dialog', { name: '任务详情：焦点守卫测试任务' });
      const closeBtn = within(dialog).getByRole('button', { name: '关闭任务详情抽屉' });
      closeBtn.focus();
      fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).not.toBe(closeBtn);

      drawerView.unmount();
      const fallbackCardBtn = view.container.querySelector<HTMLElement>(
        '[data-task-id="task-focus-1"] .ts-card__title-btn'
      );
      expect(fallbackCardBtn).not.toBeNull();
      expect(document.activeElement).toBe(fallbackCardBtn);
      view.unmount();
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: originalWidth
      });
    }
  });

  it('R2-03: omits project on daily->chat existing/new-role shares and prefers canonical repoRoot over worktree preview dir', async () => {
    const user = userEvent.setup();
    const sharePayloads: Array<Record<string, unknown>> = [];

    const dailyPreview: ConversationSharePreview = {
      chatId: 'chat-private-1',
      title: '私人备忘',
      directory: null,
      turnCount: 1,
      turns: [{ turnIndex: 1, userText: '私密事项', assistantText: '已记录。', timestamp: NOW }],
      summaryDraft: '私人备忘摘要'
    };
    const wtPreview: ConversationSharePreview = {
      chatId: 'chat-wt-1',
      title: 'Worktree 讨论',
      directory: '/repos/billing-hub-wt-export',
      turnCount: 1,
      turns: [{ turnIndex: 1, userText: '导表设计', assistantText: '已梳理。', timestamp: NOW }],
      summaryDraft: 'Worktree 摘要'
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.endsWith('/api/task-space/shares/preview') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { chatId: string };
        return jsonResponse({ ok: true, data: body.chatId === 'chat-wt-1' ? wtPreview : dailyPreview });
      }
      if (url.includes('/api/task-space/summaries')) {
        return jsonResponse({
          ok: true,
          data: [
            {
              projectKey: '/repos/billing-hub',
              displayName: 'billing-hub',
              total: 1,
              backlog: 1,
              inProgress: 0,
              needsMe: 0,
              done: 0,
              hasBlackboard: true,
              managerRoleId: MANAGER_ROLE.roleId
            }
          ]
        });
      }
      if (url.endsWith('/api/task-space/shares') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        sharePayloads.push(body);
        return jsonResponse(
          { ok: true, data: { share: makeShare({ projectKey: null }), deliveredChatId: 'chat-private-2' } },
          201
        );
      }
      return jsonResponse({ ok: true, data: [] });
    });

    // 1. Daily chat -> existing daily chat: must NOT send project
    const v1 = render(
      <ShareConversationModal
        chatId="chat-private-1"
        chatTitle="私人备忘"
        chatDirectory={undefined}
        knownRoles={[MANAGER_ROLE, CODER_ROLE]}
        knownChats={[
          makeChat({ chatId: 'chat-private-1', title: '私人备忘', directory: undefined }),
          makeChat({ chatId: 'chat-private-2', title: '另一日常私聊', directory: undefined })
        ]}
        onClose={vi.fn()}
      />
    );
    const m1 = await screen.findByRole('dialog', { name: '分享 / 转发对话' });
    await within(m1).findByLabelText('摘要内容（可按需修订）');
    await user.click(within(m1).getByRole('button', { name: '转发给另一个对话' }));
    await user.click(within(m1).getByRole('combobox', { name: '选择已有目标对话' }));
    await user.click(await screen.findByRole('option', { name: /另一日常私聊/ }));
    await user.click(within(m1).getByRole('button', { name: '确认分享' }));
    await waitFor(() => expect(sharePayloads).toHaveLength(1));
    expect('project' in sharePayloads[0]!).toBe(false);
    expect('operationId' in sharePayloads[0]!).toBe(false);
    v1.unmount();

    // 2. Daily chat -> new_role_chat: must NOT inject unrelated summaries[0] project/directory
    const v2 = render(
      <ShareConversationModal
        chatId="chat-private-1"
        chatTitle="私人备忘"
        chatDirectory={undefined}
        knownRoles={[MANAGER_ROLE, CODER_ROLE]}
        knownChats={[]}
        onClose={vi.fn()}
      />
    );
    const m2 = await screen.findByRole('dialog', { name: '分享 / 转发对话' });
    await within(m2).findByLabelText('摘要内容（可按需修订）');
    await user.click(within(m2).getByRole('button', { name: '转发给另一个对话' }));
    await user.click(within(m2).getByRole('button', { name: '新建目标角色对话' }));
    await user.click(within(m2).getByRole('combobox', { name: '选择新建对话的角色' }));
    await user.click(await screen.findByRole('option', { name: /全栈开发/ }));
    await user.click(within(m2).getByRole('button', { name: '确认分享' }));
    await waitFor(() => expect(sharePayloads).toHaveLength(2));
    expect('project' in sharePayloads[1]!).toBe(false);
    expect((sharePayloads[1]!.createTargetChat as Record<string, unknown>).directory).toBeUndefined();
    v2.unmount();

    // 3. Linked Worktree chat with repoRoot chatDirectory displays canonical main repo name
    const v3 = render(
      <ShareConversationModal
        chatId="chat-wt-1"
        chatTitle="Worktree 讨论"
        chatDirectory="/repos/billing-hub"
        knownRoles={[CODER_ROLE]}
        knownChats={[]}
        onClose={vi.fn()}
      />
    );
    const m3 = await screen.findByRole('dialog', { name: '分享 / 转发对话' });
    await within(m3).findByLabelText('摘要内容（可按需修订）');
    const projectCombo = within(m3).getByRole('combobox', { name: '选择目标项目' });
    expect(projectCombo).toHaveTextContent('billing-hub');
    expect(projectCombo).not.toHaveTextContent('billing-hub-wt-export');
    v3.unmount();
  });

  it('R2-04: preserves ShareConversationModal & TaskDetailDrawer drafts under polling/chats.changed, localizes User: snippet, catches up in-flight summaries, and refreshes worktree board SSE', async () => {
    const user = userEvent.setup();
    let previewCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.endsWith('/api/task-space/shares/preview') && method === 'POST') {
        previewCalls += 1;
        return jsonResponse({
          ok: true,
          data: {
            chatId: 'chat-poll-1',
            title: '运行中对话',
            directory: '/repos/sidera',
            turnCount: 1,
            turns: [{ turnIndex: 1, userText: '问题', assistantText: '回答', timestamp: NOW }],
            summaryDraft: '初始草稿'
          }
        });
      }
      if (url.includes('/api/task-space/summaries')) {
        return jsonResponse({ ok: true, data: [] });
      }
      return jsonResponse({ ok: true, data: [] });
    });

    // 1. ShareConversationModal does NOT reload or overwrite user edit when knownChats updates
    const chatA = makeChat({ chatId: 'chat-poll-1', title: '运行中对话', directory: '/repos/sidera' });
    const modalView = render(
      <ShareConversationModal
        chatId="chat-poll-1"
        chatTitle="运行中对话"
        chatDirectory="/repos/sidera"
        knownRoles={[CODER_ROLE]}
        knownChats={[chatA]}
        onClose={vi.fn()}
      />
    );
    const summaryInput = await screen.findByLabelText('摘要内容（可按需修订）');
    await user.clear(summaryInput);
    await user.type(summaryInput, '用户正在编辑的自定义摘要');
    expect(previewCalls).toBe(1);

    modalView.rerender(
      <ShareConversationModal
        chatId="chat-poll-1"
        chatTitle="运行中对话"
        chatDirectory="/repos/sidera"
        knownRoles={[CODER_ROLE]}
        knownChats={[{ ...chatA, updatedAt: '2026-12-13T12:05:00.000Z' }]}
        onClose={vi.fn()}
      />
    );
    expect(previewCalls).toBe(1);
    expect(screen.getByLabelText('摘要内容（可按需修订）')).toHaveValue('用户正在编辑的自定义摘要');
    modalView.unmount();

    // 2. TaskDetailDrawer preserves dirty drafts on background chats.changed & localizes User: snippet
    let detailCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/task-space/tasks/task-dirty-1')) {
        detailCalls += 1;
        return jsonResponse({
          ok: true,
          data: {
            task: makeTask({
              taskId: 'task-dirty-1',
              title: '原始标题',
              revision: detailCalls > 1 ? 2 : 1
            }),
            space: makeBoard().space,
            handoffs: [],
            shares: [makeShare({ shareId: 'share-cn-1', taskId: 'task-dirty-1', title: '中文前缀测试' })]
          }
        });
      }
      if (url.includes('/api/task-space/shares/share-cn-1/search')) {
        return jsonResponse({
          ok: true,
          data: {
            shareId: 'share-cn-1',
            query: '税率',
            totalHits: 1,
            hits: [
              {
                shareId: 'share-cn-1',
                turnIndex: 1,
                userText: '税率规则怎么定？',
                assistantText: '按万分位。',
                snippet: 'User: 税率规则怎么定？',
                score: 1,
                matchedVia: 'like_fallback'
              }
            ]
          }
        });
      }
      return jsonResponse({ ok: true, data: [] });
    });

    const drawerView = render(
      <TaskDetailDrawer
        taskId="task-dirty-1"
        roles={[CODER_ROLE]}
        onClose={vi.fn()}
      />
    );
    const titleInput = await screen.findByLabelText('任务标题');
    await user.clear(titleInput);
    await user.type(titleInput, '尚未保存的新标题');

    notifyTaskSpaceUpdated({ reason: 'chats.changed' });
    await waitFor(() => expect(detailCalls).toBeGreaterThanOrEqual(2));
    expect(screen.getByLabelText('任务标题')).toHaveValue('尚未保存的新标题');
    expect(await screen.findByText(/远端任务已有新版本/)).toBeVisible();

    const shareSearch = screen.getByRole('searchbox', { name: '检索共享对话 中文前缀测试' });
    await user.type(shareSearch, '税率{Enter}');
    expect(await screen.findByText('用户：税率规则怎么定？')).toBeVisible();
    drawerView.unmount();

    // 3. Worktree board matches canonical space.projectKey on task_space.updated SSE
    let wtBoardCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/task-space/board')) {
        wtBoardCalls += 1;
        return jsonResponse({
          ok: true,
          data: makeBoard({
            space: { ...makeBoard().space, projectKey: '/repos/sidera' },
            tasks:
              wtBoardCalls === 1
                ? [makeTask({ taskId: 'wt-1', title: 'Worktree 初始卡' })]
                : [
                    makeTask({ taskId: 'wt-1', title: 'Worktree 初始卡' }),
                    makeTask({ taskId: 'wt-2', title: '主仓 SSE 同步卡' })
                  ]
          })
        });
      }
      return jsonResponse({ ok: true, data: [] });
    });

    const wtView = render(
      <ProjectTaskSpacePage project="/repos/sidera-wt-m2" roles={[CODER_ROLE]} />
    );
    expect(await screen.findByText('Worktree 初始卡')).toBeVisible();
    notifyTaskSpaceUpdated({ reason: 'task_space.updated', projectKey: '/repos/sidera' });
    expect(await screen.findByText('主仓 SSE 同步卡')).toBeVisible();
    wtView.unmount();

    // 4. In-flight summaries catchup: mutation during first request triggers follow-up fetch
    resetTaskSpaceClientCacheForTests();
    let resolveFirstSummaries!: (res: Response) => void;
    let summariesFetchCount = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/task-space/summaries')) {
        summariesFetchCount += 1;
        if (summariesFetchCount === 1) {
          return new Promise<Response>((resolve) => {
            resolveFirstSummaries = resolve;
          });
        }
        return Promise.resolve(
          jsonResponse({
            ok: true,
            data: [
              {
                projectKey: '/repos/sidera',
                displayName: 'SIDERA',
                total: 2,
                backlog: 0,
                inProgress: 2,
                needsMe: 0,
                done: 0,
                hasBlackboard: false,
                managerRoleId: null
              }
            ]
          })
        );
      }
      return Promise.resolve(jsonResponse({ ok: true, data: [] }));
    });

    const sidebarView = render(
      <WorkbenchSidebar
        active="chats"
        grouping="by-project"
        chats={[makeChat({ chatId: 's-1', title: '开发', directory: '/repos/sidera' })]}
        roles={[CODER_ROLE]}
        configs={[CONFIG]}
        runtimes={[RUNTIME]}
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
      />
    );
    await waitFor(() => expect(summariesFetchCount).toBe(1));
    notifyTaskSpaceUpdated({ reason: 'task_space.updated', projectKey: '/repos/sidera' });
    resolveFirstSummaries(jsonResponse({ ok: true, data: [] }));
    await waitFor(() => {
      expect(summariesFetchCount).toBe(2);
      expect(sidebarView.container.querySelector('.ts-nav-slot')).toHaveTextContent('运行 2');
    });
    sidebarView.unmount();
  });

  it('R2-05: wakes paused_error blocked cards via review_verdict rework, keeps pure manual fallback, and parses flat error message cleanly', async () => {
    const user = userEvent.setup();
    const handoffBodies: Array<Record<string, unknown>> = [];

    const blockedTask = makeTask({
      taskId: 'task-blocked-1',
      title: '运行报错阻塞任务',
      status: 'in_progress',
      effectiveStatus: 'needs_me',
      needsMeReason: null,
      effectiveNeedsMeReason: 'blocked',
      activeChatId: 'chat-paused-1',
      ownerRoleId: CODER_ROLE.roleId,
      pulse: {
        chatId: 'chat-paused-1',
        exists: true,
        archived: false,
        title: '报错会话',
        runState: 'paused_error'
      }
    });
    const pureManualTask = makeTask({
      taskId: 'task-manual-pure',
      title: '纯手工待处理卡',
      status: 'needs_me',
      effectiveStatus: 'needs_me',
      needsMeReason: 'manual',
      effectiveNeedsMeReason: 'manual',
      activeChatId: null,
      ownerRoleId: null
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/api/task-space/board')) {
        return jsonResponse({
          ok: true,
          data: makeBoard({ tasks: [blockedTask, pureManualTask] })
        });
      }
      if (url.endsWith('/api/task-space/tasks/task-blocked-1/handoff') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        handoffBodies.push(body);
        return jsonResponse({
          ok: true,
          data: {
            task: { ...blockedTask, effectiveStatus: 'in_progress', effectiveNeedsMeReason: null },
            handoff: {
              handoffId: 'hf-resume',
              taskId: 'task-blocked-1',
              projectKey: '/repos/sidera',
              kind: 'review_verdict',
              fromActor: 'local_owner',
              toRoleId: CODER_ROLE.roleId,
              fromChatId: null,
              toChatId: 'chat-paused-1',
              worktreePath: null,
              branch: null,
              note: String(body.note ?? ''),
              shareId: null,
              createdAt: NOW
            }
          }
        });
      }
      if (url.includes('/api/task-space/tasks/flat-err')) {
        return jsonResponse(
          { error: 'forbidden_origin', message: 'Cross-origin write rejected.' },
          403
        );
      }
      return jsonResponse({ ok: true, data: [] });
    });

    render(
      <ProjectTaskSpacePage project="/repos/sidera" roles={[MANAGER_ROLE, CODER_ROLE]} />
    );

    const blockedCard = (await screen.findByText('运行报错阻塞任务')).closest('article')!;
    expect(within(blockedCard).getByRole('button', { name: '通过完成' })).toBeVisible();
    await user.click(within(blockedCard).getByRole('button', { name: '补充指令继续' }));
    const noteInput = within(blockedCard).getByRole('textbox', { name: '补充指令 运行报错阻塞任务' });
    await user.type(noteInput, '改用离线 mock 重跑单测');
    await user.click(within(blockedCard).getByRole('button', { name: '发送并继续' }));

    await waitFor(() => {
      expect(handoffBodies).toHaveLength(1);
      expect(handoffBodies[0]).toMatchObject({
        kind: 'review_verdict',
        verdict: 'rework',
        note: '改用离线 mock 重跑单测'
      });
      expect('operationId' in handoffBodies[0]!).toBe(false);
    });

    // Pure manual card without chat or role keeps fallback [继续推进] alongside [通过完成]
    const manualCard = screen.getByText('纯手工待处理卡').closest('article')!;
    expect(within(manualCard).getByRole('button', { name: '通过完成' })).toBeVisible();
    expect(within(manualCard).getByRole('button', { name: '继续推进' })).toBeVisible();

    // Flat error envelope extracts code + human message
    await expect(taskSpaceApi.getTaskDetail('flat-err')).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof TaskSpaceApiError &&
        err.status === 403 &&
        err.code === 'forbidden_origin' &&
        err.message === 'Cross-origin write rejected.'
      );
    });
  });
});
