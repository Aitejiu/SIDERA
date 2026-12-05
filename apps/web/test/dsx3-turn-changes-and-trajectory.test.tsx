// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { useRef } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearChatDraft } from '../src/features/chat/draft.js';
import { buildChatTimeline } from '../src/features/chat/chatRecords.js';
import {
  hasLaterSuccessfulDirectoryChange,
  resolveLiveWorkspaceDirectoryChanged
} from '../src/features/chat/directoryChange.js';
import {
  buildSplitDiffRows,
  extractTurnChangesSummary,
  firstChangedNewLine,
  parseTurnChangesSummary,
  parseUnifiedDiffLines
} from '../src/features/chat/diffUtils.js';
import type {
  ChatInput,
  ChatRecord,
  ChatSummary,
  ChatTurnChangesSummary,
  ChatTurnSnapshot,
  ChatWorkspaceSummary,
  ExecutionSnapshot,
  LocalAppDescriptor,
  OpenLocalWorkspaceTargetReceipt,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  getChat: vi.fn(),
  listInputs: vi.fn(),
  getRecords: vi.fn(),
  getExecution: vi.fn(),
  getProjectContext: vi.fn(),
  getDirectorySuggestions: vi.fn(),
  getChatWorkspace: vi.fn(),
  getChatWorkspaceTree: vi.fn(),
  getChatTurnSnapshot: vi.fn(),
  getLocalApps: vi.fn(),
  openLocalWorkspaceTarget: vi.fn(),
  getChatWorkspaceFilePreviewText: vi.fn(),
  listInteractiveTerminals: vi.fn(),
  listResources: vi.fn()
}));

const actualHttp = vi.hoisted(() => ({
  getLocalApps: undefined as unknown as typeof import('../src/shared/api/client.js').chatApi.getLocalApps,
  openLocalWorkspaceTarget: undefined as unknown as typeof import('../src/shared/api/client.js').chatApi.openLocalWorkspaceTarget,
  getChatWorkspaceFilePreviewText: undefined as unknown as typeof import('../src/shared/api/client.js').chatApi.getChatWorkspaceFilePreviewText,
  chatWorkspaceFilePreviewUrl: undefined as unknown as typeof import('../src/shared/api/client.js').chatWorkspaceFilePreviewUrl
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  actualHttp.getLocalApps = actual.chatApi.getLocalApps;
  actualHttp.openLocalWorkspaceTarget = actual.chatApi.openLocalWorkspaceTarget;
  actualHttp.getChatWorkspaceFilePreviewText = actual.chatApi.getChatWorkspaceFilePreviewText;
  actualHttp.chatWorkspaceFilePreviewUrl = actual.chatWorkspaceFilePreviewUrl;
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      ...api
    },
    listAllInputs: (chatId: string, signal?: AbortSignal) =>
      api.listInputs(chatId, 0, 200, signal),
    listAllRecords: async (chatId: string, signal?: AbortSignal) => {
      const page = await api.getRecords(chatId, 0, 200, signal);
      return page.records;
    }
  };
});

const { ChatWorkspace } = await import('../src/features/chat/ChatWorkspace.js');
const { ChatTrajectoryView } = await import('../src/features/chat/ChatTrajectoryView.js');
const { OpenInAppButton, clearLocalAppsCacheForTest } = await import(
  '../src/features/chat/OpenInAppButton.js'
);
const { TurnChangesCard } = await import('../src/features/chat/TurnChangesCard.js');
const { WorkspaceDiffReviewPane } = await import(
  '../src/features/chat/WorkspaceDiffReviewPane.js'
);
const { ChatWorkspaceDrawer } = await import('../src/features/chat/ChatWorkspaceDrawer.js');
const { useContainedPopoverStyle } = await import(
  '../src/features/chat/useContainedPopoverStyle.js'
);

const CHAT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_CHAT_ID = '22222222-2222-4222-8222-222222222222';
const EXEC_1 = '33333333-3333-4333-8333-333333333333';
const EXEC_2 = '44444444-4444-4444-8444-444444444444';
const ROLE_ID = '55555555-5555-4555-8555-555555555555';
const RUNTIME_ID = '66666666-6666-4666-8666-666666666666';
const CONFIG_ID = '77777777-7777-4777-8777-777777777777';

const LOCAL_APPS: readonly LocalAppDescriptor[] = [
  { id: 'cursor', name: 'Cursor', kind: 'editor', available: true, supportsLine: true },
  {
    id: 'vscode',
    name: 'Visual Studio Code',
    kind: 'editor',
    available: true,
    supportsLine: true
  },
  {
    id: 'reveal',
    name: '在访达中显示',
    kind: 'system',
    available: true,
    supportsLine: false
  }
];

const TURN_SUMMARY: ChatTurnChangesSummary = {
  source: 'authoritative',
  fileCount: 2,
  additions: 3,
  deletions: 1,
  more: false,
  truncated: false,
  files: [
    { file: 'src/app.ts', status: 'modified', additions: 3, deletions: 1 },
    { file: 'assets/preview.png', status: 'added', additions: 0, deletions: 0 }
  ]
};

const SNAPSHOT_READY: ChatTurnSnapshot = {
  executionId: EXEC_1,
  source: 'native-turn-snapshot',
  status: 'ready',
  observedAt: '2026-12-05T08:00:05.000Z',
  files: [
    {
      file: 'src/app.ts',
      status: 'modified',
      additions: 3,
      deletions: 1,
      patchStatus: 'available',
      patch: [
        'diff --git a/src/app.ts b/src/app.ts',
        'index 1111111..2222222 100644',
        '--- a/src/app.ts',
        '+++ b/src/app.ts',
        '@@ -10,3 +10,5 @@ export function run() {',
        '   const ok = true;',
        '-  return false;',
        '+  const count = 42;',
        '+  return ok && count > 0;',
        ' }'
      ].join('\n'),
      more: false
    },
    {
      file: 'assets/preview.png',
      status: 'added',
      additions: 0,
      deletions: 0,
      patchStatus: 'omitted',
      more: false
    }
  ],
  more: false,
  truncated: false
};

const SNAPSHOT_EMPTY: ChatTurnSnapshot = {
  executionId: EXEC_1,
  source: 'native-turn-snapshot',
  status: 'ready',
  observedAt: '2026-12-05T08:00:05.000Z',
  files: [],
  more: false,
  truncated: false
};

const SNAPSHOT_TRUNCATED: ChatTurnSnapshot = {
  executionId: EXEC_1,
  source: 'native-turn-snapshot',
  status: 'ready',
  observedAt: '2026-12-05T08:00:05.000Z',
  files: [
    {
      file: 'src/app.ts',
      status: 'modified',
      additions: 3,
      deletions: 1,
      patchStatus: 'truncated',
      patch: SNAPSHOT_READY.files[0]!.patch!,
      more: true
    }
  ],
  more: false,
  truncated: true
};

const WORKSPACE_SUMMARY: ChatWorkspaceSummary = {
  chatId: CHAT_ID,
  workspaceDirectory: '/tmp/dsx3-repo',
  directoryName: 'dsx3-repo',
  status: 'ready',
  projectContextAuthorized: true,
  isGitRepo: true,
  git: {
    branch: 'feat/dsx3',
    detached: false,
    headShortSha: 'abc1234',
    ahead: 0,
    behind: 0,
    worktreeRoot: '/tmp/dsx3-repo',
    repoRoot: '/tmp/dsx3-repo',
    isWorktree: false,
    statusAvailable: true,
    dirtySummary: {
      modified: 1,
      added: 0,
      deleted: 0,
      renamed: 0,
      untracked: 0,
      conflicted: 0,
      total: 1
    },
    changedFiles: [
      {
        path: 'src/live.ts',
        status: 'modified',
        staged: false,
        unstaged: true,
        referenceable: true
      }
    ],
    changedFilesTruncated: false
  }
};

function makeChat(overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    chatId: CHAT_ID,
    roleId: ROLE_ID,
    title: 'DSX-3 联调会话',
    directory: '/tmp/dsx3-repo',
    status: 'active',
    queuePaused: false,
    settings: {},
    revision: 4,
    createdAt: '2026-12-05T08:00:00.000Z',
    updatedAt: '2026-12-05T08:00:10.000Z',
    ...overrides
  };
}

function makeRole(): RoleSummary {
  return {
    roleId: ROLE_ID,
    name: '前端架构师',
    description: 'Studio UX',
    instructions: '',
    revision: 1,
    createdAt: '2026-12-05T08:00:00.000Z',
    updatedAt: '2026-12-05T08:00:00.000Z',
    archived: false,
    runtimeConfigId: CONFIG_ID,
    resources: [],
    missing: [],
    runnable: true
  };
}

function makeConfig(): RuntimeConfigSummary {
  return {
    runtimeConfigId: CONFIG_ID,
    name: 'Codex Default',
    description: '',
    runtimeId: RUNTIME_ID,
    revision: 1,
    createdAt: '2026-12-05T08:00:00.000Z',
    updatedAt: '2026-12-05T08:00:00.000Z',
    archived: false,
    model: { providerId: 'openai', modelId: 'gpt-5' },
    credentialIds: [],
    missing: [],
    runnable: true
  };
}

function makeRuntime(): RuntimeInstallation {
  return {
    runtimeId: RUNTIME_ID,
    kind: 'codex',
    executablePath: '/usr/local/bin/codex',
    version: '1.0.0',
    brand: { label: 'Codex', badgeText: 'CX', svg: '<svg xmlns="http://www.w3.org/2000/svg"/>' },
    discoveredAt: '2026-12-05T08:00:00.000Z',
    available: true,
    capabilities: {
      execution: { status: 'supported' },
      interactiveTerminal: { status: 'supported' }
    }
  };
}

function makeSampleRecords(): {
  readonly inputs: ChatInput[];
  readonly records: ChatRecord[];
  readonly executionModels: Record<string, ExecutionSnapshot>;
} {
  const inputs: ChatInput[] = [
    {
      inputId: 'in-1',
      chatId: CHAT_ID,
      kind: 'message',
      text: '修改 src/app.ts 并生成预览图',
      status: 'succeeded',
      queueOrder: 1,
      revision: 1,
      executionId: EXEC_1,
      createdAt: '2026-12-05T08:00:00.000Z',
      updatedAt: '2026-12-05T08:00:05.000Z'
    },
    {
      inputId: 'in-2',
      chatId: CHAT_ID,
      kind: 'message',
      text: '继续运行检查',
      status: 'running',
      queueOrder: 2,
      revision: 1,
      executionId: EXEC_2,
      createdAt: '2026-12-05T08:00:06.000Z',
      updatedAt: '2026-12-05T08:00:06.000Z'
    },
    {
      inputId: 'in-3',
      chatId: CHAT_ID,
      kind: 'directory_command',
      text: '/cd /tmp/dsx3-repo-next',
      status: 'succeeded',
      queueOrder: 3,
      revision: 1,
      createdAt: '2026-12-05T08:00:08.000Z',
      updatedAt: '2026-12-05T08:00:09.000Z'
    },
    {
      inputId: 'in-4',
      chatId: CHAT_ID,
      kind: 'message',
      text: '这条消息被拒绝',
      status: 'rejected',
      queueOrder: 4,
      revision: 1,
      createdAt: '2026-12-05T08:00:10.000Z',
      updatedAt: '2026-12-05T08:00:11.000Z'
    }
  ];

  const records: ChatRecord[] = [
    {
      chatId: CHAT_ID,
      sequence: 1,
      kind: 'input.submitted',
      data: { inputId: 'in-1', kind: 'message', text: '修改 src/app.ts 并生成预览图' },
      createdAt: '2026-12-05T08:00:00.000Z'
    },
    {
      chatId: CHAT_ID,
      sequence: 2,
      kind: 'execution.started',
      executionId: EXEC_1,
      data: { inputId: 'in-1', executionId: EXEC_1, requestedModel: 'openai/gpt-5' },
      createdAt: '2026-12-05T08:00:00.500Z'
    },
    {
      chatId: CHAT_ID,
      sequence: 3,
      kind: 'reasoning.delta',
      executionId: EXEC_1,
      data: { inputId: 'in-1', delta: '先查看 app.ts 逻辑再补充预览。' },
      createdAt: '2026-12-05T08:00:01.000Z'
    },
    {
      chatId: CHAT_ID,
      sequence: 4,
      kind: 'tool.start',
      executionId: EXEC_1,
      data: {
        inputId: 'in-1',
        toolCallId: 'call_edit_1',
        name: 'edit_file',
        tool: 'edit_file',
        startedAt: '2026-12-05T08:00:01.500Z',
        input: { path: 'src/app.ts', line: 12 }
      },
      createdAt: '2026-12-05T08:00:01.500Z'
    },
    {
      chatId: CHAT_ID,
      sequence: 5,
      kind: 'tool.result',
      executionId: EXEC_1,
      data: {
        inputId: 'in-1',
        toolCallId: 'call_edit_1',
        ok: true,
        finishedAt: '2026-12-05T08:00:03.200Z',
        content: 'Updated src/app.ts',
        fileChanges: [{ path: 'src/app.ts', kind: 'modified' }]
      },
      createdAt: '2026-12-05T08:00:03.200Z'
    },
    {
      chatId: CHAT_ID,
      sequence: 6,
      kind: 'reply.delta',
      executionId: EXEC_1,
      data: { inputId: 'in-1', delta: '已完成改动并输出 preview.png。' },
      createdAt: '2026-12-05T08:00:04.000Z'
    },
    {
      chatId: CHAT_ID,
      sequence: 7,
      kind: 'usage',
      executionId: EXEC_1,
      data: {
        inputId: 'in-1',
        usage: {
          tokens: { input: 1200, output: 340, reasoning: 90, cacheRead: 400 }
        },
        contextTokens: 142000,
        contextWindow: 200000
      },
      createdAt: '2026-12-05T08:00:04.500Z'
    },
    {
      chatId: CHAT_ID,
      sequence: 8,
      kind: 'terminal',
      executionId: EXEC_1,
      data: {
        inputId: 'in-1',
        outcome: 'succeeded',
        turnChangesSummary: TURN_SUMMARY
      },
      createdAt: '2026-12-05T08:00:05.000Z'
    },
    {
      chatId: CHAT_ID,
      sequence: 9,
      kind: 'input.submitted',
      data: { inputId: 'in-2', kind: 'message', text: '继续运行检查' },
      createdAt: '2026-12-05T08:00:06.000Z'
    },
    {
      chatId: CHAT_ID,
      sequence: 10,
      kind: 'execution.started',
      executionId: EXEC_2,
      data: { inputId: 'in-2', executionId: EXEC_2, requestedModel: 'openai/gpt-5' },
      createdAt: '2026-12-05T08:00:06.200Z'
    },
    {
      chatId: CHAT_ID,
      sequence: 11,
      kind: 'tool.start',
      executionId: EXEC_2,
      data: {
        inputId: 'in-2',
        toolCallId: 'call_bash_2',
        name: 'run_command',
        tool: 'run_command',
        input: { command: 'npm test' }
      },
      createdAt: '2026-12-05T08:00:07.000Z'
    },
    {
      chatId: CHAT_ID,
      sequence: 12,
      kind: 'input.submitted',
      data: {
        inputId: 'in-3',
        kind: 'directory_command',
        text: '/cd /tmp/dsx3-repo-next'
      },
      createdAt: '2026-12-05T08:00:08.000Z'
    },
    {
      chatId: CHAT_ID,
      sequence: 13,
      kind: 'local_command',
      data: {
        schema: 'workbench.chat-local-command.v1',
        commandId: '99999999-9999-4999-8999-999999999999',
        command: 'status',
        result: {
          command: 'status',
          directory: '/tmp/dsx3-repo',
          queuePaused: false,
          pendingCount: 0,
          current: null,
          nativeSession: 'none',
          modelOverride: false,
          thinkingOverride: false
        }
      },
      createdAt: '2026-12-05T08:00:08.500Z'
    },
    {
      chatId: CHAT_ID,
      sequence: 14,
      kind: 'chat.role_switched',
      data: {
        fromRoleId: 'role-a',
        toRoleId: 'role-b',
        fromRevision: 1,
        revision: 2,
        runtimeId: RUNTIME_ID
      },
      createdAt: '2026-12-05T08:00:09.000Z'
    },
    {
      chatId: CHAT_ID,
      sequence: 15,
      kind: 'input.submitted',
      data: {
        inputId: 'in-4',
        kind: 'message',
        text: '这条消息被拒绝'
      },
      createdAt: '2026-12-05T08:00:10.000Z'
    }
  ];

  const executionModels: Record<string, ExecutionSnapshot> = {
    [EXEC_1]: {
      contractVersion: 'v1',
      executionId: EXEC_1,
      runtimeId: RUNTIME_ID,
      state: 'succeeded',
      requestedModel: { providerId: 'openai', modelId: 'gpt-5' },
      reportedModel: { providerId: 'openai', modelId: 'gpt-5' },
      lastEventSequence: 9
    },
    [EXEC_2]: {
      contractVersion: 'v1',
      executionId: EXEC_2,
      runtimeId: RUNTIME_ID,
      state: 'running',
      requestedModel: { providerId: 'openai', modelId: 'gpt-5' },
      lastEventSequence: 12
    }
  };

  return { inputs, records, executionModels };
}

beforeEach(() => {
  localStorage.clear();
  clearLocalAppsCacheForTest();
  clearChatDraft(CHAT_ID);
  Element.prototype.scrollIntoView = vi.fn();
  if (typeof window.EventSource === 'undefined') {
    vi.stubGlobal(
      'EventSource',
      class MockEventSource {
        close = vi.fn();
        addEventListener = vi.fn();
        removeEventListener = vi.fn();
      }
    );
  }
  vi.clearAllMocks();
  api.getLocalApps.mockResolvedValue({ apps: LOCAL_APPS });
  api.openLocalWorkspaceTarget.mockResolvedValue({
    opened: true,
    appId: 'cursor',
    targetPath: '/tmp/dsx3-repo/src/app.ts',
    command: 'cursor',
    args: ['-g', '/tmp/dsx3-repo/src/app.ts:12']
  });
  api.getChatWorkspaceFilePreviewText.mockResolvedValue({
    kind: 'text',
    path: 'src/live.ts',
    sizeBytes: 32,
    truncated: false,
    content: 'export const live = true;\n'
  });
  api.getChatWorkspace.mockResolvedValue(WORKSPACE_SUMMARY);
  api.getChatWorkspaceTree.mockResolvedValue({
    chatId: CHAT_ID,
    status: 'ready',
    relativePath: '',
    entries: [
      {
        name: 'src/app.ts',
        path: 'src/app.ts',
        kind: 'file',
        sizeBytes: 32,
        expandable: false,
        ignoredOrHeavy: false,
        referenceable: true
      }
    ],
    totalEntries: 1,
    truncated: false
  });
  api.getChatTurnSnapshot.mockResolvedValue(SNAPSHOT_READY);
  api.getProjectContext.mockResolvedValue({ authorized: true });
  api.getDirectorySuggestions.mockResolvedValue({
    chatId: CHAT_ID,
    scope: 'authorized-roots',
    suggestions: [{ path: '/tmp/dsx3-repo', label: 'dsx3-repo' }],
    truncated: false
  });
  api.listInteractiveTerminals.mockResolvedValue({ terminals: [] });
  api.listResources.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('DSX-3 diff utils & chatRecords projection', () => {
  it('parses canonical turn_changes_summary only for terminal turns and computes diff rows/firstChangedNewLine', () => {
    const parsed = parseTurnChangesSummary(TURN_SUMMARY);
    expect(parsed).not.toBeNull();
    expect(parsed?.source).toBe('authoritative');
    expect(parsed?.fileCount).toBe(2);
    expect(parsed?.files[0]?.file).toBe('src/app.ts');

    const { inputs, records } = makeSampleRecords();
    const timeline = buildChatTimeline(inputs, records);
    expect(timeline.turns[0]?.assistant?.turnChangesSummary?.fileCount).toBe(2);
    expect(timeline.turns[1]?.assistant?.turnChangesSummary).toBeNull();
    expect(
      extractTurnChangesSummary(records.filter((record) => record.executionId === EXEC_2))
    ).toBeNull();

    const observed = extractTurnChangesSummary([
      {
        chatId: CHAT_ID,
        sequence: 1,
        kind: 'tool.result',
        data: { fileChanges: [{ path: 'src/observed.ts', kind: 'added' }] },
        createdAt: '2026-12-05T08:00:00.000Z'
      }
    ]);
    expect(observed?.source).toBe('observed_tools');
    expect(observed?.files[0]?.file).toBe('src/observed.ts');
    expect(observed?.files[0]?.status).toBe('added');

    const patch = SNAPSHOT_READY.files[0]!.patch!;
    const lines = parseUnifiedDiffLines(patch);
    expect(lines.some((l) => l.kind === 'add' && l.content.includes('count = 42'))).toBe(true);
    expect(lines.some((l) => l.kind === 'del' && l.content.includes('return false'))).toBe(true);
    expect(firstChangedNewLine(patch)).toBe(11);
    const split = buildSplitDiffRows(lines);
    expect(split.some((row) => row.rightText.includes('count = 42'))).toBe(true);
  });

  it('parses +++ / --- content lines inside hunks and resets at the next file', () => {
    const patch = [
      'diff --git a/src/flags.ts b/src/flags.ts',
      'index 1111111..2222222 100644',
      '--- a/src/flags.ts',
      '+++ b/src/flags.ts',
      '@@ -1,2 +1,2 @@',
      ' base',
      '--- flag',
      '+++ counter',
      'diff --git a/src/other.ts b/src/other.ts',
      '--- a/src/other.ts',
      '+++ b/src/other.ts',
      '@@ -1 +1 @@',
      '-old',
      '+new'
    ].join('\n');
    const lines = parseUnifiedDiffLines(patch);
    expect(lines.find((line) => line.kind === 'del')?.content).toBe('-- flag');
    expect(lines.find((line) => line.kind === 'add')?.content).toBe('++ counter');
    expect(lines.filter((line) => line.content.startsWith('--- a/src/')).length).toBe(2);
    const split = buildSplitDiffRows(lines);
    const pair = split.find((row) => row.leftText === '-- flag');
    expect(pair).toMatchObject({
      leftLine: 2,
      leftKind: 'del',
      rightLine: 2,
      rightKind: 'add',
      rightText: '++ counter'
    });
  });
});

describe('DSX-3 TurnChangesCard lazy snapshot, image preview & lightbox', () => {
  it('mounts collapsed with zero snapshot requests, lazy loads once on expand, aborts on owner switch, and renders image preview + lightbox', async () => {
    const loadSnapshot = vi.fn(async () => SNAPSHOT_READY);
    const onOpenDiff = vi.fn();

    const { rerender } = render(
      <TurnChangesCard
        chatId={CHAT_ID}
        executionId={EXEC_1}
        turnNumber={1}
        summary={TURN_SUMMARY}
        hasWorkspaceDirectory
        loadSnapshot={loadSnapshot}
        onOpenDiffInDrawer={onOpenDiff}
      />
    );

    const toggle = screen.getByRole('button', { name: /已编辑 2 个文件/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(loadSnapshot).not.toHaveBeenCalled();

    fireEvent.click(toggle);
    expect(loadSnapshot).toHaveBeenCalledTimes(1);
    const appPathLabel = await screen.findByText('src/app.ts');
    fireEvent.click(appPathLabel.closest('button')!);
    expect(await screen.findByText(/const count = 42/)).toBeVisible();
    expect(toggle).toHaveAttribute('aria-expanded', 'true');

    // Re-collapse and re-expand uses cached snapshot without refetch
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(loadSnapshot).toHaveBeenCalledTimes(1);

    // Image thumbnail preview + lightbox
    const img = screen.getByAltText('assets/preview.png');
    expect(img).toHaveAttribute(
      'src',
      `/api/chats/${CHAT_ID}/workspace/file-preview?path=${encodeURIComponent('assets/preview.png')}`
    );
    fireEvent.click(
      screen.getByRole('button', { name: '放大预览图片 assets/preview.png' })
    );

    const dialog = await screen.findByRole('dialog', { name: '图片预览 assets/preview.png' });
    expect(dialog).toBeVisible();
    const closeButton = screen.getByRole('button', { name: '关闭图片预览' });
    expect(document.activeElement).toBe(closeButton);
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toHaveClass('open-in-app__primary');
    const lightboxCaret = within(dialog).getByRole('button', { name: '选择打开方式' });
    fireEvent.click(lightboxCaret);
    const lightboxMenu = await screen.findByRole('menu', { name: '打开方式列表' });
    expect(lightboxMenu).toHaveStyle('z-index: 150');
    await waitFor(() =>
      expect(document.activeElement).toHaveAttribute('role', 'menuitemradio')
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByRole('menu', { name: '打开方式列表' })).not.toBeInTheDocument()
    );
    expect(screen.getByRole('dialog', { name: '图片预览 assets/preview.png' })).toBeVisible();
    expect(document.activeElement).toBe(lightboxCaret);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(
      screen.queryByRole('dialog', { name: '图片预览 assets/preview.png' })
    ).not.toBeInTheDocument();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: '放大预览图片 assets/preview.png' })
      )
    );

    // Jump to drawer diff from the src/app.ts file row
    const rowDiffButtons = screen.getAllByRole('button', { name: '在侧边栏对比' });
    fireEvent.click(rowDiffButtons[1]!);
    expect(onOpenDiff).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: CHAT_ID,
        executionId: EXEC_1,
        turnNumber: 1,
        initialFilePath: 'src/app.ts'
      })
    );

    // Late response after owner change is ignored
    let resolveSlow: ((snap: ChatTurnSnapshot) => void) | undefined;
    const slowLoad = vi.fn(
      () =>
        new Promise<ChatTurnSnapshot>((resolve) => {
          resolveSlow = resolve;
        })
    );
    rerender(
      <TurnChangesCard
        chatId={CHAT_ID}
        executionId={EXEC_2}
        turnNumber={2}
        summary={{ ...TURN_SUMMARY, fileCount: 1, files: [TURN_SUMMARY.files[0]!] }}
        loadSnapshot={slowLoad}
      />
    );
    expect(screen.getByRole('button', { name: /已编辑 app\.ts/ })).toHaveAttribute(
      'aria-expanded',
      'false'
    );
    fireEvent.click(screen.getByRole('button', { name: /已编辑 app\.ts/ }));
    expect(slowLoad).toHaveBeenCalledTimes(1);

    rerender(
      <TurnChangesCard
        chatId={OTHER_CHAT_ID}
        executionId="99999999-9999-4999-8999-999999999999"
        summary={TURN_SUMMARY}
        loadSnapshot={slowLoad}
      />
    );
    resolveSlow?.(SNAPSHOT_READY);
    await waitFor(() => expect(screen.queryByText(/const count = 42/)).not.toBeInTheDocument());
  });
});

describe('DSX-3 OpenInAppButton local apps cache & preference persistence', () => {
  it('caches GET /api/local-apps across instances, persists choice in localStorage, and dispatches open-local', async () => {
    render(
      <div>
        <OpenInAppButton chatId={CHAT_ID} />
        <OpenInAppButton chatId={CHAT_ID} relativePath="src/app.ts" line={11} compact />
      </div>
    );

    await waitFor(() => expect(api.getLocalApps).toHaveBeenCalledTimes(1));

    const openButtons = await screen.findAllByRole('button', { name: /Cursor/ });
    fireEvent.click(openButtons[1]!);
    await waitFor(() =>
      expect(api.openLocalWorkspaceTarget).toHaveBeenCalledWith(CHAT_ID, {
        appId: 'cursor',
        relativePath: 'src/app.ts',
        line: 11
      })
    );

    const menus = screen.getAllByRole('button', { name: '选择打开方式' });
    fireEvent.click(menus[0]!);
    const vscodeOption = await screen.findByRole('menuitemradio', {
      name: /Visual Studio Code/
    });
    fireEvent.click(vscodeOption);
    expect(localStorage.getItem('workbench.open-in-app.choice')).toBe('vscode');
    expect(document.activeElement).toBe(
      screen.getAllByRole('button', { name: /Visual Studio Code/ })[0]
    );
    await waitFor(() =>
      expect(
        screen.getAllByRole('button', { name: /Visual Studio Code/ })[0]
      ).not.toBeDisabled()
    );

    // Failure surfaces local feedback honestly
    api.openLocalWorkspaceTarget.mockRejectedValueOnce(new Error('目标应用不可用'));
    fireEvent.click(
      screen.getAllByRole('button', { name: /Visual Studio Code/ })[0]!
    );
    expect(await screen.findByText('目标应用不可用')).toBeVisible();
  });
});

describe('DSX-3 R2 regression closures', () => {
  it('DSX3-04 treats an authoritative empty snapshot as final and labels observed fallback', async () => {
    const observed = { ...TURN_SUMMARY, source: 'observed_tools' as const };
    const loadSnapshot = vi.fn(async () => SNAPSHOT_EMPTY);
    render(
      <TurnChangesCard
        chatId={CHAT_ID}
        executionId={EXEC_1}
        summary={observed}
        hasWorkspaceDirectory
        loadSnapshot={loadSnapshot}
      />
    );
    expect(screen.getByText('已观测文件操作 2 项')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /已观测文件操作 2 项/ }));
    expect(
      await screen.findByText('本轮最终无净文件变更（权威快照）。')
    ).toBeVisible();
    expect(screen.getByText('本轮最终无净文件变更', { exact: true })).toBeVisible();
    expect(screen.queryByText('src/app.ts')).not.toBeInTheDocument();
    expect(loadSnapshot).toHaveBeenCalledTimes(1);
  });

  it('DSX3-07 retries failed snapshots and shows truncated/omitted states', async () => {
    const loadSnapshot = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(SNAPSHOT_READY);
    render(
      <TurnChangesCard
        chatId={CHAT_ID}
        executionId={EXEC_1}
        summary={TURN_SUMMARY}
        hasWorkspaceDirectory
        loadSnapshot={loadSnapshot}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: /已编辑 2 个文件/ }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('本轮详细差异读取失败');
    fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
    expect(await screen.findByText('src/app.ts')).toBeVisible();
    expect(loadSnapshot).toHaveBeenCalledTimes(2);

    const truncatedReview = {
      chatId: CHAT_ID,
      executionId: EXEC_1,
      turnNumber: 1,
      summary: TURN_SUMMARY,
      snapshot: SNAPSHOT_TRUNCATED
    };
    const { rerender } = render(
      <WorkspaceDiffReviewPane
        chatId={CHAT_ID}
        chatDirectory="/tmp/dsx3-repo"
        workspaceSummary={WORKSPACE_SUMMARY}
        turnReview={truncatedReview}
        onClearTurnReview={vi.fn()}
      />
    );
    expect(
      await screen.findByText('补丁内容过长已截断，完整变更请在本地编辑器查看。')
    ).toBeVisible();

    const omittedSnapshot: ChatTurnSnapshot = {
      ...SNAPSHOT_READY,
      files: [
        {
          ...SNAPSHOT_READY.files[0]!,
          patchStatus: 'omitted',
          patch: undefined
        }
      ],
      truncated: false
    };
    rerender(
      <WorkspaceDiffReviewPane
        chatId={CHAT_ID}
        chatDirectory="/tmp/dsx3-repo"
        workspaceSummary={WORKSPACE_SUMMARY}
        turnReview={{ ...truncatedReview, snapshot: omittedSnapshot }}
        onClearTurnReview={vi.fn()}
      />
    );
    expect(
      await screen.findByText('补丁正文已省略（二进制文件或超过单轮快照上限）。')
    ).toBeVisible();
  });

  it('DSX3-07 shows a truncated snapshot in the trajectory inspector too', async () => {
    const { inputs, records, executionModels } = makeSampleRecords();
    const timeline = buildChatTimeline(inputs, records);
    render(
      <ChatTrajectoryView
        chatId={CHAT_ID}
        roleName="前端架构师"
        directory="/tmp/dsx3-repo"
        hasWorkspaceDirectory
        turns={timeline.turns}
        records={records}
        executionModels={executionModels}
        onOpenDiffInDrawer={vi.fn()}
      />
    );
    const ledger = screen.getByRole('region', { name: '分轮次事件台账' });
    fireEvent.click(screen.getByRole('button', { name: /文件变更/ }));
    fireEvent.click(
      within(ledger).getByRole('button', { name: /本轮改动 2 个文件/ })
    );
    api.getChatTurnSnapshot.mockResolvedValueOnce(SNAPSHOT_TRUNCATED);
    fireEvent.click(screen.getByRole('button', { name: '加载本轮补丁' }));
    expect(
      await screen.findByText('补丁内容过长已截断，完整变更请在本地编辑器查看。')
    ).toBeVisible();
  });

  it('DSX3-06 flips top-anchored menus downward and keeps modal menu focus', async () => {
    const originalRect = Element.prototype.getBoundingClientRect;
    const rect = (left: number, top: number, right: number, bottom: number): DOMRect =>
      ({
        x: left,
        y: top,
        width: right - left,
        height: bottom - top,
        top,
        right,
        bottom,
        left,
        toJSON: () => ({})
      }) as DOMRect;
    Element.prototype.getBoundingClientRect = function () {
      if (this instanceof HTMLElement && this.classList.contains('messages')) {
        return rect(0, 0, 1024, 768);
      }
      if (this instanceof HTMLButtonElement) {
        return rect(100, 10, 130, 30);
      }
      return rect(0, 0, 0, 0);
    };
    try {
      function PopoverHarness() {
        const ref = useRef<HTMLButtonElement>(null);
        const style = useContainedPopoverStyle(ref, true, 224, 'start', 'auto', 'fixed');
        return (
          <div className="messages">
            <button ref={ref}>打开</button>
            <div role="menu" style={style}>
              菜单
            </div>
          </div>
        );
      }
      render(<PopoverHarness />);
      const menu = await screen.findByRole('menu');
      expect(menu).toHaveStyle('position: fixed');
      expect(menu).toHaveStyle('top: 36px');
      expect(menu).toHaveStyle('bottom: auto');
      expect(Number.parseFloat(menu.style.maxHeight)).toBeLessThanOrEqual(460);
    } finally {
      Element.prototype.getBoundingClientRect = originalRect;
    }

    const drawerOnClose = vi.fn();
    render(
      <ChatWorkspaceDrawer
        chatId={CHAT_ID}
        chatDirectory="/tmp/dsx3-repo"
        workspaceSummary={WORKSPACE_SUMMARY}
        summaryState="ready"
        summaryError={null}
        open
        isOverlay
        activeTab="tree"
        onTabChange={vi.fn()}
        onRefresh={vi.fn()}
        refreshToken={0}
        projectRefs={[]}
        onInsertPath={vi.fn()}
        onAddProjectRef={vi.fn()}
        onClose={drawerOnClose}
      />
    );
    const drawer = screen.getByRole('dialog', { name: '工作区文件与 Git 变更' });
    await within(drawer).findByText('src/app.ts');
    fireEvent.click(within(drawer).getByRole('button', { name: '选择打开方式' }));
    const drawerMenu = await screen.findByRole('menu', { name: '打开方式列表' });
    await waitFor(() => expect(drawerMenu.contains(document.activeElement)).toBe(true));
    fireEvent.keyDown(drawerMenu, { key: 'ArrowDown' });
    expect(drawerMenu.contains(document.activeElement)).toBe(true);
  });

  it('DSX3-09 retries discovery after a transient failure and scopes old target errors', async () => {
    clearLocalAppsCacheForTest();
    api.getLocalApps.mockReset();
    api.getLocalApps
      .mockRejectedValueOnce(new Error('discovery down'))
      .mockResolvedValueOnce({ apps: LOCAL_APPS });
    const first = render(<OpenInAppButton chatId={CHAT_ID} />);
    await waitFor(() => expect(api.getLocalApps).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole('button', { name: '在访达中显示' })).toBeVisible();
    first.unmount();
    const second = render(<OpenInAppButton chatId={CHAT_ID} />);
    await waitFor(() => expect(api.getLocalApps).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole('button', { name: /Cursor/ })).toBeVisible();
    second.unmount();

    let rejectOpen: ((error: Error) => void) | undefined;
    api.openLocalWorkspaceTarget.mockReset();
    api.openLocalWorkspaceTarget.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectOpen = reject;
        })
    );
    const { rerender } = render(
      <OpenInAppButton chatId={CHAT_ID} relativePath="a.ts" />
    );
    const primary = await screen.findByRole('button', { name: /在 Cursor 打开 a\.ts/ });
    fireEvent.click(primary);
    await waitFor(() => expect(api.openLocalWorkspaceTarget).toHaveBeenCalledTimes(1));
    rerender(<OpenInAppButton chatId={CHAT_ID} relativePath="b.ts" />);
    rejectOpen?.(new Error('旧目标失败'));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /在 Cursor 打开 b\.ts/ })).not.toBeDisabled()
    );
    expect(screen.queryByText('旧目标失败')).not.toBeInTheDocument();
  });

  it('DSX3-10 uses authoritative fileCount beyond the sample and renders a failed terminal state', () => {
    const { inputs, records, executionModels } = makeSampleRecords();
    const largeSummary = {
      ...TURN_SUMMARY,
      source: 'authoritative' as const,
      fileCount: 25,
      more: true
    };
    const largeRecords = records.map((record) =>
      record.kind === 'terminal'
        ? { ...record, data: { ...record.data, turnChangesSummary: largeSummary } }
        : record
    );
    const timeline = buildChatTimeline(inputs, largeRecords);
    const { unmount } = render(
      <ChatTrajectoryView
        chatId={CHAT_ID}
        roleName="前端架构师"
        directory="/tmp/dsx3-repo"
        hasWorkspaceDirectory
        turns={timeline.turns}
        records={largeRecords}
        executionModels={executionModels}
        onOpenDiffInDrawer={vi.fn()}
      />
    );
    expect(screen.getByText('25')).toBeVisible();
    unmount();

    const failedInputs: ChatInput[] = [
      {
        inputId: 'in-failed',
        chatId: CHAT_ID,
        kind: 'message',
        text: '失败轮次',
        status: 'succeeded',
        queueOrder: 1,
        revision: 1,
        executionId: 'exec-failed',
        createdAt: '2026-12-05T09:00:00.000Z',
        updatedAt: '2026-12-05T09:00:01.000Z'
      }
    ];
    const failedRecords: ChatRecord[] = [
      {
        chatId: CHAT_ID,
        sequence: 1,
        kind: 'input.submitted',
        data: { inputId: 'in-failed' },
        createdAt: '2026-12-05T09:00:00.000Z'
      },
      {
        chatId: CHAT_ID,
        sequence: 2,
        kind: 'execution.started',
        executionId: 'exec-failed',
        data: { inputId: 'in-failed', executionId: 'exec-failed' },
        createdAt: '2026-12-05T09:00:00.500Z'
      },
      {
        chatId: CHAT_ID,
        sequence: 3,
        kind: 'terminal',
        executionId: 'exec-failed',
        data: { state: 'failed' },
        createdAt: '2026-12-05T09:00:01.000Z'
      }
    ];
    render(
      <ChatTrajectoryView
        chatId={CHAT_ID}
        roleName="前端架构师"
        directory="/tmp/dsx3-repo"
        hasWorkspaceDirectory
        turns={buildChatTimeline(failedInputs, failedRecords).turns}
        records={failedRecords}
        executionModels={{}}
        onOpenDiffInDrawer={vi.fn()}
      />
    );
    const failedLedger = screen.getByRole('region', { name: '分轮次事件台账' });
    const terminalRow = within(failedLedger).getByRole('button', {
      name: /执行终止：failed/
    });
    expect(terminalRow).toHaveTextContent('失败');
    expect(terminalRow).toHaveTextContent('记录于');
  });
});

describe('DSX-3 ChatTrajectoryView honest timing, filters, search & inspector', () => {
  it('renders honest timing (no fake duration for running tools), filters/searches cleanly, and toggles structured vs raw JSON', () => {
    const { inputs, records, executionModels } = makeSampleRecords();
    const timeline = buildChatTimeline(inputs, records);
    const onOpenDiff = vi.fn();

    render(
      <ChatTrajectoryView
        chatId={CHAT_ID}
        roleName="前端架构师"
        directory="/tmp/dsx3-repo"
        hasWorkspaceDirectory
        turns={timeline.turns}
        records={records}
        executionModels={executionModels}
        isStreaming
        onOpenDiffInDrawer={onOpenDiff}
      />
    );

    // Verified tool timing vs record-only timestamps
    expect(screen.getAllByText('1.70s').length).toBeGreaterThan(0);
    expect(screen.getAllByText('进行中').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/1,200 \/ 340/)).toBeVisible();
    expect(
      screen.getByText('openai/gpt-5 · 入 1,200 / 出 340 · 上下文 71%')
    ).toBeVisible();
    expect(screen.getAllByText(/记录于 \d{2}:\d{2}:\d{2}/).length).toBeGreaterThan(0);

    // System / local control / directory command / rejected input projection
    const ledger = screen.getByRole('region', { name: '分轮次事件台账' });
    expect(within(ledger).getByText('本机命令 /status')).toBeVisible();
    expect(within(ledger).getByText(/切换智能体 role-a → role-b/)).toBeVisible();
    expect(
      within(ledger).getByText('目录切换 /cd /tmp/dsx3-repo-next')
    ).toBeVisible();
    expect(
      within(ledger).getByRole('button', { name: /第 4 轮.*这条消息被拒绝/ })
    ).toHaveTextContent('已拒绝');

    // Filter to file_change only
    fireEvent.click(screen.getByRole('button', { name: /文件变更/ }));
    expect(
      within(ledger).getByText('本轮改动 2 个文件 (+3 / -1)')
    ).toBeVisible();
    expect(within(ledger).queryByText('运行 npm test')).not.toBeInTheDocument();

    // Switch back to all and search keyword
    fireEvent.click(screen.getByRole('button', { name: /^全部\d+$/ }));
    const search = screen.getByRole('searchbox', { name: '搜索轨迹事件' });
    fireEvent.change(search, { target: { value: 'call_bash_2' } });
    expect(within(ledger).getByText('运行 npm test')).toBeVisible();

    // Select edit_file after clearing search & inspect raw record/file changes
    fireEvent.change(search, { target: { value: '' } });
    fireEvent.click(within(ledger).getByRole('button', { name: /编辑.*app\.ts/ }));
    const inspector = screen.getByRole('complementary', { name: '事件详情检查器' });
    expect(within(inspector).getByText('工具观测文件操作')).toBeVisible();
    expect(within(inspector).getAllByText('src/app.ts').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: '原始 JSON' }));
    expect(within(inspector).getByText(/"toolCallId": "call_edit_1"/)).toBeVisible();
    expect(within(inspector).getByText(/"kind": "tool.start"/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '结构化视图' }));

    // Ledger ArrowDown / ArrowUp selection
    fireEvent.keyDown(ledger, { key: 'ArrowDown' });
    expect(
      within(ledger).getByRole('button', { name: /执行终止：succeeded/ })
    ).toHaveAttribute('aria-current', 'true');
    fireEvent.keyDown(ledger, { key: 'ArrowUp' });
    expect(
      within(ledger).getByRole('button', { name: /编辑 app\.ts/ })
    ).toHaveAttribute('aria-current', 'true');

    // Collapse all & expand all turns
    fireEvent.click(screen.getByRole('button', { name: '全部折叠' }));
    expect(within(ledger).queryByText('运行 npm test')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '定位事件 编辑 app.ts' }));
    expect(within(ledger).getByText('编辑 app.ts')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '全部展开' }));
    expect(within(ledger).getByText('运行 npm test')).toBeVisible();
  });
});

describe('DSX-3 R3 final closures', () => {
  it('DSX3-05 re-derives the /cd gate live for the diff pane and closes the lightbox', async () => {
    const inputsFor = (directoryStatus: ChatInput['status']): ChatInput[] => [
      {
        inputId: 'in-live-1',
        chatId: CHAT_ID,
        kind: 'message',
        text: '修改 src/app.ts',
        status: 'succeeded',
        queueOrder: 1,
        revision: 1,
        executionId: EXEC_1,
        createdAt: '2026-12-05T11:00:00.000Z',
        updatedAt: '2026-12-05T11:00:01.000Z'
      },
      {
        inputId: 'in-live-cd',
        chatId: CHAT_ID,
        kind: 'directory_command',
        text: '/cd /tmp/dsx3-repo-next',
        status: directoryStatus,
        queueOrder: 2,
        revision: 1,
        createdAt: '2026-12-05T11:00:02.000Z',
        updatedAt: '2026-12-05T11:00:03.000Z'
      }
    ];

    const runningTurns = buildChatTimeline(inputsFor('running'), []).turns;
    expect(
      resolveLiveWorkspaceDirectoryChanged(runningTurns, '/tmp/dsx3-repo', {
        turnNumber: 1,
        executionId: EXEC_1
      })
    ).toBe(false);
    const changedTurns = buildChatTimeline(inputsFor('succeeded'), []).turns;
    expect(hasLaterSuccessfulDirectoryChange(changedTurns, 0)).toBe(true);
    expect(
      resolveLiveWorkspaceDirectoryChanged(changedTurns, '/tmp/dsx3-repo', {
        turnNumber: 1,
        executionId: EXEC_1
      })
    ).toBe(true);

    const loadSnapshot = vi.fn(async () => SNAPSHOT_READY);
    const { rerender } = render(
      <TurnChangesCard
        chatId={CHAT_ID}
        executionId={EXEC_1}
        turnNumber={1}
        summary={TURN_SUMMARY}
        hasWorkspaceDirectory
        workspaceDirectoryChanged={false}
        loadSnapshot={loadSnapshot}
        onOpenDiffInDrawer={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: /已编辑 2 个文件/ }));
    fireEvent.click(
      await screen.findByRole('button', {
        name: '放大预览图片 assets/preview.png'
      })
    );
    expect(
      await screen.findByRole('dialog', { name: '图片预览 assets/preview.png' })
    ).toBeVisible();

    rerender(
      <TurnChangesCard
        chatId={CHAT_ID}
        executionId={EXEC_1}
        turnNumber={1}
        summary={TURN_SUMMARY}
        hasWorkspaceDirectory
        workspaceDirectoryChanged
        loadSnapshot={loadSnapshot}
        onOpenDiffInDrawer={vi.fn()}
      />
    );
    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', { name: '图片预览 assets/preview.png' })
      ).not.toBeInTheDocument()
    );

    const turnReview = {
      chatId: CHAT_ID,
      executionId: EXEC_1,
      turnNumber: 1,
      summary: TURN_SUMMARY,
      snapshot: SNAPSHOT_READY
    };
    const pane = render(
      <WorkspaceDiffReviewPane
        chatId={CHAT_ID}
        chatDirectory="/tmp/dsx3-repo"
        workspaceSummary={WORKSPACE_SUMMARY}
        turnReview={turnReview}
        workspaceDirectoryChanged={false}
        onClearTurnReview={vi.fn()}
      />
    );
    expect(
      screen.getAllByRole('button', { name: /在 Cursor 打开/ }).length
    ).toBeGreaterThan(0);

    pane.rerender(
      <WorkspaceDiffReviewPane
        chatId={CHAT_ID}
        chatDirectory="/tmp/dsx3-repo"
        workspaceSummary={WORKSPACE_SUMMARY}
        turnReview={turnReview}
        workspaceDirectoryChanged
        onClearTurnReview={vi.fn()}
      />
    );
    await waitFor(() => {
      expect(
        screen.queryAllByRole('button', { name: /在 Cursor 打开/ })
      ).toHaveLength(0);
      expect(screen.getAllByText(/工作区目录已变更/).length).toBeGreaterThan(0);
    });
  });

  it('DSX3-02 reads terminal state without empty-string short-circuit and honors snapshot terminal state', () => {
    const snapshot = (
      executionId: string,
      state: ExecutionSnapshot['state']
    ): ExecutionSnapshot => ({
      contractVersion: 'v1',
      executionId,
      runtimeId: RUNTIME_ID,
      state,
      requestedModel: { providerId: 'openai', modelId: 'gpt-5' },
      lastEventSequence: 1
    });
    const inputs: ChatInput[] = [
      {
        inputId: 'in-state-failed',
        chatId: CHAT_ID,
        kind: 'message',
        text: 'terminal state failed',
        status: 'succeeded',
        queueOrder: 1,
        revision: 1,
        executionId: 'exec-state-failed',
        createdAt: '2026-12-05T09:00:00.000Z',
        updatedAt: '2026-12-05T09:00:01.000Z'
      },
      {
        inputId: 'in-snapshot-failed',
        chatId: CHAT_ID,
        kind: 'message',
        text: 'snapshot state failed',
        status: 'running',
        queueOrder: 2,
        revision: 1,
        executionId: 'exec-snapshot-failed',
        createdAt: '2026-12-05T09:00:02.000Z',
        updatedAt: '2026-12-05T09:00:03.000Z'
      }
    ];
    const records: ChatRecord[] = [
      {
        chatId: CHAT_ID,
        sequence: 1,
        kind: 'input.submitted',
        data: { inputId: 'in-state-failed', kind: 'message' },
        createdAt: '2026-12-05T09:00:00.000Z'
      },
      {
        chatId: CHAT_ID,
        sequence: 2,
        kind: 'execution.started',
        executionId: 'exec-state-failed',
        data: { inputId: 'in-state-failed', executionId: 'exec-state-failed' },
        createdAt: '2026-12-05T09:00:00.500Z'
      },
      {
        chatId: CHAT_ID,
        sequence: 3,
        kind: 'terminal',
        executionId: 'exec-state-failed',
        data: { inputId: 'in-state-failed', state: 'failed' },
        createdAt: '2026-12-05T09:00:01.000Z'
      },
      {
        chatId: CHAT_ID,
        sequence: 4,
        kind: 'input.submitted',
        data: { inputId: 'in-snapshot-failed', kind: 'message' },
        createdAt: '2026-12-05T09:00:02.000Z'
      },
      {
        chatId: CHAT_ID,
        sequence: 5,
        kind: 'execution.started',
        executionId: 'exec-snapshot-failed',
        data: { inputId: 'in-snapshot-failed', executionId: 'exec-snapshot-failed' },
        createdAt: '2026-12-05T09:00:02.500Z'
      }
    ];
    const executionModels = {
      'exec-state-failed': snapshot('exec-state-failed', 'failed'),
      'exec-snapshot-failed': snapshot('exec-snapshot-failed', 'failed')
    };
    const timeline = buildChatTimeline(inputs, records);
    expect(timeline.turns[0]?.assistant?.terminalOutcome).toBe('failed');
    expect(timeline.turns[1]?.assistant?.terminalOutcome).toBeNull();

    render(
      <ChatTrajectoryView
        chatId={CHAT_ID}
        roleName="前端架构师"
        directory="/tmp/dsx3-repo"
        hasWorkspaceDirectory
        turns={timeline.turns}
        records={records}
        executionModels={executionModels}
        onOpenDiffInDrawer={vi.fn()}
      />
    );
    const ledger = screen.getByRole('region', { name: '分轮次事件台账' });
    expect(
      within(ledger).getByRole('button', { name: /第 1 轮/ })
    ).toHaveTextContent('失败');
    const snapshotTurn = within(ledger).getByRole('button', { name: /第 2 轮/ });
    expect(snapshotTurn).toHaveTextContent('失败');
    expect(snapshotTurn).not.toHaveTextContent('进行中');
  });

  it('DSX3-01 keeps missing record times unknown and separates turn spans from event points', () => {
    const snapshot: ExecutionSnapshot = {
      contractVersion: 'v1',
      executionId: 'exec-terminal-only',
      runtimeId: RUNTIME_ID,
      state: 'failed',
      requestedModel: { providerId: 'openai', modelId: 'gpt-5' },
      lastEventSequence: 3
    };
    const input: ChatInput = {
      inputId: 'in-terminal-only',
      chatId: CHAT_ID,
      kind: 'message',
      text: '终态无回复',
      status: 'succeeded',
      queueOrder: 1,
      revision: 1,
      executionId: 'exec-terminal-only',
      createdAt: '2026-12-05T10:00:00.000Z',
      updatedAt: '2026-12-05T10:00:05.000Z'
    };
    const records: ChatRecord[] = [
      {
        chatId: CHAT_ID,
        sequence: 1,
        kind: 'input.submitted',
        data: { inputId: 'in-terminal-only', kind: 'message' },
        createdAt: '2026-12-05T10:00:00.000Z'
      },
      {
        chatId: CHAT_ID,
        sequence: 2,
        kind: 'execution.started',
        executionId: 'exec-terminal-only',
        data: {
          inputId: 'in-terminal-only',
          executionId: 'exec-terminal-only',
          startedAt: '2026-12-05T10:00:00.500Z'
        },
        createdAt: '2026-12-05T10:00:00.500Z'
      },
      {
        chatId: CHAT_ID,
        sequence: 3,
        kind: 'terminal',
        executionId: 'exec-terminal-only',
        data: {
          inputId: 'in-terminal-only',
          state: 'failed',
          finishedAt: '2026-12-05T10:00:05.000Z'
        },
        createdAt: ''
      }
    ];
    const timeline = buildChatTimeline([input], records);
    render(
      <ChatTrajectoryView
        chatId={CHAT_ID}
        roleName="前端架构师"
        directory="/tmp/dsx3-repo"
        hasWorkspaceDirectory
        turns={timeline.turns}
        records={records}
        executionModels={{ 'exec-terminal-only': snapshot }}
        onOpenDiffInDrawer={vi.fn()}
      />
    );

    const ledger = screen.getByRole('region', { name: '分轮次事件台账' });
    expect(
      within(ledger).getByRole('button', { name: /第 1 轮/ })
    ).toHaveTextContent('4.50s');
    const turnTrack = screen.getByRole('group', { name: '轮次实测跨度轨道' });
    expect(
      within(turnTrack).getByRole('img', {
        name: '轮次实测跨度 第 1 轮'
      })
    ).toBeVisible();
    const eventTrack = screen.getByRole('group', { name: '事件记录时刻轨道' });
    expect(
      within(eventTrack).queryByRole('button', {
        name: '定位事件 执行终止：failed'
      })
    ).toBeNull();
    const terminalRow = within(ledger).getByRole('button', {
      name: /执行终止：failed/
    });
    expect(terminalRow).toHaveTextContent('时间未知');
    expect(within(ledger).queryByText(/执行结束（失败）/)).toBeNull();
  });

  it('DSX3-08/09 cycles menu focus and keeps focus on the trigger during a slow open', async () => {
    const standalone = render(
      <OpenInAppButton chatId={CHAT_ID} relativePath="src/app.ts" />
    );
    fireEvent.click(
      await screen.findByRole('button', { name: '选择打开方式' })
    );
    const menu = await screen.findByRole('menu', { name: '打开方式列表' });
    const options = within(menu).getAllByRole('menuitemradio');
    expect(options.length).toBeGreaterThan(1);
    options[options.length - 1]!.focus();
    fireEvent.keyDown(menu, { key: 'Tab' });
    expect(document.activeElement).toBe(options[0]);
    options[0]!.focus();
    fireEvent.keyDown(menu, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(options[options.length - 1]);
    standalone.unmount();

    const card = render(
      <TurnChangesCard
        chatId={CHAT_ID}
        executionId={EXEC_1}
        turnNumber={1}
        summary={TURN_SUMMARY}
        hasWorkspaceDirectory
        loadSnapshot={vi.fn(async () => SNAPSHOT_READY)}
        onOpenDiffInDrawer={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: /已编辑 2 个文件/ }));
    fireEvent.click(
      await screen.findByRole('button', {
        name: '放大预览图片 assets/preview.png'
      })
    );
    const lightboxDialog = await screen.findByRole('dialog', {
      name: '图片预览 assets/preview.png'
    });
    fireEvent.click(
      within(lightboxDialog).getByRole('button', { name: '选择打开方式' })
    );
    const lightboxMenu = await screen.findByRole('menu', {
      name: '打开方式列表'
    });
    const lightboxOptions = within(lightboxMenu).getAllByRole('menuitemradio');
    lightboxOptions[lightboxOptions.length - 1]!.focus();
    fireEvent.keyDown(lightboxMenu, { key: 'Tab' });
    expect(document.activeElement).toBe(lightboxOptions[0]);
    card.unmount();

    let resolveOpen:
      | ((value: OpenLocalWorkspaceTargetReceipt) => void)
      | undefined;
    api.openLocalWorkspaceTarget.mockImplementationOnce(
      () =>
        new Promise<OpenLocalWorkspaceTargetReceipt>((resolve) => {
          resolveOpen = resolve;
        })
    );
    render(<OpenInAppButton chatId={CHAT_ID} relativePath="src/app.ts" />);
    const primary = await screen.findByRole('button', {
      name: /在 Cursor 打开/
    });
    fireEvent.click(screen.getByRole('button', { name: '选择打开方式' }));
    const slowMenu = await screen.findByRole('menu', { name: '打开方式列表' });
    fireEvent.click(
      within(slowMenu).getByRole('menuitemradio', { name: /Cursor/ })
    );
    await waitFor(() =>
      expect(api.openLocalWorkspaceTarget).toHaveBeenCalledTimes(1)
    );
    expect(document.activeElement).toBe(primary);
    expect(primary).toHaveAttribute('aria-disabled', 'true');
    expect(primary).not.toHaveAttribute('disabled');
    resolveOpen?.({
      opened: true,
      appId: 'cursor',
      targetPath: '/tmp/dsx3-repo/src/app.ts',
      command: 'cursor',
      args: ['-g', '/tmp/dsx3-repo/src/app.ts']
    });
    await waitFor(() =>
      expect(primary).toHaveAttribute('aria-disabled', 'false')
    );
    expect(document.activeElement).toBe(primary);
  });

  it('DSX3-04 labels observed tool fallback in the diff pane until a ready snapshot arrives', async () => {
    const observedSummary: ChatTurnChangesSummary = {
      ...TURN_SUMMARY,
      source: 'observed_tools',
      fileCount: 1,
      files: [
        {
          file: 'src/observed.ts',
          status: 'modified',
          additions: 1,
          deletions: 0
        }
      ]
    };
    api.getChatTurnSnapshot.mockResolvedValueOnce({
      executionId: EXEC_1,
      source: 'native-turn-snapshot',
      status: 'pending',
      reasonCode: 'turn_in_progress'
    });
    const review = {
      chatId: CHAT_ID,
      executionId: EXEC_1,
      turnNumber: 1,
      summary: observedSummary
    };
    const { rerender } = render(
      <WorkspaceDiffReviewPane
        chatId={CHAT_ID}
        chatDirectory="/tmp/dsx3-repo"
        workspaceSummary={WORKSPACE_SUMMARY}
        turnReview={review}
        onClearTurnReview={vi.fn()}
      />
    );
    expect(
      await screen.findByText('第 1 轮已观测文件操作')
    ).toBeVisible();
    expect(
      screen.getByText(/非最终工作区权威快照/)
    ).toBeVisible();
    expect(screen.queryByText('第 1 轮改动快照')).toBeNull();

    rerender(
      <WorkspaceDiffReviewPane
        chatId={CHAT_ID}
        chatDirectory="/tmp/dsx3-repo"
        workspaceSummary={WORKSPACE_SUMMARY}
        turnReview={{ ...review, snapshot: SNAPSHOT_READY }}
        onClearTurnReview={vi.fn()}
      />
    );
    expect(await screen.findByText('第 1 轮改动快照')).toBeVisible();
    expect(screen.queryByText(/非最终工作区权威快照/)).toBeNull();
  });

  it('DSX3-10 counts authoritative files per turn without double-counting observed paths', () => {
    const sampleFiles = Array.from({ length: 20 }, (_, index) => ({
      file: `src/sample-${index + 1}.ts`,
      status: 'modified' as const,
      additions: 1,
      deletions: 0
    }));
    const extraPaths = Array.from(
      { length: 5 },
      (_, index) => `src/extra-${index + 21}.ts`
    );
    const bigSummary: ChatTurnChangesSummary = {
      source: 'authoritative',
      fileCount: 25,
      additions: 20,
      deletions: 0,
      more: true,
      truncated: true,
      files: sampleFiles
    };
    const bigInput: ChatInput = {
      inputId: 'in-big',
      chatId: CHAT_ID,
      kind: 'message',
      text: '大面积改动',
      status: 'succeeded',
      queueOrder: 1,
      revision: 1,
      executionId: 'exec-big',
      createdAt: '2026-12-05T12:00:00.000Z',
      updatedAt: '2026-12-05T12:00:05.000Z'
    };
    const bigRecords: ChatRecord[] = [
      {
        chatId: CHAT_ID,
        sequence: 1,
        kind: 'input.submitted',
        data: { inputId: 'in-big', kind: 'message' },
        createdAt: '2026-12-05T12:00:00.000Z'
      },
      {
        chatId: CHAT_ID,
        sequence: 2,
        kind: 'execution.started',
        executionId: 'exec-big',
        data: { inputId: 'in-big', executionId: 'exec-big' },
        createdAt: '2026-12-05T12:00:00.500Z'
      },
      {
        chatId: CHAT_ID,
        sequence: 3,
        kind: 'tool.start',
        executionId: 'exec-big',
        data: {
          inputId: 'in-big',
          toolCallId: 'call-big',
          name: 'edit_file',
          tool: 'edit_file',
          input: { path: 'src/sample-1.ts' }
        },
        createdAt: '2026-12-05T12:00:01.000Z'
      },
      {
        chatId: CHAT_ID,
        sequence: 4,
        kind: 'tool.result',
        executionId: 'exec-big',
        data: {
          inputId: 'in-big',
          toolCallId: 'call-big',
          ok: true,
          fileChanges: [...sampleFiles.map((file) => file.file), ...extraPaths].map(
            (path) => ({ path, kind: 'modified' })
          )
        },
        createdAt: '2026-12-05T12:00:02.000Z'
      },
      {
        chatId: CHAT_ID,
        sequence: 5,
        kind: 'terminal',
        executionId: 'exec-big',
        data: {
          inputId: 'in-big',
          outcome: 'succeeded',
          turnChangesSummary: bigSummary
        },
        createdAt: '2026-12-05T12:00:05.000Z'
      }
    ];
    const bigSnapshot: ExecutionSnapshot = {
      contractVersion: 'v1',
      executionId: 'exec-big',
      runtimeId: RUNTIME_ID,
      state: 'succeeded',
      requestedModel: { providerId: 'openai', modelId: 'gpt-5' },
      lastEventSequence: 5
    };
    const fileMetricText = (): string | null => {
      const overview = screen.getByRole('region', { name: '执行统计概览' });
      const label = within(overview).getByText('涉及文件');
      return (
        label.closest('.trajectory-metric')?.querySelector(
          '.trajectory-metric__value'
        )?.textContent ?? null
      );
    };

    const single = render(
      <ChatTrajectoryView
        chatId={CHAT_ID}
        roleName="前端架构师"
        directory="/tmp/dsx3-repo"
        hasWorkspaceDirectory
        turns={buildChatTimeline([bigInput], bigRecords).turns}
        records={bigRecords}
        executionModels={{ 'exec-big': bigSnapshot }}
        onOpenDiffInDrawer={vi.fn()}
      />
    );
    expect(fileMetricText()).toBe('25');
    single.unmount();

    const extraInput: ChatInput = {
      inputId: 'in-extra',
      chatId: CHAT_ID,
      kind: 'message',
      text: '额外改动',
      status: 'running',
      queueOrder: 2,
      revision: 1,
      executionId: 'exec-extra',
      createdAt: '2026-12-05T12:00:06.000Z',
      updatedAt: '2026-12-05T12:00:07.000Z'
    };
    const extraRecords: ChatRecord[] = [
      {
        chatId: CHAT_ID,
        sequence: 6,
        kind: 'input.submitted',
        data: { inputId: 'in-extra', kind: 'message' },
        createdAt: '2026-12-05T12:00:06.000Z'
      },
      {
        chatId: CHAT_ID,
        sequence: 7,
        kind: 'execution.started',
        executionId: 'exec-extra',
        data: { inputId: 'in-extra', executionId: 'exec-extra' },
        createdAt: '2026-12-05T12:00:06.500Z'
      },
      {
        chatId: CHAT_ID,
        sequence: 8,
        kind: 'tool.start',
        executionId: 'exec-extra',
        data: {
          inputId: 'in-extra',
          toolCallId: 'call-extra',
          name: 'edit_file',
          tool: 'edit_file',
          input: { path: 'src/extra-extra.ts' }
        },
        createdAt: '2026-12-05T12:00:07.000Z'
      },
      {
        chatId: CHAT_ID,
        sequence: 9,
        kind: 'tool.result',
        executionId: 'exec-extra',
        data: {
          inputId: 'in-extra',
          toolCallId: 'call-extra',
          ok: true,
          fileChanges: [{ path: 'src/extra-extra.ts', kind: 'modified' }]
        },
        createdAt: '2026-12-05T12:00:08.000Z'
      }
    ];
    const extraSnapshot: ExecutionSnapshot = {
      contractVersion: 'v1',
      executionId: 'exec-extra',
      runtimeId: RUNTIME_ID,
      state: 'running',
      requestedModel: { providerId: 'openai', modelId: 'gpt-5' },
      lastEventSequence: 9
    };
    const combinedRecords = [...bigRecords, ...extraRecords];
    render(
      <ChatTrajectoryView
        chatId={CHAT_ID}
        roleName="前端架构师"
        directory="/tmp/dsx3-repo"
        hasWorkspaceDirectory
        turns={buildChatTimeline([bigInput, extraInput], combinedRecords).turns}
        records={combinedRecords}
        executionModels={{
          'exec-big': bigSnapshot,
          'exec-extra': extraSnapshot
        }}
        onOpenDiffInDrawer={vi.fn()}
      />
    );
    expect(fileMetricText()).toBe('25+');
    expect(fileMetricText()).not.toBe('30+');
  });
});

describe('DSX-3 Post-R3 closures', () => {
  it('POST-R3 keeps drawer menu focus cycling inside the portal and Escape closes only the submenu', async () => {
    const onClose = vi.fn();
    render(
      <ChatWorkspaceDrawer
        chatId={CHAT_ID}
        chatDirectory="/tmp/dsx3-repo"
        workspaceSummary={WORKSPACE_SUMMARY}
        summaryState="ready"
        summaryError={null}
        open
        isOverlay
        activeTab="tree"
        onTabChange={vi.fn()}
        onRefresh={vi.fn()}
        refreshToken={0}
        projectRefs={[]}
        onInsertPath={vi.fn()}
        onAddProjectRef={vi.fn()}
        onClose={onClose}
      />
    );
    const drawer = screen.getByRole('dialog', {
      name: '工作区文件与 Git 变更'
    });
    await within(drawer).findByText('src/app.ts');
    const caret = within(drawer).getByRole('button', {
      name: '选择打开方式'
    });
    fireEvent.click(caret);
    const menu = await screen.findByRole('menu', { name: '打开方式列表' });
    const options = within(menu).getAllByRole('menuitemradio');
    expect(options.length).toBeGreaterThan(1);
    await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));

    options[options.length - 1]!.focus();
    fireEvent.keyDown(options[options.length - 1]!, { key: 'Tab' });
    expect(document.activeElement).toBe(options[0]);
    expect(document.activeElement).not.toBe(
      within(drawer).getByRole('button', { name: '收起工作区面板' })
    );

    options[0]!.focus();
    fireEvent.keyDown(options[0]!, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(options[options.length - 1]);

    fireEvent.keyDown(menu, { key: 'Escape' });
    await waitFor(() =>
      expect(
        screen.queryByRole('menu', { name: '打开方式列表' })
      ).not.toBeInTheDocument()
    );
    expect(
      screen.getByRole('dialog', { name: '工作区文件与 Git 变更' })
    ).toBeVisible();
    expect(document.activeElement).toBe(caret);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('POST-R3 resolves empty terminal state/outcome consistently in trace labels and rows', () => {
    const snapshot = (
      executionId: string
    ): ExecutionSnapshot => ({
      contractVersion: 'v1',
      executionId,
      runtimeId: RUNTIME_ID,
      state: 'failed',
      requestedModel: { providerId: 'openai', modelId: 'gpt-5' },
      lastEventSequence: 3
    });
    const inputs: ChatInput[] = [
      {
        inputId: 'in-empty-state',
        chatId: CHAT_ID,
        kind: 'message',
        text: 'empty state',
        status: 'succeeded',
        queueOrder: 1,
        revision: 1,
        executionId: 'exec-empty-state',
        createdAt: '2026-12-05T13:00:00.000Z',
        updatedAt: '2026-12-05T13:00:01.000Z'
      },
      {
        inputId: 'in-empty-outcome',
        chatId: CHAT_ID,
        kind: 'message',
        text: 'empty outcome',
        status: 'succeeded',
        queueOrder: 2,
        revision: 1,
        executionId: 'exec-empty-outcome',
        createdAt: '2026-12-05T13:00:02.000Z',
        updatedAt: '2026-12-05T13:00:03.000Z'
      }
    ];
    const records: ChatRecord[] = [
      {
        chatId: CHAT_ID,
        sequence: 1,
        kind: 'input.submitted',
        data: { inputId: 'in-empty-state', kind: 'message' },
        createdAt: '2026-12-05T13:00:00.000Z'
      },
      {
        chatId: CHAT_ID,
        sequence: 2,
        kind: 'execution.started',
        executionId: 'exec-empty-state',
        data: { inputId: 'in-empty-state', executionId: 'exec-empty-state' },
        createdAt: '2026-12-05T13:00:00.500Z'
      },
      {
        chatId: CHAT_ID,
        sequence: 3,
        kind: 'terminal',
        executionId: 'exec-empty-state',
        data: { inputId: 'in-empty-state', state: '', outcome: 'failed' },
        createdAt: '2026-12-05T13:00:01.000Z'
      },
      {
        chatId: CHAT_ID,
        sequence: 4,
        kind: 'input.submitted',
        data: { inputId: 'in-empty-outcome', kind: 'message' },
        createdAt: '2026-12-05T13:00:02.000Z'
      },
      {
        chatId: CHAT_ID,
        sequence: 5,
        kind: 'execution.started',
        executionId: 'exec-empty-outcome',
        data: { inputId: 'in-empty-outcome', executionId: 'exec-empty-outcome' },
        createdAt: '2026-12-05T13:00:02.500Z'
      },
      {
        chatId: CHAT_ID,
        sequence: 6,
        kind: 'terminal',
        executionId: 'exec-empty-outcome',
        data: { inputId: 'in-empty-outcome', state: 'failed', outcome: '' },
        createdAt: '2026-12-05T13:00:03.000Z'
      }
    ];
    const timeline = buildChatTimeline(inputs, records);
    render(
      <ChatTrajectoryView
        chatId={CHAT_ID}
        roleName="前端架构师"
        directory="/tmp/dsx3-repo"
        hasWorkspaceDirectory
        turns={timeline.turns}
        records={records}
        executionModels={{
          'exec-empty-state': snapshot('exec-empty-state'),
          'exec-empty-outcome': snapshot('exec-empty-outcome')
        }}
        onOpenDiffInDrawer={vi.fn()}
      />
    );
    const ledger = screen.getByRole('region', { name: '分轮次事件台账' });
    const terminalRows = within(ledger).getAllByRole('button', {
      name: /执行终止：failed/
    });
    expect(terminalRows).toHaveLength(2);
    for (const row of terminalRows) {
      expect(row).toHaveTextContent('失败');
      expect(row).not.toHaveTextContent('进行中');
    }
    expect(
      within(ledger).getByRole('button', { name: /第 1 轮/ })
    ).toHaveTextContent('失败');
    expect(
      within(ledger).getByRole('button', { name: /第 2 轮/ })
    ).toHaveTextContent('失败');
  });
});

describe('DSX-3 ChatWorkspace end-to-end integration (zero extra fetches on 对话 | 轨迹)', () => {
  it('mounts collapsed TurnChangesCard, switches 对话 | 轨迹 with zero model re-fetches, preserves draft, and opens drawer diff tab', async () => {
    const { inputs, records, executionModels } = makeSampleRecords();
    const chat = makeChat();
    const role = makeRole();
    const config = makeConfig();
    const runtime = makeRuntime();

    api.getChat.mockResolvedValue(chat);
    api.listInputs.mockResolvedValue(inputs);
    api.getRecords.mockResolvedValue({ records, hasMore: false, nextAfterSequence: 15 });
    api.getExecution.mockImplementation(async (id: string) => executionModels[id]!);

    render(
      <ChatWorkspace
        chat={chat}
        role={role}
        roles={[role]}
        configs={[config]}
        runtimes={[runtime]}
        resources={[]}
        onChatChanged={vi.fn(async () => undefined)}
        onOpenChat={vi.fn()}
        onOpenTerminal={vi.fn()}
        onOpenRuntimes={vi.fn()}
        onArchive={vi.fn()}
        onStartNewChat={vi.fn()}
      />
    );

    const cardBtn = await screen.findByRole('button', { name: /已编辑 2 个文件/ });
    expect(cardBtn).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getAllByRole('region', { name: '本轮文件改动摘要' })).toHaveLength(1);
    const card = screen.getByRole('region', { name: '本轮文件改动摘要' });
    expect(within(card).getByText('目录已变更')).toBeVisible();
    expect(within(card).queryByRole('button', { name: /在 Cursor 打开/ })).toBeNull();
    expect(api.getChatTurnSnapshot).not.toHaveBeenCalled();

    // Type draft text before switching to Trajectory view
    const textbox = screen.getByRole('textbox', { name: '给 前端架构师 发消息' });
    fireEvent.change(textbox, { target: { value: '保留未发送草稿' } });

    const execCallsBeforeSwitch = api.getExecution.mock.calls.length;
    const recordCallsBeforeSwitch = api.getRecords.mock.calls.length;

    // Switch to 轨迹 tab -> zero extra model/record fetches
    fireEvent.click(screen.getByRole('tab', { name: '轨迹' }));
    expect(await screen.findByRole('region', { name: '执行统计概览' })).toBeVisible();
    expect(api.getExecution.mock.calls.length).toBe(execCallsBeforeSwitch);
    expect(api.getRecords.mock.calls.length).toBe(recordCallsBeforeSwitch);

    // Switch back to 对话 tab -> draft preserved
    fireEvent.click(screen.getByRole('tab', { name: '对话' }));
    expect(
      screen.getByRole('textbox', { name: '给 前端架构师 发消息' })
    ).toHaveValue('保留未发送草稿');

    // Open right drawer diff tab from Card's "在侧边栏对比"
    const cardAfterReturn = screen.getByRole('region', { name: '本轮文件改动摘要' });
    const cardBtnAfterReturn = within(cardAfterReturn).getByRole('button', {
      name: /已编辑 2 个文件/
    });
    fireEvent.click(cardBtnAfterReturn);
    const appPathLabel = await within(cardAfterReturn).findByText('src/app.ts');
    fireEvent.click(appPathLabel.closest('button')!);
    expect(await screen.findByText(/const count = 42/)).toBeVisible();
    expect(within(cardAfterReturn).getByText(/工作区目录已变更/)).toBeVisible();
    fireEvent.click(screen.getAllByRole('button', { name: '在侧边栏对比' })[0]!);
    expect(await screen.findByRole('tab', { name: '变更对比' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(screen.getByText(/第 1 轮改动快照/)).toBeVisible();
    expect(
      screen.getAllByText(/工作区目录已变更，无法在当前目录打开历史轮次文件/).length
    ).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'Split' }));
    expect(
      screen.getByRole('region', { name: 'src/app.ts 双栏对比' })
    ).toBeVisible();
  });
});

describe('DSX-3 shared HTTP client contracts', () => {
  it('hits exact local-apps, open-local, and file-preview endpoints', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: { apps: LOCAL_APPS } }), { status: 200 })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              opened: true,
              appId: 'cursor',
              targetPath: '/tmp/dsx3-repo/src/app.ts',
              command: 'cursor',
              args: ['-g', '/tmp/dsx3-repo/src/app.ts:12']
            }
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              kind: 'text',
              path: 'src/app.ts',
              sizeBytes: 10,
              truncated: false,
              content: 'hello'
            }
          }),
          { status: 200 }
        )
      );
    vi.stubGlobal('fetch', fetchMock);

    const apps = await actualHttp.getLocalApps();
    expect(apps.apps).toHaveLength(3);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/local-apps');

    const receipt = await actualHttp.openLocalWorkspaceTarget(CHAT_ID, {
      appId: 'cursor',
      relativePath: 'src/app.ts',
      line: 12
    });
    expect(receipt.opened).toBe(true);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(`/api/chats/${CHAT_ID}/workspace/open-local`);

    const preview = await actualHttp.getChatWorkspaceFilePreviewText(CHAT_ID, 'src/app.ts');
    expect(preview.content).toBe('hello');
    expect(fetchMock.mock.calls[2]?.[0]).toBe(
      `/api/chats/${CHAT_ID}/workspace/file-preview?path=${encodeURIComponent('src/app.ts')}`
    );
    expect(actualHttp.chatWorkspaceFilePreviewUrl(CHAT_ID, 'assets/a b.png')).toBe(
      `/api/chats/${CHAT_ID}/workspace/file-preview?path=${encodeURIComponent('assets/a b.png')}`
    );
  });
});
