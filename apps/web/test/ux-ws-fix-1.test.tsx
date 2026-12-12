// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createRef } from 'react';

import { ApiError, chatApi } from '../src/shared/api/client.js';
import { WorkbenchSidebar } from '../src/app/WorkbenchSidebar.js';
import { ChatHeaderBar } from '../src/features/chat/ChatHeaderBar.js';
import { ChatMarkdown } from '../src/features/chat/ChatMarkdown.js';
import { ChatWorkspace } from '../src/features/chat/ChatWorkspace.js';
import { ChatWorkspaceDrawer } from '../src/features/chat/ChatWorkspaceDrawer.js';
import { OpenInAppButton } from '../src/features/chat/OpenInAppButton.js';
import {
  buildWorkspaceFileIndex,
  hasPendingWorkspaceFileCandidate,
  parseWorkspaceFileReference,
  resolveWorkspaceFileTarget
} from '../src/features/chat/MarkdownFileLink.js';
import { TurnActivityTimeline } from '../src/features/chat/TurnActivityTimeline.js';
import { WorkspaceFilePreviewPane } from '../src/features/chat/WorkspaceFilePreviewPane.js';
import { buildExecutionTrace } from '../src/features/chat/trace.js';
import type {
  ChatSummary,
  ChatWorkspaceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from '../src/features/chat/types.js';

const NOW = '2026-12-12T10:00:00.000Z';

class FakeEventSource {
  readonly url: string;
  close = vi.fn();
  addEventListener = vi.fn();
  removeEventListener = vi.fn();

  constructor(url: string) {
    this.url = url;
  }
}

function makeRole(overrides: Partial<RoleSummary> = {}): RoleSummary {
  return {
    roleId: overrides.roleId ?? 'role-coder',
    name: overrides.name ?? 'Coder',
    description: overrides.description ?? 'Code implementation role',
    instructions: '',
    revision: 1,
    createdAt: NOW,
    updatedAt: NOW,
    archived: false,
    resources: [],
    missing: [],
    runnable: true,
    ...overrides
  };
}

function makeChat(overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    chatId: overrides.chatId ?? 'chat-1',
    roleId: overrides.roleId ?? 'role-coder',
    title: overrides.title ?? '默认任务',
    directory: overrides.directory,
    parentChatId: overrides.parentChatId,
    pinnedAt: overrides.pinnedAt,
    status: overrides.status ?? 'active',
    queuePaused: overrides.queuePaused ?? false,
    settings: overrides.settings ?? {},
    revision: overrides.revision ?? 1,
    currentInputId: overrides.currentInputId,
    currentExecutionId: overrides.currentExecutionId,
    currentExecutionState: overrides.currentExecutionState,
    todoSummary: overrides.todoSummary,
    createdAt: overrides.createdAt ?? NOW,
    updatedAt: overrides.updatedAt ?? NOW
  };
}

function makeWorkspaceSummary(
  chatId: string,
  directory: string | null,
  options: {
    readonly status?: ChatWorkspaceSummary['status'];
    readonly branch?: string | null;
    readonly isWorktree?: boolean;
    readonly repoRoot?: string;
    readonly worktreeRoot?: string;
    readonly isGitRepo?: boolean;
  } = {}
): ChatWorkspaceSummary {
  const isGitRepo = options.isGitRepo ?? directory !== null;
  const repoRoot = options.repoRoot ?? directory ?? '/repo/taskpulse';
  const worktreeRoot = options.worktreeRoot ?? directory ?? repoRoot;
  return {
    chatId,
    status: options.status ?? (directory === null ? 'no_directory' : 'ready'),
    workspaceDirectory: directory,
    directoryName: directory ? directory.split('/').filter(Boolean).at(-1) ?? null : null,
    projectContextAuthorized: true,
    isGitRepo,
    git:
      isGitRepo && directory !== null
        ? {
            branch: options.branch === undefined ? 'main' : options.branch,
            detached: false,
            headShortSha: 'abc1234',
            ahead: 0,
            behind: 0,
            worktreeRoot,
            repoRoot,
            isWorktree: options.isWorktree ?? false,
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
        : null
  };
}

const DEFAULT_CONFIG: RuntimeConfigSummary = {
  configId: 'cfg-1',
  name: 'Codex Default',
  runtimeId: 'codex',
  model: { providerId: 'openai', modelId: 'gpt-5' },
  thinking: { variant: 'medium' },
  permissionMode: 'auto',
  revision: 1,
  createdAt: NOW,
  updatedAt: NOW,
  archived: false
};

const DEFAULT_RUNTIME: RuntimeInstallation = {
  runtimeId: 'codex',
  kind: 'codex',
  brand: 'codex',
  executablePath: '/usr/local/bin/codex',
  source: 'path',
  version: '1.0.0',
  status: 'ready',
  capabilities: {
    supportsModelSelection: true,
    supportsThinkingSelection: true,
    supportsPermissionModes: ['auto'],
    supportsSessionResume: true,
    supportsSessionDirectoryMove: false,
    supportsCompaction: true
  },
  models: []
};

describe('UX-WS-FIX-1 regression suite', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.stubGlobal('EventSource', FakeEventSource);
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn()
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('WSF-01 smart workspace file resolution & Chinese error messages', () => {
    it('strips ./ and chatDirectory prefixes while rejecting outside absolute paths', () => {
      expect(parseWorkspaceFileReference('./src/store.mjs:8-12', '/repo/taskpulse')).toEqual({
        relativePath: 'src/store.mjs',
        lineStart: 8,
        lineEnd: 12
      });
      expect(
        parseWorkspaceFileReference('/repo/taskpulse/src/store.mjs#L5-L9', '/repo/taskpulse')
      ).toEqual({
        relativePath: 'src/store.mjs',
        lineStart: 5,
        lineEnd: 9
      });
      expect(parseWorkspaceFileReference('/etc/hosts', '/repo/taskpulse')).toBeNull();

      expect(
        hasPendingWorkspaceFileCandidate('纯文字总结，没有任何文件候选。', '/repo/taskpulse')
      ).toBe(false);
      expect(
        hasPendingWorkspaceFileCandidate('明确路径 `src/store.mjs` 无需模糊索引。', '/repo/taskpulse')
      ).toBe(false);
      expect(
        hasPendingWorkspaceFileCandidate('```ts\nconst x = "`store.mjs`";\n```', '/repo/taskpulse')
      ).toBe(false);
      expect(
        hasPendingWorkspaceFileCandidate('核心逻辑位于 `store.mjs`。', '/repo/taskpulse')
      ).toBe(true);
      expect(
        hasPendingWorkspaceFileCandidate('详见 [入口](taskpulse/src/store.mjs#L5)', '/repo/taskpulse')
      ).toBe(true);
    });

    it('resolves repo-prefixed and bare filenames against WorkspaceFileIndex and suppresses non-existent bare chips when index is complete', () => {
      const index = buildWorkspaceFileIndex(
        [
          { path: 'src/store.mjs' },
          { path: 'src/index.ts' },
          { path: 'packages/core/index.ts' },
          { path: 'nested/deep/app.ts' },
          { path: 'app.ts' }
        ],
        '/repo/taskpulse',
        true
      );

      expect(
        resolveWorkspaceFileTarget(
          { relativePath: 'taskpulse/src/store.mjs', lineStart: 4, lineEnd: 4 },
          index
        )
      ).toEqual({
        relativePath: 'src/store.mjs',
        lineStart: 4,
        lineEnd: 4
      });

      expect(
        resolveWorkspaceFileTarget(
          { relativePath: 'store.mjs', lineStart: 12, lineEnd: 12 },
          index
        )
      ).toEqual({
        relativePath: 'src/store.mjs',
        lineStart: 12,
        lineEnd: 12,
        displayLabel: 'store.mjs:12'
      });

      // Root file ranks shallower than nested/deep/app.ts and omits redundant displayLabel
      expect(resolveWorkspaceFileTarget({ relativePath: 'app.ts' }, index)).toEqual({
        relativePath: 'app.ts'
      });

      // Missing bare filename suppressed when indexedComplete=true, while explicit path remains clickable
      expect(resolveWorkspaceFileTarget({ relativePath: 'tasks.json' }, index)).toBeNull();
      expect(resolveWorkspaceFileTarget({ relativePath: 'missing/tasks.json' }, index)).toEqual({
        relativePath: 'missing/tasks.json'
      });

      const onOpen = vi.fn();
      const { container } = render(
        <ChatMarkdown
          source="查看 `store.mjs`、`tasks.json` 与 `missing/tasks.json`"
          chatId="c-1"
          chatDirectory="/repo/taskpulse"
          fileIndex={index}
          onOpenWorkspaceFile={onOpen}
        />
      );

      const chips = Array.from(container.querySelectorAll('.chat-file-chip'));
      expect(chips.map((el) => el.textContent?.trim())).toEqual([
        'store.mjs',
        'missing/tasks.json'
      ]);
      // Non-existent bare filename renders as plain code, not clickable chip
      const inlineCodes = Array.from(container.querySelectorAll('code'));
      expect(inlineCodes.some((el) => el.textContent === 'tasks.json')).toBe(true);

      fireEvent.click(chips[0]!);
      expect(onOpen).toHaveBeenCalledWith({
        relativePath: 'src/store.mjs',
        displayLabel: 'store.mjs'
      });
    });

    it('resolves TurnActivityTimeline tool file chips using fileIndex', () => {
      const index = buildWorkspaceFileIndex(
        [{ path: 'src/store.mjs' }],
        '/repo/taskpulse',
        true
      );
      const onOpen = vi.fn();
      const trace = buildExecutionTrace(
        [
          {
            chatId: 'c-1',
            sequence: 1,
            kind: 'tool.start',
            executionId: 'exec-1',
            runtimeSequence: 1,
            data: {
              toolCallId: 'tc-1',
              name: 'read_file',
              input: { file_path: 'store.mjs' }
            },
            createdAt: NOW
          },
          {
            chatId: 'c-1',
            sequence: 2,
            kind: 'tool.result',
            executionId: 'exec-1',
            runtimeSequence: 2,
            data: { toolCallId: 'tc-1', ok: true },
            createdAt: NOW
          }
        ],
        'exec-1',
        undefined,
        'c-1'
      );

      const { container } = render(
        <TurnActivityTimeline
          trace={trace}
          reasoning=""
          isRunning={false}
          hasReplyText={false}
          chatDirectory="/repo/taskpulse"
          fileIndex={index}
          onOpenWorkspaceFile={onOpen}
        />
      );

      const toggleBtn = container.querySelector('.turn-activity__trigger') as HTMLButtonElement | null;
      if (toggleBtn && toggleBtn.getAttribute('aria-expanded') === 'false') {
        fireEvent.click(toggleBtn);
      }

      const chip = container.querySelector('.turn-activity__step-file') as HTMLButtonElement | null;
      expect(chip).not.toBeNull();
      expect(chip).toHaveTextContent('store.mjs');
      expect(chip).toHaveAttribute('aria-label', '查看文件 src/store.mjs');
      fireEvent.click(chip!);
      expect(onOpen).toHaveBeenCalledWith(
        expect.objectContaining({
          relativePath: 'src/store.mjs',
          displayLabel: 'store.mjs'
        })
      );
    });

    it('adopts resolved preview.path across header/copy/@/open-local and displays localized Chinese errors', async () => {
      const previewSpy = vi
        .spyOn(chatApi, 'getChatWorkspaceFilePreviewText')
        .mockResolvedValueOnce({
          kind: 'text',
          path: 'src/store.mjs',
          sizeBytes: 32,
          truncated: false,
          content: 'export const store = 42;'
        });
      const openSpy = vi.spyOn(chatApi, 'openLocalWorkspaceTarget').mockResolvedValue({
        opened: true,
        appId: 'cursor',
        targetPath: '/repo/taskpulse/src/store.mjs',
        command: 'cursor',
        args: ['--goto', '/repo/taskpulse/src/store.mjs:10']
      });
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText }
      });

      const onAddRef = vi.fn();
      const { rerender } = render(
        <WorkspaceFilePreviewPane
          chatId="chat-1"
          chatDirectory="/repo/taskpulse"
          target={{ relativePath: 'store.mjs', lineStart: 10, lineEnd: 10, displayLabel: 'store.mjs:10' }}
          onBack={vi.fn()}
          onAddProjectRef={onAddRef}
        />
      );

      await waitFor(() => {
        expect(screen.getByText('src/store.mjs:10')).toBeVisible();
      });
      expect(previewSpy).toHaveBeenCalledWith('chat-1', 'store.mjs', expect.any(AbortSignal));

      fireEvent.click(screen.getByRole('button', { name: '复制相对路径' }));
      expect(writeText).toHaveBeenCalledWith('src/store.mjs');

      fireEvent.click(screen.getByRole('button', { name: /引用/ }));
      expect(onAddRef).toHaveBeenCalledWith(
        expect.objectContaining({ relativePath: 'src/store.mjs', lineStart: 10, lineEnd: 10 })
      );

      fireEvent.click(screen.getByRole('button', { name: '在编辑器打开' }));
      await waitFor(() => {
        expect(openSpy).toHaveBeenCalledWith('chat-1', {
          relativePath: 'src/store.mjs',
          line: 10
        });
      });

      // Localized Chinese error states
      previewSpy.mockRejectedValueOnce(
        new ApiError(404, 'workspace_path_not_found', 'raw enoent')
      );
      rerender(
        <WorkspaceFilePreviewPane
          chatId="chat-1"
          chatDirectory="/repo/taskpulse"
          target={{ relativePath: 'tasks.json' }}
          onBack={vi.fn()}
          onAddProjectRef={onAddRef}
        />
      );
      await waitFor(() => {
        expect(screen.getByText(/未在当前工作区找到文件「tasks\.json」/)).toBeVisible();
      });

      previewSpy.mockRejectedValueOnce(
        new ApiError(409, 'workspace_path_ambiguous', '工作区存在多个同名文件「index.ts」：src/index.ts, packages/core/index.ts')
      );
      rerender(
        <WorkspaceFilePreviewPane
          chatId="chat-1"
          chatDirectory="/repo/taskpulse"
          target={{ relativePath: 'index.ts' }}
          onBack={vi.fn()}
          onAddProjectRef={onAddRef}
        />
      );
      await waitFor(() => {
        expect(screen.getByText(/工作区存在多个同名文件「index\.ts」/)).toBeVisible();
      });

      previewSpy.mockRejectedValueOnce(
        new ApiError(415, 'workspace_binary_file_unsupported', 'binary file')
      );
      rerender(
        <WorkspaceFilePreviewPane
          chatId="chat-1"
          chatDirectory="/repo/taskpulse"
          target={{ relativePath: 'logo.wasm' }}
          onBack={vi.fn()}
          onAddProjectRef={onAddRef}
        />
      );
      await waitFor(() => {
        expect(screen.getByText(/暂不支持文本预览/)).toBeVisible();
      });

      previewSpy.mockRejectedValueOnce(
        new ApiError(413, 'workspace_preview_too_large', 'too big')
      );
      rerender(
        <WorkspaceFilePreviewPane
          chatId="chat-1"
          chatDirectory="/repo/taskpulse"
          target={{ relativePath: 'bundle.js' }}
          onBack={vi.fn()}
          onAddProjectRef={onAddRef}
        />
      );
      await waitFor(() => {
        expect(screen.getByText(/文件体积超过预览上限/)).toBeVisible();
      });
    });

    it('skips tree crawl for plain-text chats and crawls on demand when assistant text contains pending inline file candidates', async () => {
      const plainChat = makeChat({
        chatId: '22222222-2222-4222-8222-222222222222',
        title: 'Plain Chat',
        directory: '/repo/taskpulse'
      });
      const chat = makeChat({
        chatId: '11111111-1111-4111-8111-111111111111',
        title: 'TaskPulse',
        directory: '/repo/taskpulse'
      });
      const role = makeRole();

      const getChatSpy = vi.spyOn(chatApi, 'getChat').mockResolvedValue(plainChat);
      const listInputsSpy = vi.spyOn(chatApi, 'listInputs').mockResolvedValue([
        {
          inputId: 'in-plain',
          chatId: plainChat.chatId,
          kind: 'message',
          text: '总结一下当前进度',
          status: 'succeeded',
          queueOrder: 1,
          revision: 1,
          executionId: 'exec-plain',
          createdAt: NOW,
          updatedAt: NOW
        } as never
      ]);
      const getRecordsSpy = vi.spyOn(chatApi, 'getRecords').mockResolvedValue({
        records: [
          {
            chatId: plainChat.chatId,
            sequence: 1,
            kind: 'reply.delta',
            executionId: 'exec-plain',
            runtimeSequence: 1,
            data: {
              assistantMessageId: 'msg-plain',
              delta: '已完成本轮文字审查，状态清晰。'
            },
            createdAt: NOW
          }
        ],
        nextSequence: 2,
        hasMore: false
      });
      vi.spyOn(chatApi, 'getProjectContext').mockResolvedValue({
        chatId: plainChat.chatId,
        authorized: true,
        refs: []
      } as never);
      vi.spyOn(chatApi, 'getDirectorySuggestions').mockResolvedValue({
        chatId: plainChat.chatId,
        recentDirectories: [],
        configuredRoots: ['/repo']
      } as never);
      const workspaceSpy = vi
        .spyOn(chatApi, 'getChatWorkspace')
        .mockResolvedValue(makeWorkspaceSummary(plainChat.chatId, '/repo/taskpulse'));
      const treeSpy = vi.spyOn(chatApi, 'getChatWorkspaceTree').mockImplementation(
        async (targetChatId, relPath) => {
          if (relPath === '') {
            return {
              chatId: targetChatId,
              status: 'ready',
              relativePath: '',
              totalEntries: 1,
              truncated: false,
              entries: [
                {
                  name: 'src',
                  path: 'src',
                  kind: 'directory',
                  sizeBytes: null,
                  expandable: true,
                  ignoredOrHeavy: false,
                  referenceable: true
                }
              ]
            };
          }
          return {
            chatId: targetChatId,
            status: 'ready',
            relativePath: 'src',
            totalEntries: 1,
            truncated: false,
            entries: [
              {
                name: 'store.mjs',
                path: 'src/store.mjs',
                kind: 'file',
                sizeBytes: 24,
                expandable: false,
                ignoredOrHeavy: false,
                referenceable: true
              }
            ]
          };
        }
      );
      const previewSpy = vi
        .spyOn(chatApi, 'getChatWorkspaceFilePreviewText')
        .mockResolvedValue({
          kind: 'text',
          path: 'src/store.mjs',
          sizeBytes: 24,
          truncated: false,
          content: 'export const x = 1;'
        });
      vi.spyOn(chatApi, 'getLocalApps').mockResolvedValue({
        apps: [
          { id: 'cursor', name: 'Cursor', kind: 'editor', available: true, supportsLine: true },
          { id: 'vscode', name: 'Visual Studio Code', kind: 'editor', available: true, supportsLine: true }
        ]
      });

      const plainView = render(
        <ChatWorkspace
          chat={plainChat}
          role={role}
          roles={[role]}
          configs={[DEFAULT_CONFIG]}
          runtimes={[DEFAULT_RUNTIME]}
          onChatChanged={vi.fn()}
          onArchive={vi.fn()}
        />
      );

      await waitFor(() => {
        expect(workspaceSpy).toHaveBeenCalledWith(plainChat.chatId, expect.any(AbortSignal));
        expect(screen.getByText('已完成本轮文字审查，状态清晰。')).toBeVisible();
      });
      // Plain-text conversation triggers ZERO background tree fetches
      expect(treeSpy).not.toHaveBeenCalled();
      plainView.unmount();

      getChatSpy.mockResolvedValue(chat);
      listInputsSpy.mockResolvedValue([
        {
          inputId: 'in-1',
          chatId: chat.chatId,
          kind: 'message',
          text: '检查入口文件',
          status: 'succeeded',
          queueOrder: 1,
          revision: 1,
          executionId: 'exec-1',
          createdAt: NOW,
          updatedAt: NOW
        } as never
      ]);
      getRecordsSpy.mockResolvedValue({
        records: [
          {
            chatId: chat.chatId,
            sequence: 1,
            kind: 'reply.delta',
            executionId: 'exec-1',
            runtimeSequence: 1,
            data: {
              assistantMessageId: 'msg-1',
              delta: '核心逻辑位于 `store.mjs`，无须担心缺失的 `ghost.json`。'
            },
            createdAt: NOW
          }
        ],
        nextSequence: 2,
        hasMore: false
      });
      workspaceSpy.mockResolvedValue(makeWorkspaceSummary(chat.chatId, '/repo/taskpulse'));

      const { container } = render(
        <ChatWorkspace
          chat={chat}
          role={role}
          roles={[role]}
          configs={[DEFAULT_CONFIG]}
          runtimes={[DEFAULT_RUNTIME]}
          onChatChanged={vi.fn()}
          onArchive={vi.fn()}
        />
      );

      await waitFor(() => {
        expect(treeSpy).toHaveBeenCalledWith(chat.chatId, '', expect.any(AbortSignal));
        expect(treeSpy).toHaveBeenCalledWith(chat.chatId, 'src', expect.any(AbortSignal));
      });

      await waitFor(() => {
        const chips = Array.from(container.querySelectorAll('.chat-file-chip'));
        expect(chips.map((el) => el.textContent?.trim())).toEqual(['store.mjs']);
      });

      fireEvent.click(container.querySelector('.chat-file-chip') as HTMLButtonElement);
      await waitFor(() => {
        expect(previewSpy).toHaveBeenCalledWith(
          chat.chatId,
          'src/store.mjs',
          expect.any(AbortSignal)
        );
      });
    });
  });

  describe('WSF-02 top header cleanup and workspace drawer local-open button', () => {
    it('omits .chat-header__brand and .open-in-app--header from ChatHeaderBar while keeping dir/git/pin/menu', () => {
      const chat = makeChat({ directory: '/repo/taskpulse' });
      const { container } = render(
        <ChatHeaderBar
          chat={chat}
          role={makeRole()}
          headerRuntime={DEFAULT_RUNTIME}
          projectLabel="taskpulse"
          workspaceSummary={makeWorkspaceSummary(chat.chatId, '/repo/taskpulse')}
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

      expect(container.querySelector('.chat-header__brand')).toBeNull();
      expect(container.querySelector('.open-in-app--header')).toBeNull();
      expect(screen.getByRole('button', { name: '切换工作区目录' })).toBeVisible();
      expect(screen.getByText('main')).toBeVisible();
      expect(screen.getByRole('button', { name: '置顶对话' })).toBeVisible();
      expect(screen.getByRole('button', { name: '聊天菜单' })).toBeVisible();
    });

    it('renders OpenInAppButton in ChatWorkspaceDrawer header for bound workspaces, remembers choice via localStorage, and hides when unbound', async () => {
      vi.spyOn(chatApi, 'getLocalApps').mockResolvedValue({
        apps: [
          { id: 'cursor', name: 'Cursor', kind: 'editor', available: true, supportsLine: true },
          { id: 'vscode', name: 'Visual Studio Code', kind: 'editor', available: true, supportsLine: true }
        ]
      });
      const openSpy = vi.spyOn(chatApi, 'openLocalWorkspaceTarget').mockResolvedValue({
        opened: true,
        appId: 'vscode',
        targetPath: '/repo/plain',
        command: 'code',
        args: ['/repo/plain']
      });
      vi.spyOn(chatApi, 'getChatWorkspaceTree').mockResolvedValue({
        chatId: 'c-plain',
        status: 'ready',
        relativePath: '',
        entries: [],
        totalEntries: 0,
        truncated: false
      });

      const nonGitSummary = makeWorkspaceSummary('c-plain', '/repo/plain', {
        isGitRepo: false
      });

      const { unmount } = render(
        <ChatWorkspaceDrawer
          chatId="c-plain"
          chatDirectory="/repo/plain"
          workspaceSummary={nonGitSummary}
          summaryState="ready"
          summaryError={null}
          open
          activeTab="tree"
          onTabChange={vi.fn()}
          onRefresh={vi.fn()}
          refreshToken={0}
          projectRefs={[]}
          onInsertPath={vi.fn()}
          onAddProjectRef={vi.fn()}
          onClose={vi.fn()}
        />
      );

      await waitFor(() => {
        expect(screen.getByText('本地打开')).toBeVisible();
        expect(document.querySelector('.workspace-drawer__header .open-in-app--drawer')).not.toBeNull();
        expect(screen.getByRole('button', { name: '在 Cursor 打开' })).toBeVisible();
      });

      // Open portal menu via distinct workspace caret aria-label and switch to VS Code
      fireEvent.click(screen.getByRole('button', { name: '选择工作区打开方式' }));
      const vscodeOption = await screen.findByText('Visual Studio Code');
      fireEvent.click(vscodeOption);

      await waitFor(() => {
        expect(openSpy).toHaveBeenCalledWith('c-plain', { appId: 'vscode' });
      });

      // Remount verifies persisted preference
      unmount();
      const remounted = render(
        <ChatWorkspaceDrawer
          chatId="c-plain"
          chatDirectory="/repo/plain"
          workspaceSummary={nonGitSummary}
          summaryState="ready"
          summaryError={null}
          open
          activeTab="tree"
          onTabChange={vi.fn()}
          onRefresh={vi.fn()}
          refreshToken={0}
          projectRefs={[]}
          onInsertPath={vi.fn()}
          onAddProjectRef={vi.fn()}
          onClose={vi.fn()}
        />
      );

      await waitFor(() => {
        expect(screen.getByRole('button', { name: '在 Visual Studio Code 打开' })).toBeVisible();
      });

      // Unbound workspace hides the open-in-app row
      remounted.rerender(
        <ChatWorkspaceDrawer
          chatId="c-plain"
          chatDirectory={undefined}
          workspaceSummary={makeWorkspaceSummary('c-plain', null)}
          summaryState="ready"
          summaryError={null}
          open
          activeTab="tree"
          onTabChange={vi.fn()}
          onRefresh={vi.fn()}
          refreshToken={0}
          projectRefs={[]}
          onInsertPath={vi.fn()}
          onAddProjectRef={vi.fn()}
          onClose={vi.fn()}
        />
      );
      expect(document.querySelector('.open-in-app--drawer')).toBeNull();
    });
  });

  describe('WSF-03 left sidebar Git branch secondary grouping & visible agent names', () => {
    it('keeps single-branch project flat and enables secondary branch lanes with worktree/branch icons, root agent names, collapse & hover + directory', () => {
      const coder = makeRole({ roleId: 'role-coder', name: 'Coder' });
      const reviewer = makeRole({ roleId: 'role-reviewer', name: 'Reviewer' });
      const onNewChatInProject = vi.fn();

      // Single-branch project stays flat
      const singleA = makeChat({
        chatId: 'single-1',
        title: '单分支任务',
        directory: '/repo/solo',
        roleId: coder.roleId
      });
      const singleView = render(
        <WorkbenchSidebar
          active="chats"
          grouping="by-project"
          chats={[singleA]}
          roles={[coder, reviewer]}
          configs={[DEFAULT_CONFIG]}
          runtimes={[DEFAULT_RUNTIME]}
          workspaceByChatId={{
            [singleA.chatId]: makeWorkspaceSummary(singleA.chatId, '/repo/solo', { branch: 'main' })
          }}
          onOpenChats={vi.fn()}
          onOpenRoles={vi.fn()}
          onOpenSkills={vi.fn()}
          onOpenRuntimes={vi.fn()}
          onOpenConnections={vi.fn()}
        />
      );
      expect(singleView.container.querySelector('.workbench-branch-group')).toBeNull();
      singleView.unmount();

      // Multi-branch / worktree project enables .workbench-branch-group secondary grouping
      const rootMain = makeChat({
        chatId: 'm-main',
        title: '主干调研',
        directory: '/repo/sidera',
        roleId: coder.roleId,
        updatedAt: '2026-12-12T08:00:00.000Z'
      });
      const rootWt = makeChat({
        chatId: 'm-wt',
        title: '修复侧边栏',
        directory: '/repo/sidera-wt-branch-fix',
        roleId: coder.roleId,
        updatedAt: '2026-12-12T10:00:00.000Z'
      });
      const rootWtReview = makeChat({
        chatId: 'm-wt-rev',
        title: '复核分支组',
        directory: '/repo/sidera-wt-branch-fix',
        roleId: reviewer.roleId,
        updatedAt: '2026-12-12T09:00:00.000Z'
      });
      const childSameLane = makeChat({
        chatId: 'm-wt-child-same',
        parentChatId: rootWt.chatId,
        title: '同分支子任务',
        directory: '/repo/sidera-wt-branch-fix',
        roleId: coder.roleId,
        updatedAt: '2026-12-12T09:30:00.000Z'
      });
      const childCrossBranch = makeChat({
        chatId: 'm-wt-child-diff',
        parentChatId: rootWt.chatId,
        title: '跨分支子任务',
        directory: '/repo/sidera-wt-other',
        roleId: reviewer.roleId,
        updatedAt: '2026-12-12T09:40:00.000Z'
      });

      const { container } = render(
        <WorkbenchSidebar
          active="chats"
          grouping="by-project"
          chats={[rootMain, rootWt, rootWtReview, childSameLane, childCrossBranch]}
          roles={[coder, reviewer]}
          configs={[DEFAULT_CONFIG]}
          runtimes={[DEFAULT_RUNTIME]}
          onNewChatInProject={onNewChatInProject}
          workspaceByChatId={{
            [rootMain.chatId]: makeWorkspaceSummary(rootMain.chatId, '/repo/sidera', {
              repoRoot: '/repo/sidera',
              worktreeRoot: '/repo/sidera',
              branch: 'main',
              isWorktree: false
            }),
            [rootWt.chatId]: makeWorkspaceSummary(rootWt.chatId, '/repo/sidera-wt-branch-fix', {
              repoRoot: '/repo/sidera',
              worktreeRoot: '/repo/sidera-wt-branch-fix',
              branch: 'feat/ws-branch-fix',
              isWorktree: true
            }),
            [rootWtReview.chatId]: makeWorkspaceSummary(rootWtReview.chatId, '/repo/sidera-wt-branch-fix', {
              repoRoot: '/repo/sidera',
              worktreeRoot: '/repo/sidera-wt-branch-fix',
              branch: 'feat/ws-branch-fix',
              isWorktree: true
            }),
            [childSameLane.chatId]: makeWorkspaceSummary(childSameLane.chatId, '/repo/sidera-wt-branch-fix', {
              repoRoot: '/repo/sidera',
              worktreeRoot: '/repo/sidera-wt-branch-fix',
              branch: 'feat/ws-branch-fix',
              isWorktree: true
            }),
            [childCrossBranch.chatId]: makeWorkspaceSummary(childCrossBranch.chatId, '/repo/sidera-wt-other', {
              repoRoot: '/repo/sidera',
              worktreeRoot: '/repo/sidera-wt-other',
              branch: 'feat/child-alt',
              isWorktree: true
            })
          }}
          onOpenChats={vi.fn()}
          onOpenRoles={vi.fn()}
          onOpenSkills={vi.fn()}
          onOpenRuntimes={vi.fn()}
          onOpenConnections={vi.fn()}
        />
      );

      const branchGroups = Array.from(
        container.querySelectorAll('.workbench-branch-group')
      ) as HTMLElement[];
      expect(branchGroups).toHaveLength(2);

      // Main branch sits first with GitBranch icon and count 1
      const mainLane = branchGroups[0]!;
      expect(mainLane.querySelector('.workbench-branch-group__name')).toHaveTextContent('main');
      expect(mainLane.querySelector('.workbench-branch-group__git-icon')).not.toBeNull();
      expect(mainLane.querySelector('.workbench-branch-group__worktree-icon')).toBeNull();
      expect(mainLane.querySelector('.workbench-branch-group__count')).toHaveTextContent('1');

      // Worktree lane sits second with 🌿 icon and root+children count 4
      const wtLane = branchGroups[1]!;
      expect(wtLane.querySelector('.workbench-branch-group__worktree-icon')).toHaveTextContent('🌿');
      expect(wtLane.querySelector('.workbench-branch-group__name')).toHaveTextContent(
        'feat/ws-branch-fix'
      );
      expect(wtLane.querySelector('.workbench-branch-group__count')).toHaveTextContent('4');

      // Root chats force agent name visible & suppress duplicate inline branch pill
      const wtRootRow = within(wtLane).getByText('修复侧边栏').closest('.workbench-row-wrap') as HTMLElement;
      expect(wtRootRow.querySelector('.workbench-project-row__agent-name')).toHaveTextContent('Coder');
      expect(wtRootRow.querySelector('.workbench-project-row__branch')).toBeNull();
      expect(wtRootRow.querySelector('.workbench-project-row__worktree')).toBeNull();

      const wtReviewRow = within(wtLane)
        .getByText('复核分支组')
        .closest('.workbench-row-wrap') as HTMLElement;
      expect(wtReviewRow.querySelector('.workbench-project-row__agent-name')).toHaveTextContent(
        'Reviewer'
      );

      // Child on same lane suppresses duplicate pill; child on different branch keeps inline 🌿 tag
      const sameChildRow = within(wtLane)
        .getByText('同分支子任务')
        .closest('.workbench-row-wrap') as HTMLElement;
      expect(sameChildRow.querySelector('.workbench-project-row__worktree')).toBeNull();
      expect(sameChildRow.querySelector('.workbench-project-row__branch')).toBeNull();

      const crossChildRow = within(wtLane)
        .getByText('跨分支子任务')
        .closest('.workbench-row-wrap') as HTMLElement;
      expect(crossChildRow.querySelector('.workbench-project-row__worktree')).toHaveTextContent(
        '🌿 feat/child-alt'
      );

      // Hover + creates a new chat directly inside this worktree's directory
      const newChatInWtBtn = within(wtLane).getByRole('button', {
        name: '在分支 feat/ws-branch-fix 新建对话'
      });
      fireEvent.click(newChatInWtBtn);
      expect(onNewChatInProject).toHaveBeenCalledWith('/repo/sidera-wt-branch-fix');

      // Collapsing worktree branch lane hides its sessions without affecting main lane
      const wtToggle = wtLane.querySelector('.workbench-branch-group__toggle') as HTMLButtonElement;
      expect(wtToggle).toHaveAttribute('aria-expanded', 'true');
      fireEvent.click(wtToggle);
      expect(wtToggle).toHaveAttribute('aria-expanded', 'false');
      expect(wtLane.querySelector('.workbench-branch-group__sessions')).toBeNull();
      expect(mainLane.querySelector('.workbench-branch-group__sessions')).not.toBeNull();
    });
  });

  describe('UX-WS-FIX-1 R2 visual polish & OpenInAppButton localized error codes', () => {
    it('maps workspace_path_not_found, workspace_path_ambiguous, and workspace_symlink_refused to Chinese messages in OpenInAppButton (UX-WSF-P5)', async () => {
      vi.spyOn(chatApi, 'getLocalApps').mockResolvedValue({
        apps: [
          { id: 'cursor', name: 'Cursor', kind: 'editor', available: true, supportsLine: true }
        ]
      });
      const openSpy = vi
        .spyOn(chatApi, 'openLocalWorkspaceTarget')
        .mockRejectedValueOnce(
          new ApiError(404, 'workspace_path_not_found', 'ENOENT raw server detail')
        )
        .mockRejectedValueOnce(
          new ApiError(
            409,
            'workspace_path_ambiguous',
            '工作区存在多个同名文件「index.ts」：src/index.ts, packages/core/index.ts'
          )
        )
        .mockRejectedValueOnce(
          new ApiError(403, 'workspace_symlink_refused', 'symlink outside workspace')
        );
      const onError = vi.fn();

      render(
        <OpenInAppButton
          chatId="c-err"
          relativePath="store.mjs"
          onError={onError}
        />
      );

      const primaryBtn = await screen.findByRole('button', { name: '在 Cursor 打开 store.mjs' });

      fireEvent.click(primaryBtn);
      await waitFor(() => {
        expect(onError).toHaveBeenNthCalledWith(1, '未在当前工作区找到目标文件或目录');
      });
      expect(onError.mock.calls[0]?.[0]).not.toMatch(/workspace_path_not_found|ENOENT/);

      fireEvent.click(primaryBtn);
      await waitFor(() => {
        expect(onError).toHaveBeenNthCalledWith(
          2,
          '工作区存在多个同名文件「index.ts」：src/index.ts, packages/core/index.ts'
        );
      });

      fireEvent.click(primaryBtn);
      await waitFor(() => {
        expect(onError).toHaveBeenNthCalledWith(3, '出于安全限制，暂不支持直接打开符号链接');
      });
      expect(openSpy).toHaveBeenCalledTimes(3);
      expect(onError.mock.calls[2]?.[0]).not.toMatch(/workspace_symlink_refused|symlink/);
    });

    it('enforces R2 CSS contracts for branch lane width/hover, 620px directory label, semantic preview error card, reduced motion, and split button radii', () => {
      const css = fs.readFileSync(
        path.resolve(__dirname, '../src/styles/editorial-studio.css'),
        'utf8'
      );

      // UX-WSF-B1: desktop pointer hover recovers padding-right and hides count under hover/focus-within
      expect(css).toMatch(
        /@media \(hover: hover\) and \(pointer: fine\) \{[\s\S]*?\.workbench-project-group__toggle \{\s*padding-right:\s*4px;[\s\S]*?\.workbench-project-group__header:hover \.workbench-project-group__count,[\s\S]*?\.workbench-project-group__header:focus-within \.workbench-project-group__count \{\s*opacity:\s*0;/
      );
      expect(css).toMatch(
        /@media \(hover: hover\) and \(pointer: fine\) \{[\s\S]*?\.workbench-branch-group__toggle \{\s*gap:\s*4px;\s*padding-right:\s*4px;[\s\S]*?\.workbench-branch-group__count \{\s*min-width:\s*14px;[\s\S]*?\.workbench-branch-group__header:hover \.workbench-branch-group__count,[\s\S]*?\.workbench-branch-group__header:focus-within \.workbench-branch-group__count \{\s*opacity:\s*0;/
      );

      // UX-WSF-P1: preserve exact 5 @container breakpoints while keeping directory text at 620px and collapsing at 480px
      const containerBreakpoints = Array.from(
        css.matchAll(/@container\s+chat-header\s*\(max-width:\s*(\d+)px\)/g)
      ).map((match) => Number(match[1]));
      expect(containerBreakpoints).toEqual([1080, 700, 620, 480, 440]);

      const container620Match =
        /@container chat-header \(max-width: 620px\) \{([\s\S]*?)\n\}\n\n@container chat-header \(max-width: 480px\)/.exec(
          css
        );
      expect(container620Match).not.toBeNull();
      expect(container620Match![1]).not.toContain('.chat-header__dir-btn > span');
      expect(container620Match![1]).toContain('max-width: 144px;');

      const container480Match =
        /@container chat-header \(max-width: 480px\) \{([\s\S]*?)\n\}\n\n@container chat-header \(max-width: 440px\)/.exec(
          css
        );
      expect(container480Match).not.toBeNull();
      expect(container480Match![1]).toContain('.chat-header__dir-btn > span');
      expect(container480Match![1]).not.toContain('.chat-header__brand');

      const container440Match =
        /@container chat-header \(max-width: 440px\) \{([\s\S]*?)\n\}/.exec(css);
      expect(container440Match).not.toBeNull();
      expect(container440Match![1]).not.toContain('.open-in-app--header');
      expect(container440Match![1]).toContain('.chat-header__git');

      const media640Match =
        /@media \(max-width: 640px\) \{\s*\.chat-header \{([\s\S]*?)\n\}/.exec(css);
      expect(media640Match).not.toBeNull();
      expect(media640Match![1]).not.toContain('.chat-header__brand');
      expect(media640Match![1]).not.toContain('.chat-header__dir-anchor .open-in-app');

      // UX-WSF-P2: breathing gap + quiet 6px indented lane rail
      expect(css).toMatch(/\.workbench-branch-group \+ \.workbench-branch-group \{\s*margin-top:\s*6px;/);
      expect(css).toMatch(
        /\.workbench-branch-group__sessions \{[\s\S]*?margin-left:\s*6px;\s*padding-left:\s*6px;\s*border-left:\s*1px solid color-mix\(in srgb, var\(--line\) 72%, transparent\);/
      );

      // UX-WSF-P3: semantic preview error card & prefers-reduced-motion coverage
      expect(css).toMatch(
        /\.workspace-file-preview__status--error \{[\s\S]*?color:\s*var\(--blocked\);[\s\S]*?border-radius:\s*var\(--radius-md\);[\s\S]*?color-mix\(in srgb, var\(--blocked\) 7%, var\(--surface\)\)/
      );
      expect(css).toMatch(
        /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.workbench-project-group__count,[\s\S]*?\.workbench-branch-group__actions,[\s\S]*?\.workbench-branch-group__count \{\s*transition:\s*none;/
      );

      // UX-WSF-P4: split open-in-app inner radii
      expect(css).toMatch(
        /\.open-in-app__primary \{\s*border-radius:\s*calc\(var\(--radius-md\) - 1px\) 0 0 calc\(var\(--radius-md\) - 1px\);/
      );
      expect(css).toMatch(
        /\.open-in-app__caret \{[\s\S]*?border-radius:\s*0 calc\(var\(--radius-md\) - 1px\) calc\(var\(--radius-md\) - 1px\) 0;/
      );
    });
  });
});
