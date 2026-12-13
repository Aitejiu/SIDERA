// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_SIDERA_LAYOUT_PREFS,
  RIGHT_PANEL_WIDTH_DEFAULT,
  RIGHT_PANEL_WIDTH_MAX,
  RIGHT_PANEL_WIDTH_WIDE,
  resolveEffectiveWorkbenchWidths
} from '../src/app/workbenchLayoutPrefs.js';
import type {
  ChatInput,
  ChatRecord,
  ChatSummary,
  ChatWorkspaceSummary,
  ChatWorkspaceTreeEntry,
  ChatWorkspaceTreeResult,
  ResourceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from '../src/features/chat/types.js';

const chatApiMock = vi.hoisted(() => ({
  listChats: vi.fn(),
  listRoles: vi.fn(),
  listRuntimeConfigs: vi.fn(),
  listRuntimesWithPreferences: vi.fn(),
  listRuntimes: vi.fn(),
  listCredentials: vi.fn(),
  listResources: vi.fn(),
  getRole: vi.fn(),
  resolveRole: vi.fn(),
  createChat: vi.fn(),
  getChat: vi.fn(),
  listInputs: vi.fn(),
  getInput: vi.fn(),
  getRecords: vi.fn(),
  getProjectContext: vi.fn(),
  getDirectorySuggestions: vi.fn(),
  getExecution: vi.fn(),
  getResource: vi.fn(),
  getSkillPackage: vi.fn(),
  getChatWorkspace: vi.fn(),
  getChatWorkspaceTree: vi.fn(),
  getChatWorkspaceFilePreviewText: vi.fn(),
  getLocalApps: vi.fn(),
  openLocalWorkspaceTarget: vi.fn(),
  renameChat: vi.fn(),
  pinChat: vi.fn(),
  getChatTurnSnapshot: vi.fn(),
  submitInput: vi.fn(),
  editChat: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      ...chatApiMock
    },
    listAllInputs: (chatId: string, signal?: AbortSignal) =>
      chatApiMock.listInputs(chatId, 0, 200, signal),
    listAllRecords: async (chatId: string, signal?: AbortSignal) => {
      const page = await chatApiMock.getRecords(chatId, 0, 200, signal);
      return page.records;
    }
  };
});

const attachmentStore = vi.hoisted(() => ({
  getAttachmentBlob: vi.fn(),
  putAttachmentBlob: vi.fn(),
  deleteAttachmentBlob: vi.fn(),
  clearAttachmentBlobs: vi.fn()
}));

vi.mock('../src/features/chat/attachmentStorage.js', () => ({
  getAttachmentBlob: attachmentStore.getAttachmentBlob,
  putAttachmentBlob: attachmentStore.putAttachmentBlob,
  deleteAttachmentBlob: attachmentStore.deleteAttachmentBlob,
  clearAttachmentBlobs: attachmentStore.clearAttachmentBlobs
}));

class FakeEventSource {
  readonly url: string;
  close = vi.fn();
  addEventListener = vi.fn();
  removeEventListener = vi.fn();
  constructor(url: string) {
    this.url = url;
  }
}

const { ChatWorkspace } = await import('../src/features/chat/ChatWorkspace.js');
const { ChatComposer } = await import('../src/features/chat/ChatComposer.js');
const { WorkbenchSidebar } = await import('../src/app/WorkbenchSidebar.js');
const { MermaidBlock } = await import('../src/features/chat/MermaidBlock.js');
const { ZoomableImage } = await import('../src/features/chat/ZoomableImage.js');
const { markChatUnread } = await import('../src/features/chat/unreadState.js');
const { WorkspaceFilePreviewPane } = await import(
  '../src/features/chat/WorkspaceFilePreviewPane.js'
);
const { WorkspaceDiffReviewPane } = await import(
  '../src/features/chat/WorkspaceDiffReviewPane.js'
);
const { MarkdownFileLink } = await import('../src/features/chat/MarkdownFileLink.js');
const { OpenInAppButton, clearLocalAppsCacheForTest, getPreferredLocalAppId } = await import(
  '../src/features/chat/OpenInAppButton.js'
);

const CHAT_ID = '11111111-1111-4111-8111-111111111111';
const PARENT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CHILD_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CHILD_B = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const UNBOUND_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const SAFE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>';

const RUNTIME: RuntimeInstallation = {
  runtimeId: 'rt-codex',
  kind: 'codex',
  executablePath: '/opt/homebrew/bin/codex',
  version: 'v0.104.0',
  brand: { name: 'Codex CLI', icon: SAFE_SVG, icons: { light: SAFE_SVG, dark: SAFE_SVG } },
  capabilities: {
    execution: { status: 'supported', reasonCode: 'oar-execution', constraints: { images: true } },
    resources: {
      status: 'supported',
      reasonCode: 'oar-resources',
      constraints: { skills: true, mcp: true, mcpTransports: ['http'] }
    },
    interactiveTerminal: { status: 'supported', reasonCode: 'oar-terminal' }
  },
  registeredAt: '2026-12-01T00:00:00.000Z'
};

const CONFIG: RuntimeConfigSummary = {
  runtimeConfigId: 'cfg-codex',
  name: 'Codex 精准档',
  description: '',
  runtimeId: RUNTIME.runtimeId,
  revision: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  archived: false,
  authSource: 'native_current',
  credentialIds: [],
  model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
  thinking: { variant: 'xhigh' },
  missing: [],
  runnable: true
};

const ROLE: RoleSummary = {
  roleId: 'role-engineer',
  name: '核心工程师',
  description: '工程实施角色',
  instructions: '',
  revision: 2,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  archived: false,
  runtimeConfigId: CONFIG.runtimeConfigId,
  resources: [],
  missing: [],
  runnable: true
};

const RESOURCE: ResourceSummary = {
  resourceId: 'skill-review',
  kind: 'skill',
  name: 'Review',
  description: '',
  revision: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  archived: false,
  ownership: { kind: 'shared' },
  configuration: {},
  missing: [],
  runnable: true
};

function makeChat(overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    chatId: CHAT_ID,
    roleId: ROLE.roleId,
    title: 'M4 当前对话',
    directory: '/repo/m4',
    status: 'active',
    queuePaused: false,
    settings: {},
    revision: 7,
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:05:00.000Z',
    parentChatId: PARENT_ID,
    ...overrides
  };
}

function makeWorkspaceSummary(overrides: Partial<ChatWorkspaceSummary> = {}): ChatWorkspaceSummary {
  return {
    chatId: CHAT_ID,
    status: 'ready',
    workspaceDirectory: '/repo/m4',
    directoryName: 'm4',
    projectContextAuthorized: true,
    isGitRepo: true,
    git: {
      branch: 'feat/m4-header',
      detached: false,
      headShortSha: 'abc12345',
      ahead: 0,
      behind: 0,
      worktreeRoot: '/repo/m4',
      repoRoot: '/repo/m4',
      isWorktree: false,
      statusAvailable: true,
      dirtySummary: {
        modified: 1,
        added: 1,
        deleted: 1,
        renamed: 0,
        untracked: 0,
        conflicted: 0,
        total: 3
      },
      changedFiles: [
        {
          path: 'src/app.ts',
          status: 'modified',
          staged: true,
          unstaged: true,
          referenceable: true
        },
        {
          path: 'src/new.ts',
          status: 'added',
          staged: false,
          unstaged: true,
          referenceable: true
        },
        {
          path: 'src/deleted.ts',
          status: 'deleted',
          staged: false,
          unstaged: false,
          referenceable: false
        }
      ],
      changedFilesTruncated: false
    },
    ...overrides
  };
}

function makeTreeResult(
  relativePath: string,
  entries: readonly ChatWorkspaceTreeEntry[],
  chatId = CHAT_ID
): ChatWorkspaceTreeResult {
  return {
    chatId,
    status: 'ready',
    relativePath,
    totalEntries: entries.length,
    truncated: false,
    entries
  };
}

function setupViewport(width = 1440) {
  Object.defineProperty(window, 'innerWidth', {
    writable: true,
    configurable: true,
    value: width
  });
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query.includes('max-width') ? width <= Number(query.match(/\d+/)?.[0] ?? 9999) : false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn()
  }));
}

const SEEDED_INPUTS: readonly ChatInput[] = [
  {
    inputId: 'in-1',
    chatId: CHAT_ID,
    kind: 'message',
    text: '请检查 src/app.ts 的改动',
    status: 'succeeded',
    queueOrder: 1,
    revision: 1,
    executionId: 'exec-1',
    createdAt: '2026-12-08T00:01:00.000Z',
    updatedAt: '2026-12-08T00:01:02.000Z',
    projectRefs: [{ relativePath: 'src/app.ts', lineStart: 2, lineEnd: 2 }]
  }
];

const SEEDED_RECORDS: readonly ChatRecord[] = [
  {
    chatId: CHAT_ID,
    sequence: 1,
    createdAt: '2026-12-08T00:01:00.000Z',
    kind: 'input.submitted',
    data: {
      inputId: 'in-1',
      text: '请检查 src/app.ts 的改动',
      projectRefs: [{ relativePath: 'src/app.ts', lineStart: 2, lineEnd: 2 }]
    }
  },
  {
    chatId: CHAT_ID,
    sequence: 2,
    executionId: 'exec-1',
    createdAt: '2026-12-08T00:01:00.500Z',
    kind: 'execution.started',
    data: { executionId: 'exec-1', inputId: 'in-1', requestedModel: 'gpt-6.2-sol' }
  },
  {
    chatId: CHAT_ID,
    sequence: 3,
    executionId: 'exec-1',
    createdAt: '2026-12-08T00:01:01.000Z',
    kind: 'tool.start',
    data: { toolCallId: 'tc-1', toolName: 'read_file', input: { path: 'src/app.ts' } }
  },
  {
    chatId: CHAT_ID,
    sequence: 4,
    executionId: 'exec-1',
    createdAt: '2026-12-08T00:01:01.100Z',
    kind: 'tool.result',
    data: { toolCallId: 'tc-1', ok: true, content: 'RAW_TOOL_JSON_SHOULD_NOT_EXPORT' }
  },
  {
    chatId: CHAT_ID,
    sequence: 5,
    executionId: 'exec-1',
    createdAt: '2026-12-08T00:01:01.500Z',
    kind: 'reply.delta',
    data: { delta: '这是纯净回答。' }
  },
  {
    chatId: CHAT_ID,
    sequence: 6,
    executionId: 'exec-1',
    createdAt: '2026-12-08T00:01:02.000Z',
    kind: 'terminal',
    data: {
      outcome: 'succeeded',
      turnChangesSummary: {
        fileCount: 1,
        additions: 7,
        deletions: 2,
        more: false,
        truncated: false,
        files: [{ file: 'src/app.ts', status: 'modified', additions: 7, deletions: 2 }]
      }
    }
  }
];

function setupDefaultMocks(chat: ChatSummary = makeChat()) {
  chatApiMock.getChat.mockResolvedValue(chat);
  chatApiMock.listInputs.mockResolvedValue(SEEDED_INPUTS);
  chatApiMock.getRecords.mockResolvedValue({
    records: SEEDED_RECORDS,
    nextSequence: 6,
    hasMore: false
  });
  chatApiMock.getProjectContext.mockResolvedValue({ chatId: chat.chatId, authorized: true });
  chatApiMock.getDirectorySuggestions.mockResolvedValue({
    chatId: chat.chatId,
    scope: 'authorized-roots',
    suggestions: [
      { label: 'm4', path: '/repo/m4', authorized: true, isCurrent: true },
      { label: 'other', path: '/repo/other', authorized: true, isCurrent: false }
    ]
  });
  chatApiMock.getChatWorkspace.mockResolvedValue(
    makeWorkspaceSummary({
      chatId: chat.chatId,
      workspaceDirectory: chat.directory ?? null
    })
  );
  chatApiMock.getChatWorkspaceTree.mockImplementation(async (id: string, relPath: string) => {
    if (relPath === '') {
      return makeTreeResult(
        '',
        [
          {
            name: 'src',
            path: 'src',
            kind: 'directory',
            expandable: true,
            ignoredOrHeavy: false,
            referenceable: false
          },
          {
            name: 'app.ts',
            path: 'src/app.ts',
            kind: 'file',
            sizeBytes: 128,
            expandable: false,
            ignoredOrHeavy: false,
            referenceable: true
          },
          {
            name: 'README.md',
            path: 'README.md',
            kind: 'file',
            sizeBytes: 64,
            expandable: false,
            ignoredOrHeavy: false,
            referenceable: true
          }
        ],
        id
      );
    }
    return makeTreeResult(relPath, [], id);
  });
  chatApiMock.getChatWorkspaceFilePreviewText.mockResolvedValue({
    content: 'line one\nline two\nline three\nline four\nconst count = 42\nline six',
    truncated: false
  });
  chatApiMock.getExecution.mockResolvedValue({
    executionId: 'exec-1',
    chatId: chat.chatId,
    inputId: 'in-1',
    runtimeId: RUNTIME.runtimeId,
    roleId: ROLE.roleId,
    roleRevision: ROLE.revision,
    state: 'succeeded',
    requestedModel: { providerId: 'openai', modelId: 'gpt-6.2-sol', variant: 'xhigh' },
    requestedThinking: { variant: 'xhigh' },
    startedAt: '2026-12-08T00:01:00.500Z',
    finishedAt: '2026-12-08T00:01:02.000Z'
  });
  chatApiMock.getLocalApps.mockResolvedValue({
    apps: [
      { id: 'cursor', name: 'Cursor', kind: 'editor', available: true, supportsLine: true },
      { id: 'vscode', name: 'Visual Studio Code', kind: 'editor', available: true, supportsLine: true },
      { id: 'reveal', name: '在访达中显示', kind: 'system', available: true, supportsLine: false }
    ]
  });
  chatApiMock.openLocalWorkspaceTarget.mockResolvedValue({ opened: true });
  chatApiMock.renameChat.mockImplementation(async (chatId: string, input: { title: string }) => ({
    ...chat,
    chatId,
    title: input.title,
    revision: chat.revision + 1
  }));
  chatApiMock.pinChat.mockImplementation(async (chatId: string, pinned: boolean) => ({
    ...chat,
    chatId,
    pinnedAt: pinned ? '2026-12-08T01:00:00.000Z' : undefined,
    revision: chat.revision + 1
  }));
  chatApiMock.getChatTurnSnapshot.mockResolvedValue({
    status: 'ready',
    files: []
  });
}

function composerProps(overrides: Record<string, unknown> = {}) {
  return {
    value: '',
    onChange: vi.fn(),
    projectRefs: [],
    onProjectRefsChange: vi.fn(),
    projectContext: { authorized: true },
    draftUnsaved: false,
    attachments: [],
    onFiles: vi.fn(),
    onRemoveAttachment: vi.fn(),
    onCheckAttachment: vi.fn(),
    onRetryAttachment: vi.fn(),
    onSend: vi.fn(async () => true),
    onStop: vi.fn(async () => undefined),
    sending: false,
    stopping: false,
    running: false,
    disabled: false,
    error: null,
    blockedReason: null,
    roleName: ROLE.name,
    ...overrides
  };
}

function renderWorkspace(
  chat: ChatSummary = makeChat(),
  overrides: {
    readonly chats?: readonly ChatSummary[];
    readonly workspaceByChatId?: Readonly<Record<string, ChatWorkspaceSummary>>;
    readonly leftSidebarOpen?: boolean;
    readonly onToggleLeftSidebar?: () => void;
    readonly rightPanelWidth?: number;
    readonly rightPanelMaxWidth?: number;
    readonly onRightPanelWidthChange?: (next: number) => void;
    readonly onOpenMobileSidebar?: () => void;
  } = {}
) {
  const onChatChanged = vi.fn();
  const onOpenChat = vi.fn();
  const onArchive = vi.fn(async () => undefined);
  const chats =
    overrides.chats ??
    ([
      { ...makeChat({ chatId: PARENT_ID, title: '主协调会话', parentChatId: undefined }) },
      chat,
      {
        ...makeChat({
          chatId: CHILD_A,
          title: '子任务 A',
          directory: '/repo/m4-worktree-a',
          parentChatId: CHAT_ID,
          currentExecutionState: 'running'
        })
      },
      {
        ...makeChat({
          chatId: CHILD_B,
          title: '子任务 B',
          directory: '/repo/m4-worktree-b',
          parentChatId: CHAT_ID,
          queuePaused: true
        })
      }
    ] as const);
  const workspaceByChatId =
    overrides.workspaceByChatId ??
    ({
      [CHILD_A]: makeWorkspaceSummary({
        chatId: CHILD_A,
        workspaceDirectory: '/repo/m4-worktree-a',
        directoryName: 'm4-worktree-a',
        git: {
          ...makeWorkspaceSummary().git!,
          branch: 'feat/worktree-a',
          isWorktree: true
        }
      })
    } as const);
  const utils = render(
    <ChatWorkspace
      chat={chat}
      role={ROLE}
      roles={[ROLE]}
      configs={[CONFIG]}
      runtimes={[RUNTIME]}
      resources={[RESOURCE]}
      chats={chats}
      workspaceByChatId={workspaceByChatId}
      onOpenChat={onOpenChat}
      leftSidebarOpen={overrides.leftSidebarOpen ?? true}
      onToggleLeftSidebar={overrides.onToggleLeftSidebar ?? vi.fn()}
      onOpenMobileSidebar={overrides.onOpenMobileSidebar ?? vi.fn()}
      rightPanelWidth={overrides.rightPanelWidth}
      rightPanelMaxWidth={overrides.rightPanelMaxWidth ?? RIGHT_PANEL_WIDTH_MAX}
      onRightPanelWidthChange={overrides.onRightPanelWidthChange}
      onChatChanged={onChatChanged}
      onArchive={onArchive}
    />
  );
  return { ...utils, onChatChanged, onOpenChat, onArchive };
}

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  setupViewport(1440);
  vi.stubGlobal('EventSource', FakeEventSource as unknown as typeof EventSource);
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn()
  });
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn(async () => undefined) }
  });
  setupDefaultMocks();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('CHAT-M4 header lineage', () => {
  it('toggles the desktop sidebar button while preserving the narrow mobile menu contract', async () => {
    const user = userEvent.setup();
    const toggle = vi.fn();
    renderWorkspace(makeChat(), { leftSidebarOpen: true, onToggleLeftSidebar: toggle });
    const collapse = screen.getByRole('button', { name: '收起对话侧栏' });
    expect(collapse).toHaveAttribute('aria-expanded', 'true');
    await user.click(collapse);
    expect(toggle).toHaveBeenCalledTimes(1);
    cleanup();

    renderWorkspace(makeChat(), { leftSidebarOpen: false });
    expect(screen.getByRole('button', { name: '展开对话侧栏' })).toHaveAttribute(
      'aria-expanded',
      'false'
    );
    expect(screen.getByRole('button', { name: '打开工作台侧栏' })).toBeVisible();
  });

  it('shows the project or daily-chat crumb, navigates to the parent, and renames inline with IME guard', async () => {
    const user = userEvent.setup();
    const { container, onOpenChat } = renderWorkspace();
    expect(
      screen.getByRole('button', { name: '切换工作区目录' })
    ).toHaveTextContent('m4');
    await user.click(screen.getByRole('button', { name: '返回父会话 主协调会话' }));
    expect(onOpenChat).toHaveBeenCalledWith(PARENT_ID);

    const title = container.querySelector('.chat-header__title') as HTMLButtonElement;
    await user.click(title);
    const input = screen.getByRole('textbox', { name: '聊天标题' });
    fireEvent.change(input, { target: { value: '改名后的对话' } });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(chatApiMock.renameChat).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(chatApiMock.renameChat).toHaveBeenCalledWith(CHAT_ID, {
        title: '改名后的对话'
      })
    );

    const titleAgain = container.querySelector('.chat-header__title') as HTMLButtonElement;
    await user.click(titleAgain);
    const inputAgain = screen.getByRole('textbox', { name: '聊天标题' });
    fireEvent.change(inputAgain, { target: { value: '取消改名' } });
    fireEvent.keyDown(inputAgain, { key: 'Escape' });
    expect(screen.queryByRole('textbox', { name: '聊天标题' })).not.toBeInTheDocument();
    const restoredTitle = screen.getByRole('button', { name: 'M4 当前对话' });
    await waitFor(() => expect(restoredTitle).toHaveFocus());

    cleanup();
    setupDefaultMocks(makeChat({ chatId: UNBOUND_ID, title: '日常问答', directory: undefined, parentChatId: undefined }));
    renderWorkspace(makeChat({ chatId: UNBOUND_ID, title: '日常问答', directory: undefined, parentChatId: undefined }), { chats: [makeChat({ chatId: UNBOUND_ID, title: '日常问答', directory: undefined, parentChatId: undefined })] });
    expect(
      screen.getByRole('button', { name: '切换工作区目录' })
    ).toHaveTextContent('选择目录…');
  });

  it('lists subtasks with running state and worktree branch, renames inline, jumps, and closes on Escape', async () => {
    const user = userEvent.setup();
    renderWorkspace();
    const pill = screen.getByRole('button', { name: /子任务 2/ });
    expect(pill).toHaveTextContent('1 运行中');
    await user.click(pill);
    const dialog = await screen.findByRole('dialog', { name: '子任务列表' });
    expect(within(dialog).getByText('运行中')).toBeVisible();
    expect(within(dialog).getByText('暂停')).toBeVisible();
    expect(within(dialog).getByText(/feat\/worktree-a/)).toBeVisible();

    await user.click(within(dialog).getByRole('button', { name: '子任务 A' }));
    expect(within(dialog).queryByRole('dialog')).toBeNull();
    cleanup();

    const second = renderWorkspace();
    await user.click(screen.getByRole('button', { name: /子任务 2/ }));
    const list = await screen.findByRole('dialog', { name: '子任务列表' });
    const rename = within(list).getByRole('button', { name: '重命名子任务 子任务 A' });
    await user.click(rename);
    const input = within(list).getByRole('textbox', { name: '重命名子任务 子任务 A' });
    fireEvent.change(input, { target: { value: '子任务 A 改名' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(chatApiMock.renameChat).toHaveBeenCalledWith(CHILD_A, { title: '子任务 A 改名' })
    );
    expect(second.onChatChanged).toHaveBeenCalled();

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '子任务列表' })).not.toBeInTheDocument()
    );
    expect(screen.getByRole('button', { name: /子任务 2/ })).toHaveFocus();
  });

  it('renames without revision CAS and coalesces Enter+blur into one request', async () => {
    const user = userEvent.setup();
    const { container } = renderWorkspace();
    let resolveRename: ((value: ChatSummary) => void) | undefined;
    chatApiMock.renameChat.mockImplementationOnce(
      () =>
        new Promise<ChatSummary>((resolve) => {
          resolveRename = resolve;
        })
    );
    const title = container.querySelector('.chat-header__title') as HTMLButtonElement;
    await user.click(title);
    const input = screen.getByRole('textbox', { name: '聊天标题' });
    fireEvent.change(input, { target: { value: '并发安全改名' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.blur(input);
    await waitFor(() => expect(chatApiMock.renameChat).toHaveBeenCalledTimes(1));
    expect(chatApiMock.renameChat).toHaveBeenCalledWith(CHAT_ID, { title: '并发安全改名' });
    expect(chatApiMock.renameChat.mock.calls[0]![1]).not.toHaveProperty('expectedRevision');
    resolveRename?.({ ...makeChat({ title: '并发安全改名' }), revision: 99 });
    await waitFor(() =>
      expect(screen.queryByRole('textbox', { name: '聊天标题' })).not.toBeInTheDocument()
    );
  });

  it('keeps the subtask popover open on Escape while renaming, skips no-op commits and IME Escape', async () => {
    const user = userEvent.setup();
    renderWorkspace();
    await user.click(screen.getByRole('button', { name: /子任务 2/ }));
    const dialog = await screen.findByRole('dialog', { name: '子任务列表' });
    await user.click(within(dialog).getByRole('button', { name: '重命名子任务 子任务 A' }));
    const input = within(dialog).getByRole('textbox', { name: '重命名子任务 子任务 A' });

    fireEvent.keyDown(input, { key: 'Escape', keyCode: 229 });
    expect(screen.getByRole('dialog', { name: '子任务列表' })).toBeVisible();
    expect(
      within(dialog).getByRole('textbox', { name: '重命名子任务 子任务 A' })
    ).toBeVisible();

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: '子任务列表' })).toBeVisible();
    expect(
      within(dialog).queryByRole('textbox', { name: '重命名子任务 子任务 A' })
    ).toBeNull();
    expect(chatApiMock.renameChat).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole('button', { name: '重命名子任务 子任务 A' }));
    const unchanged = within(dialog).getByRole('textbox', { name: '重命名子任务 子任务 A' });
    fireEvent.blur(unchanged);
    await waitFor(() =>
      expect(
        within(dialog).queryByRole('textbox', { name: '重命名子任务 子任务 A' })
      ).toBeNull()
    );
    expect(chatApiMock.renameChat).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '子任务列表' })).not.toBeInTheDocument()
    );
    expect(screen.getByRole('button', { name: /子任务 2/ })).toHaveFocus();
  });

  it('opens portal copy menus for directory and branch with Escape focus restore', async () => {
    const user = userEvent.setup();
    const clipboardWrite = vi.spyOn(navigator.clipboard, 'writeText');
    renderWorkspace();
    const dirBtn = screen.getByRole('button', { name: '切换工作区目录' });
    fireEvent.contextMenu(dirBtn, { clientX: 20, clientY: 30 });
    const menu = await screen.findByRole('menu', { name: '工作区快捷复制' });
    expect(menu.parentElement).toBe(document.body);
    expect(menu.style.bottom).toBe('auto');
    expect(menu.style.right).toBe('auto');
    await user.click(within(menu).getByRole('menuitem', { name: '复制完整目录路径' }));
    expect(clipboardWrite).toHaveBeenCalledWith('/repo/m4');

    fireEvent.contextMenu(dirBtn, { clientX: 20, clientY: 30 });
    await screen.findByRole('menu', { name: '工作区快捷复制' });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu', { name: '工作区快捷复制' })).not.toBeInTheDocument();
    expect(dirBtn).toHaveFocus();

    fireEvent.contextMenu(screen.getByLabelText('Git 仓库状态'), { clientX: 20, clientY: 30 });
    const branchMenu = await screen.findByRole('menu', { name: '工作区快捷复制' });
    await user.click(within(branchMenu).getByRole('menuitem', { name: '复制分支名' }));
    expect(clipboardWrite).toHaveBeenCalledWith('feat/m4-header');

    fireEvent.contextMenu(dirBtn, { clientX: 1439, clientY: 30 });
    const clamped = await screen.findByRole('menu', { name: '工作区快捷复制' });
    expect(parseFloat(clamped.style.left)).toBeLessThanOrEqual(window.innerWidth - 236);
  });

  it('copies a named unborn branch (main) while keeping the null-branch placeholder disabled', async () => {
    const user = userEvent.setup();
    const workspace = makeWorkspaceSummary();
    chatApiMock.getChatWorkspace.mockResolvedValue(
      makeWorkspaceSummary({
        git: {
          ...workspace.git!,
          branch: 'main',
          detached: false,
          headShortSha: null
        }
      })
    );
    const clipboardWrite = vi.spyOn(navigator.clipboard, 'writeText');
    renderWorkspace();
    expect(await screen.findByText('main')).toBeVisible();
    fireEvent.contextMenu(screen.getByLabelText('Git 仓库状态'), { clientX: 20, clientY: 30 });
    const menu = await screen.findByRole('menu', { name: '工作区快捷复制' });
    const copyBranch = within(menu).getByRole('menuitem', { name: '复制分支名' });
    expect(copyBranch).toBeEnabled();
    await user.click(copyBranch);
    expect(clipboardWrite).toHaveBeenCalledWith('main');
    cleanup();

    chatApiMock.getChatWorkspace.mockResolvedValue(
      makeWorkspaceSummary({
        git: {
          ...workspace.git!,
          branch: null,
          detached: false,
          headShortSha: null
        }
      })
    );
    renderWorkspace();
    expect(await screen.findByText('初始分支')).toBeVisible();
    fireEvent.contextMenu(screen.getByLabelText('Git 仓库状态'), { clientX: 20, clientY: 30 });
    const disabledMenu = await screen.findByRole('menu', { name: '工作区快捷复制' });
    expect(within(disabledMenu).getByRole('menuitem', { name: '复制分支名' })).toBeDisabled();
  });

  it('disables copying a branch for an initial repository without commits but keeps the directory copy', async () => {
    const user = userEvent.setup();
    const workspace = makeWorkspaceSummary();
    chatApiMock.getChatWorkspace.mockResolvedValue(
      makeWorkspaceSummary({
        git: {
          ...workspace.git!,
          branch: null,
          detached: false,
          headShortSha: null
        }
      })
    );
    const clipboardWrite = vi.spyOn(navigator.clipboard, 'writeText');
    renderWorkspace();
    expect(await screen.findByText('初始分支')).toBeVisible();
    fireEvent.contextMenu(screen.getByLabelText('Git 仓库状态'), { clientX: 20, clientY: 30 });
    const menu = await screen.findByRole('menu', { name: '工作区快捷复制' });
    expect(within(menu).getByRole('menuitem', { name: '复制分支名' })).toBeDisabled();
    const directoryItem = within(menu).getByRole('menuitem', { name: '复制完整目录路径' });
    expect(directoryItem).toBeEnabled();
    await user.click(directoryItem);
    expect(clipboardWrite).toHaveBeenCalledWith('/repo/m4');
    expect(clipboardWrite).not.toHaveBeenCalledWith('初始分支');
  });

  it('opens the diff drawer from the green/red stats and closes it on a second click', async () => {
    const user = userEvent.setup();
    renderWorkspace();
    const trigger = await screen.findByRole('button', { name: '变更对比' });
    expect(trigger).toHaveTextContent('+7');
    expect(trigger).toHaveTextContent('-2');
    await user.click(trigger);
    const drawer = await screen.findByRole('complementary', { name: '工作区文件与 Git 变更' });
    expect(within(drawer).getByRole('tab', { name: '变更对比' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    await user.click(trigger);
    await waitFor(() =>
      expect(screen.queryByRole('complementary', { name: '工作区文件与 Git 变更' })).toBeNull()
    );
  });

  it('pins and exports the whole conversation as clean Markdown from the chat menu', async () => {
    const user = userEvent.setup();
    const { onChatChanged } = renderWorkspace();
    await user.click(screen.getByRole('button', { name: '置顶对话' }));
    await waitFor(() => expect(chatApiMock.pinChat).toHaveBeenCalledWith(CHAT_ID, true));

    const blobs: string[] = [];
    class MockBlob {
      constructor(parts: BlobPart[]) {
        blobs.push(parts.join(''));
      }
    }
    vi.stubGlobal('Blob', MockBlob);
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:mock')
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn()
    });
    let download = '';
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      download = this.download;
    });

    await user.click(screen.getByRole('button', { name: '聊天菜单' }));
    await user.click(screen.getByRole('menuitem', { name: '导出对话为 Markdown' }));
    expect(download).toBe('M4 当前对话.md');
    expect(blobs[0]).toContain('## 第 1 轮');
    expect(blobs[0]).toContain('请检查 src/app.ts 的改动');
    expect(blobs[0]).toContain('这是纯净回答。');
    expect(blobs[0]).not.toContain('RAW_TOOL_JSON_SHOULD_NOT_EXPORT');
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock');
    expect(onChatChanged).toHaveBeenCalled();

    cleanup();
    setupDefaultMocks(makeChat({ pinnedAt: '2026-12-08T01:00:00.000Z' }));
    renderWorkspace(makeChat({ pinnedAt: '2026-12-08T01:00:00.000Z' }));
    expect(screen.getByRole('button', { name: '取消置顶对话' })).toBeVisible();
  });

  it('remembers the preferred app, opens it from the primary button and closes the menu on Escape', async () => {
    const user = userEvent.setup();
    clearLocalAppsCacheForTest();
    localStorage.clear();
    const first = render(
      <OpenInAppButton chatId={CHAT_ID} relativePath="src/app.ts" line={3} />
    );
    const primary = await screen.findByRole('button', { name: /在 Cursor 打开/ });
    const caret = screen.getByRole('button', { name: '选择打开方式' });
    await user.click(caret);
    const menu = await screen.findByRole('menu', { name: '打开方式列表' });
    fireEvent.keyDown(menu, { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByRole('menu', { name: '打开方式列表' })).not.toBeInTheDocument()
    );
    expect(caret).toHaveFocus();

    await user.click(caret);
    await user.click(
      await screen.findByRole('menuitemradio', { name: /Visual Studio Code/ })
    );
    expect(localStorage.getItem('sidera.open-in-app.choice')).toBe('vscode');
    expect(getPreferredLocalAppId()).toBe('vscode');
    expect(chatApiMock.openLocalWorkspaceTarget).toHaveBeenCalledWith(CHAT_ID, {
      relativePath: 'src/app.ts',
      line: 3,
      appId: 'vscode'
    });
    first.unmount();

    render(<OpenInAppButton chatId={CHAT_ID} relativePath="src/app.ts" line={3} />);
    const remembered = await screen.findByRole('button', {
      name: /在 Visual Studio Code 打开/
    });
    await user.click(remembered);
    await waitFor(() =>
      expect(chatApiMock.openLocalWorkspaceTarget).toHaveBeenCalledTimes(2)
    );
    expect(remembered).toBeEnabled();
  });
});

describe('CHAT-M4 workspace drawer and preview', () => {
  it('exposes 780px max, keeps the 324px default and clamps the center column', () => {
    expect(RIGHT_PANEL_WIDTH_MAX).toBe(780);
    expect(RIGHT_PANEL_WIDTH_DEFAULT).toBe(324);
    expect(RIGHT_PANEL_WIDTH_WIDE).toBe(640);
    expect(DEFAULT_SIDERA_LAYOUT_PREFS.rightPanelWidth).toBe(324);
    const widths = resolveEffectiveWorkbenchWidths({
      viewportWidth: 1280,
      leftDocked: true,
      rightDocked: true,
      preferredLeft: 360,
      preferredRight: 780,
      frameStyle: 'flush'
    });
    expect(widths.rightWidth).toBeLessThanOrEqual(widths.maxRight);
    expect(1280 - widths.leftWidth - widths.rightWidth - 8).toBeGreaterThanOrEqual(380);
  });

  it('round-trips wide inspection from the drawer header', async () => {
    const user = userEvent.setup();
    const onWidth = vi.fn();
    const first = renderWorkspace(makeChat(), {
      rightPanelWidth: 324,
      onRightPanelWidthChange: onWidth
    });
    await user.click(
      screen.queryByRole('button', { name: '工作区文件' }) ??
        screen.getByRole('button', { name: '打开工作区文件面板' })
    );
    await user.click(await screen.findByRole('button', { name: '加宽检视' }));
    expect(onWidth).toHaveBeenCalledWith(640);
    first.unmount();

    renderWorkspace(makeChat(), {
      rightPanelWidth: 640,
      onRightPanelWidthChange: onWidth
    });
    await user.click(
      screen.queryByRole('button', { name: '工作区文件' }) ??
        screen.getByRole('button', { name: '打开工作区文件面板' })
    );
    const restore = await screen.findByRole('button', { name: '恢复标准宽' });
    expect(restore).toHaveAttribute('aria-pressed', 'true');
    await user.click(restore);
    expect(onWidth).toHaveBeenCalledWith(324);
  });

  it('round-trips wide inspection when the available width is 452px (1280x800)', async () => {
    const user = userEvent.setup();
    const onWidth = vi.fn();
    const first = renderWorkspace(makeChat(), {
      rightPanelWidth: 324,
      rightPanelMaxWidth: 452,
      onRightPanelWidthChange: onWidth
    });
    await user.click(
      screen.queryByRole('button', { name: '工作区文件' }) ??
        screen.getByRole('button', { name: '打开工作区文件面板' })
    );
    await user.click(await screen.findByRole('button', { name: '加宽检视' }));
    expect(onWidth).toHaveBeenCalledWith(452);
    first.unmount();

    renderWorkspace(makeChat(), {
      rightPanelWidth: 452,
      rightPanelMaxWidth: 452,
      onRightPanelWidthChange: onWidth
    });
    await user.click(
      screen.queryByRole('button', { name: '工作区文件' }) ??
        screen.getByRole('button', { name: '打开工作区文件面板' })
    );
    const restore = await screen.findByRole('button', { name: '恢复标准宽' });
    expect(restore).toHaveAttribute('aria-pressed', 'true');
    await user.click(restore);
    expect(onWidth).toHaveBeenCalledWith(324);
    cleanup();

    renderWorkspace(makeChat(), {
      rightPanelWidth: 324,
      rightPanelMaxWidth: 324,
      onRightPanelWidthChange: vi.fn()
    });
    await user.click(
      screen.queryByRole('button', { name: '工作区文件' }) ??
        screen.getByRole('button', { name: '打开工作区文件面板' })
    );
    expect(await screen.findByRole('button', { name: '加宽检视' })).toBeDisabled();
  });

  it('opens previews from tree and Git rows but never for deleted files', async () => {
    const user = userEvent.setup();
    renderWorkspace();
    await user.click(
      screen.queryByRole('button', { name: '工作区文件' }) ??
        screen.getByRole('button', { name: '打开工作区文件面板' })
    );
    const drawer = await screen.findByRole('complementary', { name: '工作区文件与 Git 变更' });
    const fileButton = await within(drawer).findByRole('button', { name: 'app.ts' });
    await user.click(fileButton);
    expect(await screen.findByRole('region', { name: '工作区文件预览' })).toBeVisible();
    expect(within(drawer).queryByRole('searchbox', { name: '筛选工作区文件' })).toBeNull();
    await user.click(screen.getByRole('button', { name: '返回文件树' }));
    expect(
      within(drawer).getByRole('searchbox', { name: '筛选工作区文件' })
    ).toBeVisible();

    await user.click(within(drawer).getByRole('tab', { name: /Git 变更/ }));
    const deletedRow = within(drawer)
      .getByText('src/deleted.ts')
      .closest('.workspace-git__file') as HTMLElement;
    expect(deletedRow).toBeVisible();
    fireEvent.contextMenu(deletedRow);
    expect(screen.queryByRole('menuitem', { name: '查看原文件' })).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    const appRow = within(drawer)
      .getByText('src/app.ts')
      .closest('.workspace-git__file') as HTMLElement;
    fireEvent.contextMenu(appRow);
    await user.click(screen.getByRole('menuitem', { name: '查看原文件' }));
    expect(await screen.findByRole('region', { name: '工作区文件预览' })).toBeVisible();
  });
});

describe('CHAT-M4 file preview line selection', () => {
  it('selects single and Shift ranges, quotes them, copies the path and opens with the remembered app', async () => {
    const user = userEvent.setup();
    const clipboardWrite = vi.spyOn(navigator.clipboard, 'writeText');
    localStorage.setItem('sidera.open-in-app.choice', 'vscode');
    const onAdd = vi.fn();
    render(
      <WorkspaceFilePreviewPane
        chatId={CHAT_ID}
        chatDirectory="/repo/m4"
        target={{ relativePath: 'src/app.ts', lineStart: 2, lineEnd: 2 }}
        onBack={vi.fn()}
        onAddProjectRef={onAdd}
      />
    );
    expect(await screen.findByRole('region', { name: '文件源码' })).toBeVisible();
    expect(screen.getByText('src/app.ts:2')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '选择第 3 行' }));
    expect(screen.getByText('src/app.ts:3')).toBeVisible();
    expect(document.querySelector('[data-line="3"]')).toHaveClass('is-highlighted-line');
    fireEvent.click(screen.getByRole('button', { name: '选择第 5 行' }), { shiftKey: true });
    expect(screen.getByText('src/app.ts:3-5')).toBeVisible();
    await user.click(screen.getByRole('button', { name: /@ 引用到输入框/ }));
    expect(onAdd).toHaveBeenCalledWith({
      relativePath: 'src/app.ts',
      lineStart: 3,
      lineEnd: 5
    });
    await user.click(screen.getByRole('button', { name: '复制相对路径' }));
    expect(clipboardWrite).toHaveBeenCalledWith('src/app.ts');
    await user.click(screen.getByRole('button', { name: '在编辑器打开' }));
    expect(chatApiMock.openLocalWorkspaceTarget).toHaveBeenCalledWith(CHAT_ID, {
      relativePath: 'src/app.ts',
      line: 3,
      appId: 'vscode'
    });
  });
});

describe('CHAT-M4 diff source segmented switch', () => {
  const request = {
    chatId: CHAT_ID,
    executionId: 'exec-1',
    turnNumber: 1,
    snapshot: {
      executionId: 'exec-1',
      source: 'native-turn-snapshot' as const,
      status: 'ready' as const,
      observedAt: '2026-12-08T00:01:02.000Z',
      more: false,
      truncated: false,
      files: [
        {
          file: 'src/app.ts',
          status: 'modified' as const,
          additions: 7,
          deletions: 2,
          patchStatus: 'available' as const,
          patch: '@@ -1 +1 @@\n-old\n+new',
          more: false
        }
      ]
    },
    summary: {
      source: 'authoritative' as const,
      fileCount: 1,
      additions: 7,
      deletions: 2,
      more: false,
      truncated: false,
      files: [{ file: 'src/app.ts', status: 'modified' as const, additions: 7, deletions: 2 }]
    }
  };

  it('switches between turn changes and live workspace changes and keeps Unified/Split', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onClear = vi.fn();
    const first = render(
      <WorkspaceDiffReviewPane
        chatId={CHAT_ID}
        chatDirectory="/repo/m4"
        workspaceSummary={makeWorkspaceSummary()}
        turnReview={null}
        latestTurnReview={request}
        onSelectTurnReview={onSelect}
        onClearTurnReview={onClear}
      />
    );
    await user.click(screen.getByRole('button', { name: '本轮改动' }));
    expect(onSelect).toHaveBeenCalledWith(request);
    first.unmount();

    render(
      <WorkspaceDiffReviewPane
        chatId={CHAT_ID}
        chatDirectory="/repo/m4"
        workspaceSummary={makeWorkspaceSummary()}
        turnReview={request}
        latestTurnReview={request}
        onSelectTurnReview={onSelect}
        onClearTurnReview={onClear}
      />
    );
    expect(screen.getByRole('button', { name: '本轮改动' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByRole('button', { name: 'Split' }));
    expect(screen.getByRole('button', { name: 'Split' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByRole('button', { name: '工作区未提交改动' }));
    expect(onClear).toHaveBeenCalled();
  });
});

describe('CHAT-M4 file link portal', () => {
  it('renders the context menu in document.body instead of inside a Markdown paragraph', async () => {
    render(
      <p>
        <MarkdownFileLink
          target={{ relativePath: 'src/app.ts', lineStart: 2, lineEnd: 2 }}
          chatId={CHAT_ID}
          chatDirectory="/repo/m4"
        />
      </p>
    );
    fireEvent.contextMenu(screen.getByRole('button', { name: 'src/app.ts:2' }));
    const menu = await screen.findByRole('menu', { name: '文件操作' });
    expect(menu.parentElement).toBe(document.body);
    expect(document.querySelector('p [role="menu"]')).toBeNull();
  });
});

describe('CHAT-M4 QA-FIX portals', () => {
  it('portals the large-paste preview to document.body and prevents overlay focus loss', async () => {
    const user = userEvent.setup();
    render(<ChatComposer {...(composerProps() as Parameters<typeof ChatComposer>[0])} />);
    const textarea = screen.getByRole('textbox', { name: `给 ${ROLE.name} 发消息` });
    const large = Array.from({ length: 160 }, (_, index) => `line ${index}`).join('\n');
    fireEvent.paste(textarea, {
      clipboardData: { files: [], getData: () => large }
    });
    await user.click(screen.getByRole('button', { name: '预览粘贴文本' }));
    expect(screen.getByRole('button', { name: '预览粘贴文本' })).not.toHaveTextContent('📄');
    const overlay = document.querySelector('.composer-paste-preview');
    expect(overlay).not.toBeNull();
    expect(overlay!.parentElement).toBe(document.body);
    expect(screen.getByRole('dialog', { name: '粘贴文本预览' })).toBeVisible();
    const mouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    fireEvent(overlay!, mouseDown);
    expect(mouseDown.defaultPrevented).toBe(true);
    expect(
      screen.queryByRole('dialog', { name: '粘贴文本预览' })
    ).not.toBeInTheDocument();
  });

  it('portals the attachment lightbox to document.body', async () => {
    const user = userEvent.setup();
    attachmentStore.getAttachmentBlob.mockResolvedValue(
      new Blob(['png'], { type: 'image/png' })
    );
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:qa-preview')
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn()
    });
    render(
      <ChatComposer
        {...(composerProps({
          draftStorageChatId: CHAT_ID,
          attachments: [
            {
              clientUploadId: 'qa-upload',
              filename: 'qa-shot.png',
              contentType: 'image/png',
              sizeBytes: 3,
              status: 'ready'
            }
          ]
        }) as Parameters<typeof ChatComposer>[0])}
      />
    );
    const thumb = await screen.findByRole('button', { name: '预览图片附件 qa-shot.png' });
    await user.click(thumb);
    const dialog = screen.getByRole('dialog', { name: '图片附件 qa-shot.png' });
    expect(dialog).toBeVisible();
    const lightbox = document.querySelector('.attachment-lightbox');
    expect(lightbox).not.toBeNull();
    expect(lightbox!.parentElement).toBe(document.body);
  });
});

describe('CHAT-UX-FIX regressions', () => {
  it('keeps the worktree label and wraps the branch text for ellipsis', async () => {
    const parent = makeChat({ chatId: PARENT_ID, title: '主协调会话', parentChatId: undefined });
    const child = makeChat({
      chatId: CHILD_A,
      title: '子任务 A',
      directory: '/repo/m4-worktree-a',
      parentChatId: PARENT_ID,
      currentExecutionState: 'running'
    });
    render(
      <WorkbenchSidebar
        active={'chats' as never}
        chats={[parent, child]}
        roles={[ROLE]}
        configs={[CONFIG]}
        runtimes={[RUNTIME]}
        workspaceByChatId={{
          [CHILD_A]: makeWorkspaceSummary({
            chatId: CHILD_A,
            workspaceDirectory: '/repo/m4-worktree-a',
            directoryName: 'm4-worktree-a',
            git: {
              ...makeWorkspaceSummary().git!,
              branch: 'feat/m4-header',
              isWorktree: true
            }
          })
        }}
        showSessionTree
        onOpenChats={vi.fn()}
        onOpenRoles={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onOpenConnections={vi.fn()}
      />
    );
    expect(screen.getByText('🌿 feat/m4-header')).toBeVisible();
    expect(screen.queryByText('🌿 worktree')).toBeNull();
  });

  it('caps Mermaid flow and sequence SVGs at their natural width and tightens the first layer', () => {
    const flow = render(<MermaidBlock source={'flowchart TD\nA[开始] --> B[完成]'} />);
    const flowSvg = flow.container.querySelector('.mermaid-svg') as SVGElement;
    expect(flowSvg).toHaveStyle('max-width: 360px');
    expect(flowSvg).toHaveAttribute('viewBox', '0 0 360 216');
    expect(flowSvg.querySelector('rect')).toHaveAttribute('y', '24');
    flow.unmount();

    const sequence = render(
      <MermaidBlock source={'sequenceDiagram\nA->>B: hello\nB->>A: world'} />
    );
    const sequenceSvg = sequence.container.querySelector('.mermaid-svg') as SVGElement;
    expect(sequenceSvg).toHaveStyle('max-width: 400px');
  });

  it('renders a dash-free unread divider', async () => {
    markChatUnread(CHAT_ID);
    renderWorkspace();
    const separator = await screen.findByRole('separator', { name: '上次查看位置' });
    expect(separator).toHaveTextContent('以上为上次查看位置');
    expect(separator).not.toHaveTextContent('——');
  });

  it('portals the zoomable image lightbox and trajectory overlay to document.body', async () => {
    const user = userEvent.setup();
    const image = render(
      <ZoomableImage src="logo.png" alt="logo" chatId={CHAT_ID} chatDirectory="/repo/m4" />
    );
    await user.click(screen.getByRole('button', { name: '放大图片 logo.png' }));
    const imageDialog = screen.getByRole('dialog', { name: '图片预览 logo.png' });
    expect(imageDialog.closest('.chat-image-lightbox')!.parentElement).toBe(document.body);
    image.unmount();

    renderWorkspace();
    await user.click(screen.getByRole('button', { name: '聊天菜单' }));
    await user.click(screen.getByRole('menuitem', { name: '查看原始执行轨迹' }));
    const overlay = document.querySelector('.trajectory-overlay');
    expect(overlay).not.toBeNull();
    expect(overlay!.parentElement).toBe(document.body);
  });
});
