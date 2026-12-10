// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  extractAtMentionQuery,
  filterWorkspaceMentionCandidates,
  mergeWorkspaceMentionCandidates,
  replaceAtMentionWithBacktickPath,
  stripAtMentionToken,
  type WorkspaceMentionCandidate
} from '../src/features/chat/atMentions.js';
import {
  buildSlashCommandItems,
  filterSlashCommands,
  formatSkillInvocationMessage,
  parseFormattedSkillMessage,
  parseMountedSkillInvocation,
  type MountedSkillOption
} from '../src/features/chat/slashCommands.js';
import type { ExecutionTrace, TraceTool } from '../src/features/chat/trace.js';
import {
  clearChatDraft,
  loadChatDraft
} from '../src/features/chat/draft.js';
import { clearPendingSubmissions } from '../src/features/chat/pendingSubmissions.js';
import { ApiError } from '../src/shared/api/client.js';
import { SIDERA_LAYOUT_PREFS_STORAGE_KEY } from '../src/app/workbenchLayoutPrefs.js';
import type {
  ChatInput,
  ChatProjectRef,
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
  setChatDirectory: vi.fn(),
  getExecution: vi.fn(),
  getResource: vi.fn(),
  getSkillPackage: vi.fn(),
  getChatWorkspace: vi.fn(),
  getChatWorkspaceTree: vi.fn(),
  runLocalCommand: vi.fn(),
  submitInput: vi.fn(),
  editChat: vi.fn(),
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

class FakeEventSource {
  readonly url: string;
  close = vi.fn();
  addEventListener = vi.fn();
  removeEventListener = vi.fn();
  constructor(url: string) {
    this.url = url;
  }
}

const { ChatComposer } = await import('../src/features/chat/ChatComposer.js');
const { ChatWorkspace } = await import('../src/features/chat/ChatWorkspace.js');
const { TurnActivityTimeline } = await import('../src/features/chat/TurnActivityTimeline.js');
const { App } = await import('../src/App.js');

const CHAT_ID_1 = '11111111-1111-4111-8111-111111111111';
const CHAT_ID_2 = '22222222-2222-4222-8222-222222222222';
const CHAT_ID_LEGACY = '33333333-3333-4333-8333-333333333333';
const CHAT_ID_R3_SKILL = '44444444-4444-4444-8444-444444444444';
const CHAT_ID_R3_REFRESH = '55555555-5555-4555-8555-555555555555';
const CHAT_ID_R3_NOSKILL = '66666666-6666-4666-8666-666666666666';
const CHAT_ID_R3_ORDINARY = '77777777-7777-4777-8777-777777777777';

const SAFE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>';

const CODEX_RUNTIME: RuntimeInstallation = {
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
      constraints: {
        skills: true,
        mcp: true,
        mcpTransports: ['http']
      }
    },
    interactiveTerminal: { status: 'supported', reasonCode: 'oar-terminal' }
  },
  registeredAt: '2026-12-01T00:00:00.000Z'
};

const CODEX_CONFIG: RuntimeConfigSummary = {
  runtimeConfigId: 'cfg-codex',
  name: 'Codex 精准档',
  description: '',
  runtimeId: CODEX_RUNTIME.runtimeId,
  revision: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  archived: false,
  authSource: 'native_current',
  credentialIds: [],
  model: {
    providerId: 'openai',
    modelId: 'gpt-6.2-sol'
  },
  thinking: {
    variant: 'xhigh'
  },
  missing: [],
  runnable: true
};

const SKILL_RESOURCE: ResourceSummary = {
  resourceId: 'skill-code-review',
  kind: 'skill',
  name: 'Code Review Display',
  description: '只读独立代码与规范审查',
  revision: 2,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  archived: false,
  ownership: { kind: 'shared' },
  configuration: {},
  missing: [],
  runnable: true
};

const BASE_ROLE: RoleSummary = {
  roleId: 'role-engineer',
  name: '核心工程师',
  description: '工程实施角色',
  instructions: '',
  revision: 2,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  archived: false,
  runtimeConfigId: CODEX_CONFIG.runtimeConfigId,
  resources: [{ resourceId: SKILL_RESOURCE.resourceId, revision: 2 }],
  missing: [],
  runnable: true
};

function makeChat(overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    chatId: CHAT_ID_1,
    roleId: BASE_ROLE.roleId,
    title: 'WBX-2 会话',
    directory: '/repo/wbx2',
    status: 'active',
    queuePaused: false,
    settings: {},
    revision: 3,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:01:00.000Z',
    ...overrides
  };
}

function makeWorkspaceSummary(overrides: Partial<ChatWorkspaceSummary> = {}): ChatWorkspaceSummary {
  return {
    chatId: CHAT_ID_1,
    status: 'ready',
    workspaceDirectory: '/repo/wbx2',
    directoryName: 'wbx2',
    projectContextAuthorized: true,
    isGitRepo: true,
    git: {
      branch: 'feat/wbx2',
      detached: false,
      headShortSha: 'abc12345',
      ahead: 1,
      behind: 0,
      worktreeRoot: '/repo/wbx2',
      repoRoot: '/repo/wbx2',
      isWorktree: false,
      statusAvailable: true,
      dirtySummary: {
        modified: 1,
        added: 1,
        deleted: 0,
        renamed: 0,
        untracked: 1,
        conflicted: 0,
        total: 3
      },
      changedFiles: [
        {
          path: 'apps/web/src/App.tsx',
          status: 'modified',
          staged: true,
          unstaged: true,
          referenceable: true
        },
        {
          path: 'apps/web/src/new-helper.ts',
          status: 'added',
          staged: true,
          unstaged: false,
          referenceable: true
        },
        {
          path: 'dist/binary.bin',
          status: 'untracked',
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
  chatId = CHAT_ID_1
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

function setupViewportMatchMedia(width = 1440) {
  Object.defineProperty(window, 'innerWidth', {
    writable: true,
    configurable: true,
    value: width
  });
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches:
      query.includes('min-width')
        ? width >= Number(query.match(/\d+/)?.[0] ?? 0)
        : query.includes('max-width')
          ? width <= Number(query.match(/\d+/)?.[0] ?? 9999)
          : query.includes('hover: hover'),
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn()
  }));
}

function setupDefaultChatMocks(chat: ChatSummary) {
  chatApiMock.getChat.mockResolvedValue(chat);
  chatApiMock.listInputs.mockResolvedValue([]);
  chatApiMock.getRecords.mockResolvedValue({
    records: [],
    nextSequence: 0,
    hasMore: false
  });
  chatApiMock.getProjectContext.mockResolvedValue({
    chatId: chat.chatId,
    authorized: true
  });
  chatApiMock.getDirectorySuggestions.mockResolvedValue({
    chatId: chat.chatId,
    scope: 'authorized-roots',
    suggestions: [
      {
        label: 'sidera',
        path: '/repo/wbx2',
        authorized: true,
        isCurrent: chat.directory === '/repo/wbx2'
      },
      {
        label: 'sideline-repo',
        path: '/repo/other',
        authorized: true,
        isCurrent: chat.directory === '/repo/other'
      }
    ]
  });
  chatApiMock.setChatDirectory.mockImplementation(
    async (chatId: string, input: { readonly operationId: string; readonly directory: string }) => ({
      operationId: input.operationId,
      chatId,
      status: 'accepted',
      changed: true,
      handoffArmed: false,
      chat: { ...chat, directory: input.directory, revision: chat.revision + 1 }
    })
  );
  chatApiMock.getResource.mockResolvedValue(SKILL_RESOURCE);
  chatApiMock.getSkillPackage.mockResolvedValue({
    manifest: {
      format: 'sidera-skill-v1',
      root: 'SKILL.md',
      files: [{ path: 'SKILL.md', size: 64, sha256: 'abc' }],
      totalBytes: 64,
      packageHash: 'pkg-wbx2'
    },
    files: [
      {
        path: 'SKILL.md',
        encoding: 'utf8',
        content: '---\nname: code-review\ndescription: "只读代码与规范审查"\n---\n'
      }
    ]
  });
  chatApiMock.getChatWorkspace.mockResolvedValue(
    makeWorkspaceSummary({
      chatId: chat.chatId,
      workspaceDirectory: chat.directory ?? null
    })
  );
  chatApiMock.getChatWorkspaceTree.mockImplementation(
    async (id: string, relPath: string) => {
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
              name: 'node_modules',
              path: 'node_modules',
              kind: 'directory',
              expandable: false,
              ignoredOrHeavy: true,
              referenceable: false
            },
            {
              name: 'README.md',
              path: 'README.md',
              kind: 'file',
              sizeBytes: 256,
              expandable: false,
              ignoredOrHeavy: false,
              referenceable: true
            }
          ],
          id
        );
      }
      if (relPath === 'src') {
        return makeTreeResult(
          'src',
          [
            {
              name: 'App.tsx',
              path: 'src/App.tsx',
              kind: 'file',
              sizeBytes: 1024,
              expandable: false,
              ignoredOrHeavy: false,
              referenceable: true
            }
          ],
          id
        );
      }
      return makeTreeResult(relPath, [], id);
    }
  );
  chatApiMock.getExecution.mockResolvedValue({
    executionId: 'exec-1',
    chatId: chat.chatId,
    inputId: 'in-1',
    runtimeId: CODEX_RUNTIME.runtimeId,
    roleId: BASE_ROLE.roleId,
    roleRevision: BASE_ROLE.revision,
    state: 'succeeded',
    requestedModel: { providerId: 'openai', modelId: 'gpt-6.2-sol', variant: 'xhigh' },
    requestedThinking: { variant: 'xhigh' },
    startedAt: '2026-12-05T00:01:00.500Z',
    finishedAt: '2026-12-05T00:01:02.000Z'
  });
}

function StatefulComposer(props: {
  readonly chatId?: string;
  readonly mountedSkills?: readonly MountedSkillOption[];
  readonly mentionCandidates?: readonly WorkspaceMentionCandidate[];
  readonly mentionLoading?: boolean;
  readonly onRequestMentionCandidates?: () => void;
  readonly initialRefs?: readonly ChatProjectRef[];
  readonly onSend?: (text: string, refs: readonly ChatProjectRef[]) => Promise<boolean | void>;
  readonly onOpenSettings?: () => void;
}) {
  const [value, setValue] = useState('');
  const [refs, setRefs] = useState<readonly ChatProjectRef[]>(props.initialRefs ?? []);

  return (
    <ChatComposer
      chatId={props.chatId ?? CHAT_ID_1}
      value={value}
      onChange={setValue}
      projectRefs={refs}
      onProjectRefsChange={setRefs}
      projectContext={{ authorized: true }}
      mountedSkills={
        props.mountedSkills ?? [
          {
            resourceId: 'skill-code-review',
            name: 'code-review',
            description: '只读代码审查'
          },
          {
            resourceId: 'skill-tdd',
            name: 'tdd',
            description: '测试驱动开发'
          }
        ]
      }
      mentionCandidates={props.mentionCandidates}
      mentionLoading={props.mentionLoading}
      onRequestMentionCandidates={props.onRequestMentionCandidates}
      modelSummaryLabel="gpt-6.2-sol · xhigh"
      onOpenSettings={props.onOpenSettings}
      onStartNewChat={vi.fn()}
      draftUnsaved={false}
      attachments={[]}
      onFiles={vi.fn()}
      onRemoveAttachment={vi.fn()}
      onCheckAttachment={vi.fn()}
      onRetryAttachment={vi.fn()}
      roleName="核心工程师"
      sending={false}
      stopping={false}
      running={false}
      disabled={false}
      error={null}
      blockedReason={null}
      onSend={props.onSend ?? vi.fn().mockResolvedValue(true)}
      onStop={vi.fn()}
    />
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  clearPendingSubmissions();
  clearChatDraft(CHAT_ID_1);
  clearChatDraft(CHAT_ID_2);
  clearChatDraft(CHAT_ID_R3_REFRESH);
  setupViewportMatchMedia(1440);
  vi.stubGlobal('EventSource', FakeEventSource as unknown as typeof EventSource);
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn()
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('WBX-2 atMentions & slash skill helpers', () => {
  it('extracts @ mention queries safely and avoids emails or inline code spans', () => {
    expect(extractAtMentionQuery('@', 1)).toEqual({
      query: '',
      tokenStart: 0,
      tokenEnd: 1
    });
    expect(extractAtMentionQuery('请看 @App 的状态', 7)).toEqual({
      query: 'App',
      tokenStart: 3,
      tokenEnd: 7
    });
    expect(extractAtMentionQuery('联系 foo@bar.com', 15)).toBeNull();
    expect(extractAtMentionQuery('看 `@App` 示例', 7)).toBeNull();
    expect(extractAtMentionQuery('检查 @src/in 吧', 10)).toEqual({
      query: 'src/in',
      tokenStart: 3,
      tokenEnd: 10
    });
  });

  it('merges git + tree candidates cleanly, ranks prefix & dirty files, and replaces/strips @ tokens', () => {
    const merged = mergeWorkspaceMentionCandidates(
      [
        {
          path: 'apps/web/src/App.tsx',
          status: 'modified',
          staged: false,
          unstaged: true,
          referenceable: true
        }
      ],
      new Map([
        [
          '',
          [
            {
              name: 'README.md',
              path: 'README.md',
              kind: 'file',
              expandable: false,
              ignoredOrHeavy: false,
              referenceable: true
            },
            {
              name: 'App.tsx',
              path: 'apps/web/src/App.tsx',
              kind: 'file',
              expandable: false,
              ignoredOrHeavy: false,
              referenceable: true
            },
            {
              name: 'bin.dat',
              path: 'dist/bin.dat',
              kind: 'file',
              expandable: false,
              ignoredOrHeavy: false,
              referenceable: false
            }
          ]
        ]
      ])
    );

    expect(merged).toHaveLength(3);
    const defaultRanked = filterWorkspaceMentionCandidates(merged, '');
    expect(defaultRanked[0]?.path).toBe('apps/web/src/App.tsx');
    expect(defaultRanked[0]?.gitStatus).toBe('modified');

    const filtered = filterWorkspaceMentionCandidates(merged, 'app');
    expect(filtered.map((item) => item.path)).toEqual(['apps/web/src/App.tsx']);

    const query = extractAtMentionQuery('请看 @app 继续', 7)!;
    expect(replaceAtMentionWithBacktickPath('请看 @app 继续', query, 'apps/web/src/App.tsx')).toBe(
      '请看 `apps/web/src/App.tsx` 继续'
    );
    expect(stripAtMentionToken('请看 @app 继续', query)).toBe('请看 继续');
  });

  it('parses & formats mounted skill pills cleanly and preserves /help compatibility', () => {
    const skills: MountedSkillOption[] = [{ resourceId: 's1', name: 'code-review', description: 'Review' }];
    const items = buildSlashCommandItems({
      hasSettings: true,
      hasNewChat: true,
      mountedSkills: skills
    });
    expect(items.find((i) => i.key === 'skill:s1')?.label).toBe('/code-review');
    expect(filterSlashCommands(items, 'skill:code').map((i) => i.label)).toEqual(['/code-review']);

    expect(parseMountedSkillInvocation('/code-review 检查 diff', skills)).toEqual({
      skillName: 'code-review',
      promptBody: '检查 diff'
    });
    expect(parseMountedSkillInvocation('/unknown 检查 diff', skills)).toBeNull();
    expect(formatSkillInvocationMessage('code-review', '')).toBe('[Skill: code-review]');
    expect(formatSkillInvocationMessage('code-review', '检查 diff')).toBe('[Skill: code-review] 检查 diff');
    expect(parseFormattedSkillMessage('[Skill: code-review] 检查 diff')).toEqual({
      skillName: 'code-review',
      body: '检查 diff'
    });
    expect(parseFormattedSkillMessage('[Skill: code-review]')).toEqual({
      skillName: 'code-review',
      body: ''
    });
  });
});

describe('WBX-2 ChatComposer /, skill chip, @ mentions & footer model pill', () => {
  it('highlights slash item 0 by default, mounts removable [✦ skill ×] chip, preserves chip on failed send, and supports direct /<skill>', async () => {
    const user = userEvent.setup();
    const onSend = vi.fn().mockResolvedValue(true);
    const onOpenSettings = vi.fn();

    render(<StatefulComposer onSend={onSend} onOpenSettings={onOpenSettings} />);

    const textarea = screen.getByLabelText('给 核心工程师 发消息') as HTMLTextAreaElement;

    // 1. Model summary pill in footer opens settings dialog
    const modelPill = screen.getByRole('button', { name: '模型与思考设置' });
    expect(modelPill).toHaveTextContent('gpt-6.2-sol · xhigh');
    await user.click(modelPill);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    // 2. Typing '/' defaults highlight index 0 and accepts with Enter
    fireEvent.change(textarea, { target: { value: '/' } });
    const slashBox = screen.getByRole('listbox', { name: '斜杠命令与技能' });
    const options = within(slashBox).getAllByRole('option');
    expect(options[0]).toHaveAttribute('aria-selected', 'true');
    expect(options[0]).toHaveClass('is-active');

    // Navigate to /code-review and select via Enter -> mounts pill with clean empty textarea
    fireEvent.change(textarea, { target: { value: '/code-r' } });
    expect(
      within(screen.getByRole('listbox', { name: '斜杠命令与技能' })).getByRole('option', {
        name: /\/code-review/
      })
    ).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(textarea.value).toBe('');
    expect(screen.getByRole('button', { name: '移除技能 code-review' })).toBeVisible();
    expect(textarea.placeholder).toContain('/code-review');

    // Backspace on empty textarea removes mounted skill chip
    fireEvent.keyDown(textarea, { key: 'Backspace' });
    expect(screen.queryByRole('button', { name: '移除技能 code-review' })).toBeNull();

    // Remount skill chip & allow empty submit -> sends '[Skill: tdd]'
    fireEvent.change(textarea, { target: { value: '/tdd' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(screen.getByRole('button', { name: '移除技能 tdd' })).toBeVisible();

    // If send returns false, skill chip must stay mounted
    onSend.mockResolvedValueOnce(false);
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => {
      expect(onSend).toHaveBeenCalledWith('[Skill: tdd]', []);
    });
    expect(screen.getByRole('button', { name: '移除技能 tdd' })).toBeVisible();

    // Accepted send clears mounted chip
    onSend.mockResolvedValueOnce(true);
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '移除技能 tdd' })).toBeNull();
    });

    // 3. Typing '/code-review 检查 diff' directly bypasses unknown-command opt-in and sends skill format
    fireEvent.change(textarea, { target: { value: '/code-review 检查 diff' } });
    expect(screen.queryByRole('button', { name: '作为普通消息发送' })).toBeNull();
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => {
      expect(onSend).toHaveBeenLastCalledWith('[Skill: code-review] 检查 diff', []);
    });
  });

  it('triggers lazy @ mention candidates, highlights option 0, attaches projectRefs when referenceable else inserts backtick path', async () => {
    const onRequestMentionCandidates = vi.fn();
    const candidates: readonly WorkspaceMentionCandidate[] = [
      {
        path: 'apps/web/src/App.tsx',
        name: 'App.tsx',
        referenceable: true,
        source: 'git',
        gitStatus: 'modified'
      },
      {
        path: 'dist/binary.bin',
        name: 'binary.bin',
        referenceable: false,
        source: 'tree'
      }
    ];

    render(
      <StatefulComposer
        mentionCandidates={candidates}
        onRequestMentionCandidates={onRequestMentionCandidates}
      />
    );

    const textarea = screen.getByLabelText('给 核心工程师 发消息') as HTMLTextAreaElement;
    expect(onRequestMentionCandidates).not.toHaveBeenCalled();

    fireEvent.change(textarea, { target: { value: '请检查 @app', selectionStart: 8, selectionEnd: 8 } });
    expect(onRequestMentionCandidates).toHaveBeenCalledTimes(1);

    const atBox = screen.getByRole('listbox', { name: '工作区文件候选' });
    const appOpt = within(atBox).getByRole('option', { name: /App\.tsx/ });
    expect(appOpt).toHaveAttribute('aria-selected', 'true');
    expect(within(appOpt).getByText('@ 引用')).toBeVisible();

    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(screen.getByText('apps/web/src/App.tsx')).toBeVisible();
    expect(textarea.value).toBe('请检查 ');

    // Non-referenceable file falls back to backtick path insertion
    fireEvent.change(textarea, { target: { value: '顺便看 @bin', selectionStart: 8, selectionEnd: 8 } });
    const binBox = screen.getByRole('listbox', { name: '工作区文件候选' });
    expect(within(binBox).getByText('插入路径')).toBeVisible();
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(textarea.value).toBe('顺便看 `dist/binary.bin` ');
  });
});

describe('WBX-2 ChatWorkspace topbar, popover, stream, @ lazy crawl & unified right dock', () => {
  it('renders 44px single-line topbar without avatar, interactive directory popover, clickable git pill -> Git tab, and minimalist stream/WorkLog', async () => {
    const user = userEvent.setup();
    const chat = makeChat();
    setupDefaultChatMocks(chat);
    chatApiMock.submitInput.mockImplementation(
      async (chatId: string, body: { inputId: string; kind: 'message' | 'directory_command'; text: string }) => ({
        inputId: body.inputId,
        chatId,
        status: 'accepted',
        input: {
          inputId: body.inputId,
          chatId,
          kind: body.kind,
          text: body.text,
          status: 'accepted',
          queueOrder: 2,
          revision: 4,
          createdAt: '2026-12-05T00:02:00.000Z',
          updatedAt: '2026-12-05T00:02:00.000Z'
        }
      })
    );

    const chatInputs: readonly ChatInput[] = [
      {
        inputId: 'in-1',
        chatId: CHAT_ID_1,
        kind: 'message',
        text: '[Skill: code-review] 审查 App.tsx',
        status: 'succeeded',
        queueOrder: 1,
        revision: 1,
        executionId: 'exec-1',
        createdAt: '2026-12-05T00:01:00.000Z',
        updatedAt: '2026-12-05T00:01:02.000Z'
      }
    ];
    const records: readonly ChatRecord[] = [
      {
        chatId: CHAT_ID_1,
        sequence: 1,
        createdAt: '2026-12-05T00:01:00.000Z',
        kind: 'input.submitted',
        data: {
          inputId: 'in-1',
          text: '[Skill: code-review] 审查 App.tsx',
          projectRefs: []
        }
      },
      {
        chatId: CHAT_ID_1,
        sequence: 2,
        executionId: 'exec-1',
        createdAt: '2026-12-05T00:01:00.500Z',
        kind: 'execution.started',
        data: {
          executionId: 'exec-1',
          inputId: 'in-1',
          requestedModel: 'gpt-6.2-sol'
        }
      },
      {
        chatId: CHAT_ID_1,
        sequence: 3,
        executionId: 'exec-1',
        createdAt: '2026-12-05T00:01:01.000Z',
        kind: 'tool.start',
        data: {
          toolCallId: 'tc-1',
          toolName: 'read_file',
          input: { path: 'apps/web/src/App.tsx' }
        }
      },
      {
        chatId: CHAT_ID_1,
        sequence: 4,
        executionId: 'exec-1',
        createdAt: '2026-12-05T00:01:01.200Z',
        kind: 'tool.result',
        data: {
          toolCallId: 'tc-1',
          ok: true,
          content: 'ok'
        }
      },
      {
        chatId: CHAT_ID_1,
        sequence: 5,
        executionId: 'exec-1',
        createdAt: '2026-12-05T00:01:01.500Z',
        kind: 'reply.delta',
        data: {
          delta: '审查完毕，状态清晰。'
        }
      },
      {
        chatId: CHAT_ID_1,
        sequence: 6,
        executionId: 'exec-1',
        createdAt: '2026-12-05T00:01:02.000Z',
        kind: 'terminal',
        data: {
          outcome: 'succeeded'
        }
      }
    ];

    chatApiMock.listInputs.mockResolvedValue(chatInputs);
    chatApiMock.getRecords.mockResolvedValue({
      records,
      nextSequence: 6,
      hasMore: false
    });

    const onChatChanged = vi.fn();
    const { container } = render(
      <ChatWorkspace
        chat={chat}
        role={BASE_ROLE}
        roles={[BASE_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={[SKILL_RESOURCE]}
        onChatChanged={onChatChanged}
        onArchive={vi.fn()}
      />
    );

    // Zero letter-circle avatars in header or assistant stream
    expect(container.querySelector('.chat-header__avatar')).toBeNull();
    expect(container.querySelector('.assistant-avatar')).toBeNull();
    expect(container.querySelector('.chat-header .runtime-brand-icon')).not.toBeNull();
    expect(screen.getByText('当前目录：/repo/wbx2')).toBeVisible();
    expect(document.querySelector('.chat-header__meta')).not.toBeNull();

    // User bubble renders skill badge + clean body
    await waitFor(() => {
      expect(screen.getByText('✦ code-review')).toBeVisible();
    });
    expect(screen.getByText('审查 App.tsx')).toBeVisible();
    expect(await screen.findByText(/openai \/ gpt-6\.2-sol · xhigh · 请求值（未核验）/)).toBeVisible();
    expect(screen.getByText('审查完毕，状态清晰。')).toBeVisible();

    // Assistant footer holds copy + trace (+ TurnSnapshotPanel inside open trace) + facts + time
    const footer = container.querySelector('.assistant-footer');
    expect(footer).not.toBeNull();
    expect(within(footer as HTMLElement).getByRole('button', { name: '复制回复' })).toBeVisible();
    const traceTrigger = within(footer as HTMLElement).getByRole('button', { name: /执行记录/ });
    expect(traceTrigger).toBeVisible();
    await user.click(traceTrigger);
    expect(within(footer as HTMLElement).getByRole('button', { name: '本轮快照差异' })).toBeVisible();

    // Git pill clickable -> opens right dock directly on Git 变更 tab
    const gitDirtyBtn = await screen.findByRole('button', { name: '变更对比' });
    await user.click(gitDirtyBtn);
    const drawer = await screen.findByRole('complementary', { name: '工作区文件与 Git 变更' });
    expect(within(drawer).getByRole('tab', { name: /Git 变更/ })).toHaveAttribute('aria-selected', 'true');
    // Staged & Changes group headings and S+U marker rendered
    const stagedGroup = within(drawer).getByRole('region', { name: '暂存的变更' });
    const changesGroup = within(drawer).getByRole('region', { name: '工作区变更' });
    expect(within(stagedGroup).getByText('暂存的变更 (Staged)')).toBeVisible();
    expect(within(changesGroup).getByText('工作区变更 (Changes)')).toBeVisible();
    expect(within(stagedGroup).getByText('apps/web/src/new-helper.ts')).toBeVisible();
    expect(within(changesGroup).getByText('dist/binary.bin')).toBeVisible();
    expect(within(drawer).getAllByText('S+U').length).toBeGreaterThanOrEqual(1);

    // Real-time Git/file filter narrows list cleanly (filter inside drawer using getAllByText since App.tsx can appear in staged+changes)
    const filterInput = within(drawer).getByRole('searchbox', { name: '筛选工作区文件' });
    await user.type(filterInput, 'new-helper');
    expect(within(drawer).getByText('apps/web/src/new-helper.ts')).toBeVisible();
    expect(within(drawer).queryByText('dist/binary.bin')).toBeNull();
    await user.click(within(drawer).getByRole('button', { name: '清空文件筛选' }));
    expect(within(drawer).getByText('dist/binary.bin')).toBeVisible();

    // Directory popover opens -> loads suggestions -> Escape restores focus -> selecting switches dir
    const dirTrigger = screen.getByRole('button', { name: '切换工作区目录' });
    await user.click(dirTrigger);
    const dirDialog = await screen.findByRole('dialog', { name: '选择工作区目录' });
    expect(chatApiMock.getDirectorySuggestions).toHaveBeenCalledTimes(1);
    expect(within(dirDialog).getByRole('button', { name: /sideline-repo/ })).toBeVisible();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '选择工作区目录' })).toBeNull();
    expect(document.activeElement).toBe(dirTrigger);

    // Open again and submit custom directory
    await user.click(dirTrigger);
    const customInput = screen.getByLabelText('自定义工作区绝对路径');
    await user.type(customInput, '/repo/custom');
    await user.click(screen.getByRole('button', { name: '切换目录' }));
    await waitFor(() => {
      expect(chatApiMock.setChatDirectory).toHaveBeenCalledWith(
        CHAT_ID_1,
        expect.objectContaining({ directory: '/repo/custom' })
      );
      expect(chatApiMock.submitInput).not.toHaveBeenCalled();
      expect(screen.queryByRole('dialog', { name: '选择工作区目录' })).toBeNull();
    });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '切换工作区目录' })).toHaveFocus()
    );
  });

  it('closes the directory popover on an unchanged direct switch', async () => {
    const user = userEvent.setup();
    const chat = makeChat();
    setupDefaultChatMocks(chat);
    chatApiMock.setChatDirectory.mockResolvedValueOnce({
      operationId: 'op-same',
      chatId: chat.chatId,
      status: 'accepted',
      changed: false,
      handoffArmed: false,
      chat
    });
    render(
      <ChatWorkspace
        chat={chat}
        role={BASE_ROLE}
        roles={[BASE_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={[SKILL_RESOURCE]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );
    await user.click(screen.getByRole('button', { name: '切换工作区目录' }));
    const dialog = await screen.findByRole('dialog', { name: '选择工作区目录' });
    const input = within(dialog).getByLabelText('自定义工作区绝对路径');
    await user.type(input, chat.directory!);
    await user.click(within(dialog).getByRole('button', { name: '切换目录' }));
    await waitFor(() =>
      expect(chatApiMock.setChatDirectory).toHaveBeenCalledWith(
        chat.chatId,
        expect.objectContaining({ directory: chat.directory })
      )
    );
    expect(screen.queryByRole('dialog', { name: '选择工作区目录' })).toBeNull();
  });

  it('ignores a late directory receipt after switching to another chat', async () => {
    const user = userEvent.setup();
    const chatA = makeChat();
    const chatB = makeChat({
      chatId: '22222222-2222-4222-8222-222222222222',
      title: '另一个会话',
      directory: '/repo/other'
    });
    let resolveSwitch: ((receipt: unknown) => void) | undefined;
    setupDefaultChatMocks(chatA);
    chatApiMock.setChatDirectory.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSwitch = resolve;
        })
    );
    const onChatChanged = vi.fn();
    const view = render(
      <ChatWorkspace
        chat={chatA}
        role={BASE_ROLE}
        roles={[BASE_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={[SKILL_RESOURCE]}
        onChatChanged={onChatChanged}
        onArchive={vi.fn()}
      />
    );
    await user.click(screen.getByRole('button', { name: '切换工作区目录' }));
    const dialog = await screen.findByRole('dialog', { name: '选择工作区目录' });
    await user.type(within(dialog).getByLabelText('自定义工作区绝对路径'), '/repo/next');
    await user.click(within(dialog).getByRole('button', { name: '切换目录' }));
    await waitFor(() => expect(chatApiMock.setChatDirectory).toHaveBeenCalledTimes(1));
    setupDefaultChatMocks(chatB);
    view.rerender(
      <ChatWorkspace
        chat={chatB}
        role={BASE_ROLE}
        roles={[BASE_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={[SKILL_RESOURCE]}
        onChatChanged={onChatChanged}
        onArchive={vi.fn()}
      />
    );
    await act(async () => {
      resolveSwitch!({
        operationId: 'op-late',
        chatId: chatA.chatId,
        status: 'accepted',
        changed: true,
        handoffArmed: false,
        chat: { ...chatA, directory: '/repo/next', revision: chatA.revision + 1 }
      });
    });
    await waitFor(() => {
      expect(
        onChatChanged.mock.calls.some(
          ([changed]) => (changed as ChatSummary | undefined)?.directory === '/repo/next'
        )
      ).toBe(false);
      expect(screen.queryByText(/切换工作区目录失败/)).toBeNull();
    });
    const trigger = screen.getByRole('button', { name: '切换工作区目录' });
    expect(trigger).toBeEnabled();
    await user.click(trigger);
    const reopened = await screen.findByRole('dialog', { name: '选择工作区目录' });
    await user.type(
      within(reopened).getByLabelText('自定义工作区绝对路径'),
      '/repo/other-next'
    );
    expect(within(reopened).getByRole('button', { name: '切换目录' })).toBeEnabled();
  });

  it('toggles the merged Git capsule drawer closed on a second click', async () => {
    const user = userEvent.setup();
    const chat = makeChat();
    setupDefaultChatMocks(chat);
    render(
      <ChatWorkspace
        chat={chat}
        role={BASE_ROLE}
        roles={[BASE_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={[SKILL_RESOURCE]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );
    const trigger = await screen.findByRole('button', { name: '变更对比' });
    await user.click(trigger);
    expect(
      await screen.findByRole('complementary', { name: '工作区文件与 Git 变更' })
    ).toBeVisible();
    await user.click(screen.getByRole('button', { name: '变更对比' }));
    await waitFor(() =>
      expect(
        screen.queryByRole('complementary', { name: '工作区文件与 Git 变更' })
      ).toBeNull()
    );
  });

  it('triggers lazy @ workspace tree crawl excluding ignoredOrHeavy dirs and renders welcome guides when empty', async () => {
    const user = userEvent.setup();
    const chat = makeChat();
    setupDefaultChatMocks(chat);

    render(
      <ChatWorkspace
        chat={chat}
        role={BASE_ROLE}
        roles={[BASE_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={[SKILL_RESOURCE]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    // Empty chat shows brand + meta + 3 quick triggers (without duplicate @)
    const welcome = screen.getByText(/和 核心工程师 开始/).closest('.chat-welcome') as HTMLElement;
    expect(within(welcome).getByText('Codex CLI')).toBeVisible();
    expect(within(welcome).getByText(/gpt-6\.2-sol/)).toBeVisible();
    expect(within(welcome).getByRole('button', { name: '引用工作区文件' })).toBeVisible();
    expect(within(welcome).queryByText(/@\s+引用文件/)).toBeNull();
    await user.click(screen.getByRole('button', { name: '/ 命令与技能' }));
    expect(screen.getByRole('listbox', { name: '斜杠命令与技能' })).toBeVisible();

    // Before '@' -> zero tree fetches
    expect(chatApiMock.getChatWorkspaceTree).not.toHaveBeenCalled();

    const textarea = screen.getByLabelText('给 核心工程师 发消息') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '@App', selectionStart: 4, selectionEnd: 4 } });

    await waitFor(() => {
      expect(chatApiMock.getChatWorkspaceTree).toHaveBeenCalledWith(CHAT_ID_1, '', expect.anything());
      expect(chatApiMock.getChatWorkspaceTree).toHaveBeenCalledWith(CHAT_ID_1, 'src', expect.anything());
    });
    // ignoredOrHeavy 'node_modules' MUST NOT be crawled
    expect(chatApiMock.getChatWorkspaceTree).not.toHaveBeenCalledWith(
      CHAT_ID_1,
      'node_modules',
      expect.anything()
    );
    await waitFor(() => {
      const appOptions = screen.getAllByRole('option', { name: /App\.tsx/ });
      expect(appOptions.length).toBeGreaterThanOrEqual(2);
      expect(screen.getByText('src/App.tsx')).toBeVisible();
    });
  });

  it('supports the three-tab right workspace dock without terminal entry points', async () => {
    const user = userEvent.setup();
    const chat = makeChat();
    setupDefaultChatMocks(chat);
    chatApiMock.listChats.mockResolvedValue([chat]);
    chatApiMock.listRoles.mockResolvedValue([BASE_ROLE]);
    chatApiMock.listRuntimeConfigs.mockResolvedValue([CODEX_CONFIG]);
    chatApiMock.listRuntimesWithPreferences.mockResolvedValue({
      installations: [CODEX_RUNTIME],
      preferences: {}
    });
    chatApiMock.listRuntimes.mockResolvedValue([CODEX_RUNTIME]);
    chatApiMock.listCredentials.mockResolvedValue([]);
    chatApiMock.listResources.mockResolvedValue([SKILL_RESOURCE]);
    chatApiMock.getRole.mockResolvedValue(BASE_ROLE);
    chatApiMock.resolveRole.mockResolvedValue({
      role: { roleId: BASE_ROLE.roleId, revision: BASE_ROLE.revision },
      scopeId: BASE_ROLE.roleId,
      runtimeConfig: CODEX_CONFIG,
      runtime: CODEX_RUNTIME
    });

    window.history.replaceState({}, '', `/chats/${CHAT_ID_1}`);

    render(<App />);

    const workspaceToggle =
      screen.queryByRole('button', { name: '工作区文件' }) ??
      (await screen.findByRole('button', { name: '打开工作区文件面板' }));
    await user.click(workspaceToggle);
    const drawer = await screen.findByRole('complementary', { name: '工作区文件与 Git 变更' });

    expect(within(drawer).getByRole('tab', { name: '文件' })).toBeVisible();
    expect(within(drawer).getByRole('tab', { name: /Git 变更/ })).toBeVisible();
    expect(within(drawer).getByRole('tab', { name: '变更对比' })).toBeVisible();
    expect(within(drawer).queryByRole('tab', { name: '终端' })).toBeNull();
    expect(within(drawer).queryByText('项目终端')).toBeNull();
    expect(
      within(drawer).queryByRole('button', { name: '切换右侧面板分屏模式' })
    ).toBeNull();
    expect(
      within(drawer).queryByRole('separator', { name: '调整右侧终端分屏高度' })
    ).toBeNull();

    await user.click(within(drawer).getByRole('tab', { name: /Git 变更/ }));
    expect(within(drawer).getByRole('tab', { name: /Git 变更/ })).toHaveAttribute(
      'aria-selected',
      'true'
    );

    await user.click(within(drawer).getByRole('button', { name: '收起工作区面板' }));
    expect(
      screen.queryByRole('complementary', { name: '工作区文件与 Git 变更' })
    ).not.toBeInTheDocument();
  });

  it('renders hairline WorkLog steps collapsed and expanded with accessible states', async () => {
    const user = userEvent.setup();
    const tool: TraceTool = {
      key: 'k1',
      executionId: 'exec-1',
      toolCallId: 'tc-1',
      assistantMessageId: null,
      identity: 'exact',
      name: 'read_file',
      status: 'completed',
      ok: true,
      input: {
        state: 'available',
        format: 'json',
        text: '{"path":"apps/web/src/App.tsx"}',
        reason: null
      },
      output: { state: 'available', format: 'text', text: 'ok', reason: null },
      error: { state: 'missing', format: 'text', text: null, reason: null },
      fragments: [],
      firstSequence: 1,
      lastSequence: 2,
      startMissing: false,
      resultMissing: false
    };
    const trace: ExecutionTrace = {
      executionId: 'exec-1',
      items: [{ kind: 'tool', tool }],
      events: [],
      tools: [tool],
      usage: null,
      terminalOutcome: null,
      hasGap: false,
      hasUnknown: false,
      recordCount: 1
    };

    render(
      <TurnActivityTimeline
        trace={trace}
        reasoning="先确认入口组件。"
        isRunning={false}
        hasReplyText
      />
    );

    const trigger = screen.getByRole('button', { name: /已思考 · 执行了 1 个步骤/ });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('apps/web/src/App.tsx')).toBeVisible();
  });
});

describe('WBX-2 R2 blocker closures (WBX2-R1-01..05, U1, U2)', () => {
  it('WBX2-R1-01: binds activeSkill to ChatDraftRecord & PendingSubmission so checkPending clears orphan chip and late ACKs never clobber newly switched chips', async () => {
    const user = userEvent.setup();
    const skillTddResource: ResourceSummary = {
      ...SKILL_RESOURCE,
      resourceId: 'skill-tdd',
      name: 'TDD Discipline',
      description: '测试驱动'
    };
    const twoSkillRole: RoleSummary = {
      ...BASE_ROLE,
      revision: 5,
      resources: [
        { resourceId: SKILL_RESOURCE.resourceId, revision: 2 },
        { resourceId: skillTddResource.resourceId, revision: 1 }
      ]
    };
    const chat = makeChat({ roleId: twoSkillRole.roleId });
    setupDefaultChatMocks(chat);
    chatApiMock.getResource.mockImplementation(async (id: string) =>
      id === 'skill-tdd' ? skillTddResource : SKILL_RESOURCE
    );
    chatApiMock.getSkillPackage.mockImplementation(async (id: string) => ({
      manifest: {
        format: 'sidera-skill-v1',
        root: 'SKILL.md',
        files: [{ path: 'SKILL.md', size: 64, sha256: 'abc' }],
        totalBytes: 64,
        packageHash: `pkg-${id}`
      },
      files: [
        {
          path: 'SKILL.md',
          encoding: 'utf8',
          content:
            id === 'skill-tdd'
              ? '---\nname: tdd\ndescription: "测试驱动"\n---\n'
              : '---\nname: code-review\ndescription: "代码审查"\n---\n'
        }
      ]
    }));

    const { rerender } = render(
      <ChatWorkspace
        chat={chat}
        role={twoSkillRole}
        roles={[twoSkillRole]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={[SKILL_RESOURCE, skillTddResource]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    // Wait for mounted skills resolution, open / via keyboard, select /code-review, type prompt
    const textarea = screen.getByLabelText('给 核心工程师 发消息') as HTMLTextAreaElement;
    expect(screen.queryByRole('button', { name: '斜杠命令' })).toBeNull();
    await waitFor(() => {
      expect(chatApiMock.getSkillPackage).toHaveBeenCalled();
    });
    await user.type(textarea, '/');
    await waitFor(() => {
      expect(screen.getByRole('option', { name: /\/code-review/ })).toBeVisible();
    });
    await user.click(screen.getByRole('option', { name: /\/code-review/ }));
    expect(screen.getByRole('button', { name: '移除技能 code-review' })).toBeVisible();

    await user.type(textarea, '检查未决清除');

    // Part (a): unknown submission -> checkPending returns accepted -> clears BOTH draft text and activeSkill chip
    chatApiMock.submitInput.mockRejectedValueOnce(new ApiError(500, 'upstream_timeout', 'timeout'));
    fireEvent.keyDown(textarea, { key: 'Enter' });

    const checkBtn = await screen.findByRole('button', { name: '核对原提交' });
    const submittedId = (chatApiMock.submitInput.mock.calls[0]?.[1] as { inputId: string }).inputId;
    expect(loadChatDraft(CHAT_ID_1).activeSkill).toBe('code-review');

    chatApiMock.getInput.mockResolvedValueOnce({
      inputId: submittedId,
      chatId: CHAT_ID_1,
      kind: 'message',
      text: '[Skill: code-review] 检查未决清除',
      status: 'accepted',
      queueOrder: 1,
      revision: 1,
      createdAt: '2026-12-05T00:02:00.000Z',
      updatedAt: '2026-12-05T00:02:00.000Z'
    });
    await user.click(checkBtn);

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '移除技能 code-review' })).toBeNull();
      expect(textarea.value).toBe('');
      expect(loadChatDraft(CHAT_ID_1).activeSkill).toBeUndefined();
    });

    // Part (b): Select /code-review, send fails -> unknown -> user switches chip to /tdd -> checkPending accepts old inputId -> /tdd chip preserved!
    await user.type(textarea, '/');
    await user.click(screen.getByRole('option', { name: /\/code-review/ }));
    await user.type(textarea, '旧世代草稿');
    chatApiMock.submitInput.mockRejectedValueOnce(new ApiError(500, 'network_glitch', 'glitch'));
    fireEvent.keyDown(textarea, { key: 'Enter' });

    const checkBtn2 = await screen.findByRole('button', { name: '核对原提交' });
    const secondId = (chatApiMock.submitInput.mock.calls[1]?.[1] as { inputId: string }).inputId;

    // Switch pill to /tdd while previous submission is pending verification
    await user.click(screen.getByRole('button', { name: '移除技能 code-review' }));
    await user.clear(textarea);
    await user.type(textarea, '/');
    await user.click(screen.getByRole('option', { name: /\/tdd/ }));
    await user.type(textarea, '新世代草稿');
    expect(screen.getByRole('button', { name: '移除技能 tdd' })).toBeVisible();
    expect(loadChatDraft(CHAT_ID_1).activeSkill).toBe('tdd');

    chatApiMock.getInput.mockResolvedValueOnce({
      inputId: secondId,
      chatId: CHAT_ID_1,
      kind: 'message',
      text: '[Skill: code-review] 旧世代草稿',
      status: 'accepted',
      queueOrder: 2,
      revision: 1,
      createdAt: '2026-12-05T00:03:00.000Z',
      updatedAt: '2026-12-05T00:03:00.000Z'
    });
    await user.click(checkBtn2);

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '核对原提交' })).toBeNull();
    });
    // Newer skill generation & draft text MUST remain intact!
    expect(textarea.value).toBe('新世代草稿');
    expect(screen.getByRole('button', { name: '移除技能 tdd' })).toBeVisible();
    expect(loadChatDraft(CHAT_ID_1).activeSkill).toBe('tdd');

    // Keep rerender unused check happy
    rerender(
      <ChatWorkspace
        chat={chat}
        role={twoSkillRole}
        roles={[twoSkillRole]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={[SKILL_RESOURCE, skillTddResource]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );
  });

  it('WBX2-R1-02 & U1: stops @ tree retry loop on error and isolates delayed @ tree responses across chat and directory switches', async () => {
    const chat1 = makeChat({ chatId: CHAT_ID_1, directory: '/repo/one' });
    const chat2 = makeChat({ chatId: CHAT_ID_2, directory: '/repo/two' });
    setupDefaultChatMocks(chat1);
    chatApiMock.getChatWorkspaceTree.mockRejectedValue(new Error('Tree RPC offline'));

    const { rerender } = render(
      <ChatWorkspace
        chat={chat1}
        role={BASE_ROLE}
        roles={[BASE_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={[SKILL_RESOURCE]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    const textarea = screen.getByLabelText('给 核心工程师 发消息') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '@app', selectionStart: 4, selectionEnd: 4 } });

    await waitFor(() => {
      expect(chatApiMock.getChatWorkspaceTree).toHaveBeenCalledTimes(1);
    });
    // Wait briefly and verify NO retry storm on continued typing in the same context
    fireEvent.change(textarea, { target: { value: '@app.tsx', selectionStart: 8, selectionEnd: 8 } });
    await new Promise((r) => setTimeout(r, 40));
    expect(chatApiMock.getChatWorkspaceTree).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.notice.notice-error')).toBeNull();

    // U1: Late @ crawl from pre-/cd directory OR previous chat must NEVER leak into post-/cd dir or chat2
    fireEvent.change(textarea, { target: { value: '', selectionStart: 0, selectionEnd: 0 } });
    const dirOneUpdated = { ...chat1, directory: '/repo/one-b' };
    setupDefaultChatMocks(dirOneUpdated);
    let resolveDir1B!: (result: ChatWorkspaceTreeResult) => void;
    chatApiMock.getChatWorkspaceTree.mockImplementationOnce(
      () =>
        new Promise<ChatWorkspaceTreeResult>((resolve) => {
          resolveDir1B = resolve;
        })
    );
    rerender(
      <ChatWorkspace
        chat={dirOneUpdated}
        role={BASE_ROLE}
        roles={[BASE_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={[SKILL_RESOURCE]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );
    const boxDir1 = screen.getByLabelText('给 核心工程师 发消息') as HTMLTextAreaElement;
    fireEvent.change(boxDir1, { target: { value: '@secret', selectionStart: 7, selectionEnd: 7 } });
    await waitFor(() => expect(resolveDir1B).toBeDefined());

    // Post-/cd directory switch within the SAME chatId while dirOneUpdated crawl is still pending
    const dirOneCd = { ...chat1, directory: '/repo/one-c' };
    setupDefaultChatMocks(dirOneCd);
    let resolveDir1C!: (result: ChatWorkspaceTreeResult) => void;
    chatApiMock.getChatWorkspaceTree.mockImplementationOnce(
      () =>
        new Promise<ChatWorkspaceTreeResult>((resolve) => {
          resolveDir1C = resolve;
        })
    );
    rerender(
      <ChatWorkspace
        chat={dirOneCd}
        role={BASE_ROLE}
        roles={[BASE_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={[SKILL_RESOURCE]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );
    await waitFor(() => expect(resolveDir1C).toBeDefined());
    // Stale pre-/cd response resolves after switching to /repo/one-c -> must be dropped
    resolveDir1B(
      makeTreeResult(
        '',
        [
          {
            name: 'pre-cd-secret.ts',
            path: 'pre-cd-secret.ts',
            kind: 'file',
            sizeBytes: 120,
            expandable: false,
            ignoredOrHeavy: false,
            referenceable: true
          }
        ],
        CHAT_ID_1
      )
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('option', { name: /pre-cd-secret\.ts/ })).toBeNull();

    // Switch to chat2 while dirOneCd crawl is still pending
    setupDefaultChatMocks(chat2);
    chatApiMock.getChatWorkspace.mockResolvedValueOnce(
      makeWorkspaceSummary({ chatId: CHAT_ID_2, workspaceDirectory: '/repo/two', git: null, isGitRepo: false })
    );
    chatApiMock.getChatWorkspaceTree.mockResolvedValueOnce(
      makeTreeResult(
        '',
        [
          {
            name: 'chat2-safe.ts',
            path: 'chat2-safe.ts',
            kind: 'file',
            sizeBytes: 120,
            expandable: false,
            ignoredOrHeavy: false,
            referenceable: true
          }
        ],
        CHAT_ID_2
      )
    );
    rerender(
      <ChatWorkspace
        chat={chat2}
        role={BASE_ROLE}
        roles={[BASE_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={[SKILL_RESOURCE]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    // Late resolution from previous chat carries stale chat1 entries -> must be dropped
    resolveDir1C(
      makeTreeResult(
        '',
        [
          {
            name: 'old-secret.ts',
            path: 'old-secret.ts',
            kind: 'file',
            sizeBytes: 120,
            expandable: false,
            ignoredOrHeavy: false,
            referenceable: true
          }
        ],
        CHAT_ID_1
      )
    );

    const boxChat2 = screen.getByLabelText('给 核心工程师 发消息') as HTMLTextAreaElement;
    fireEvent.change(boxChat2, { target: { value: '@', selectionStart: 1, selectionEnd: 1 } });
    await waitFor(() => {
      expect(screen.getByRole('option', { name: /chat2-safe\.ts/ })).toBeVisible();
    });
    expect(screen.queryByRole('option', { name: /old-secret\.ts/ })).toBeNull();
    expect(screen.queryByRole('option', { name: /pre-cd-secret\.ts/ })).toBeNull();
  });

  it('WBX2-R1-03: normalizes a legacy split-terminal preference to the tabbed workspace drawer', async () => {
    const user = userEvent.setup();
    const chat = makeChat();
    setupDefaultChatMocks(chat);
    chatApiMock.listChats.mockResolvedValue([chat]);
    chatApiMock.listRoles.mockResolvedValue([BASE_ROLE]);
    chatApiMock.listRuntimeConfigs.mockResolvedValue([CODEX_CONFIG]);
    chatApiMock.listRuntimesWithPreferences.mockResolvedValue({
      installations: [CODEX_RUNTIME],
      preferences: {}
    });
    chatApiMock.listRuntimes.mockResolvedValue([CODEX_RUNTIME]);
    chatApiMock.listCredentials.mockResolvedValue([]);
    chatApiMock.listResources.mockResolvedValue([SKILL_RESOURCE]);
    chatApiMock.getRole.mockResolvedValue(BASE_ROLE);
    chatApiMock.resolveRole.mockResolvedValue({
      role: { roleId: BASE_ROLE.roleId, revision: BASE_ROLE.revision },
      scopeId: BASE_ROLE.roleId,
      runtimeConfig: CODEX_CONFIG,
      runtime: CODEX_RUNTIME
    });
    localStorage.setItem(
      SIDERA_LAYOUT_PREFS_STORAGE_KEY,
      JSON.stringify({ rightPanelLayout: 'split-terminal', rightTerminalRatio: 0.42 })
    );
    window.history.replaceState({}, '', `/chats/${CHAT_ID_1}`);

    render(<App />);

    const workspaceToggle =
      screen.queryByRole('button', { name: '工作区文件' }) ??
      (await screen.findByRole('button', { name: '打开工作区文件面板' }));
    await user.click(workspaceToggle);
    const drawer = await screen.findByRole('complementary', { name: '工作区文件与 Git 变更' });
    expect(within(drawer).getByRole('tab', { name: '文件' })).toBeVisible();
    expect(within(drawer).queryByRole('region', { name: '项目终端抽屉' })).toBeNull();
    expect(
      within(drawer).queryByRole('separator', { name: '调整右侧终端分屏高度' })
    ).toBeNull();

    await user.click(within(drawer).getByRole('button', { name: '收起工作区面板' }));
    await user.click(
      screen.queryByRole('button', { name: '工作区文件' }) ??
        screen.getByRole('button', { name: '打开工作区文件面板' })
    );
    const reopenedDrawer = await screen.findByRole('complementary', {
      name: '工作区文件与 Git 变更'
    });
    expect(within(reopenedDrawer).getByRole('tab', { name: '文件' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(
      within(reopenedDrawer).queryByRole('region', { name: '项目终端抽屉' })
    ).toBeNull();
  });

  it('WBX2-R1-04: preserves legacy editId-less /cd draft when switching directory from topbar popover', async () => {
    const user = userEvent.setup();
    const legacyChat = makeChat({ chatId: CHAT_ID_LEGACY });
    setupDefaultChatMocks(legacyChat);
    sessionStorage.setItem(
      `sidera.chat-draft.v1:${CHAT_ID_LEGACY}`,
      JSON.stringify({
        text: '/cd /repo/other',
        revision: 1,
        projectRefs: [],
        attachments: []
      })
    );
    chatApiMock.submitInput.mockImplementation(
      async (id: string, body: { inputId: string; kind: 'message' | 'directory_command'; text: string }) => ({
        inputId: body.inputId,
        chatId: id,
        status: 'accepted',
        input: {
          inputId: body.inputId,
          chatId: id,
          kind: body.kind,
          text: body.text,
          status: 'accepted',
          queueOrder: 1,
          revision: 2,
          createdAt: '2026-12-05T00:05:00.000Z',
          updatedAt: '2026-12-05T00:05:00.000Z'
        }
      })
    );

    render(
      <ChatWorkspace
        chat={legacyChat}
        role={BASE_ROLE}
        roles={[BASE_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={[SKILL_RESOURCE]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    const textarea = screen.getByLabelText('给 核心工程师 发消息') as HTMLTextAreaElement;
    expect(textarea.value).toBe('/cd /repo/other');

    await user.click(screen.getByRole('button', { name: '切换工作区目录' }));
    const dialog = await screen.findByRole('dialog', { name: '选择工作区目录' });
    await user.click(within(dialog).getByRole('button', { name: /sideline-repo/ }));

    await waitFor(() => {
      expect(chatApiMock.setChatDirectory).toHaveBeenCalledWith(
        CHAT_ID_LEGACY,
        expect.objectContaining({ directory: '/repo/other' })
      );
      expect(chatApiMock.submitInput).not.toHaveBeenCalled();
      expect(screen.queryByRole('dialog', { name: '选择工作区目录' })).toBeNull();
    });
    // Legacy draft without editId MUST NOT be wiped!
    expect(textarea.value).toBe('/cd /repo/other');
  });

  it('WBX2-R1-05: restores focus to dir trigger when clicking non-interactive outside area from inside popover, without stealing focus from interactive targets', async () => {
    const user = userEvent.setup();
    const chat = makeChat();
    setupDefaultChatMocks(chat);

    render(
      <ChatWorkspace
        chat={chat}
        role={BASE_ROLE}
        roles={[BASE_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={[SKILL_RESOURCE]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    const dirTrigger = screen.getByRole('button', { name: '切换工作区目录' });
    await user.click(dirTrigger);
    await screen.findByRole('dialog', { name: '选择工作区目录' });

    const customInput = screen.getByLabelText('自定义工作区绝对路径');
    customInput.focus();
    expect(document.activeElement).toBe(customInput);

    // Click non-interactive blank container -> closes and restores focus to dirTrigger
    const nonInteractive = document.querySelector('.chat-notices') as HTMLElement;
    fireEvent(nonInteractive, new PointerEvent('pointerdown', { bubbles: true }));
    expect(screen.queryByRole('dialog', { name: '选择工作区目录' })).toBeNull();
    expect(document.activeElement).toBe(dirTrigger);

    // Open again, focus input, click another interactive button -> does NOT steal focus from that button
    await user.click(dirTrigger);
    await screen.findByRole('dialog', { name: '选择工作区目录' });
    screen.getByLabelText('自定义工作区绝对路径').focus();

    const filesTrigger =
      screen.queryByRole('button', { name: '工作区文件' }) ??
      screen.getByRole('button', { name: '打开工作区文件面板' });
    filesTrigger.focus();
    fireEvent(filesTrigger, new PointerEvent('pointerdown', { bubbles: true }));
    expect(screen.queryByRole('dialog', { name: '选择工作区目录' })).toBeNull();
    expect(document.activeElement).toBe(filesTrigger);
  });
});

describe('WBX-2 R3 final blocker closures (WBX2-R2-01, WBX2-R2-02)', () => {
  it('WBX2-R2-01: blocks persisted activeSkill submission before skill verification settles and safely prunes unavailable skills without losing draft text', async () => {
    const skillChat = makeChat({ chatId: CHAT_ID_R3_SKILL });
    setupDefaultChatMocks(skillChat);
    sessionStorage.setItem(
      `sidera.chat-draft.v1:${CHAT_ID_R3_SKILL}`,
      JSON.stringify({
        text: '请审查',
        activeSkill: 'code-review',
        revision: 1,
        projectRefs: [],
        attachments: []
      })
    );

    let resolveSkillPackage!: (pkg: {
      manifest: {
        format: string;
        root: string;
        files: Array<{ path: string; size: number; sha256: string }>;
        totalBytes: number;
        packageHash: string;
      };
      files: Array<{ path: string; encoding: string; content: string }>;
    }) => void;
    chatApiMock.getSkillPackage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSkillPackage = resolve;
        })
    );

    const { rerender } = render(
      <ChatWorkspace
        chat={skillChat}
        role={BASE_ROLE}
        roles={[BASE_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={[SKILL_RESOURCE]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    await waitFor(() => expect(resolveSkillPackage).toBeDefined());
    const textarea = screen.getByLabelText('给 核心工程师 发消息') as HTMLTextAreaElement;
    expect(textarea.value).toBe('请审查');
    expect(screen.getByRole('button', { name: '移除技能 code-review' })).toBeVisible();
    expect(screen.getByText('正在核验已选技能可用性…')).toBeVisible();

    // Send button disabled & Enter blocked while skill package verification is in-flight
    const sendBtn = screen.getByRole('button', { name: '发送消息' });
    expect(sendBtn).toBeDisabled();
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(chatApiMock.submitInput).not.toHaveBeenCalled();

    // Local command (/help) and manual chip removal are NOT blocked by pending skill verification,
    // wait first verify settlement when package resolves with renamed/unavailable skill!
    resolveSkillPackage({
      manifest: {
        format: 'sidera-skill-v1',
        root: 'SKILL.md',
        files: [{ path: 'SKILL.md', size: 64, sha256: 'def' }],
        totalBytes: 64,
        packageHash: 'pkg-renamed'
      },
      files: [
        {
          path: 'SKILL.md',
          encoding: 'utf8',
          content: '---\nname: other-renamed-skill\ndescription: "已改名"\n---\n'
        }
      ]
    });

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '移除技能 code-review' })).toBeNull();
      expect(loadChatDraft(CHAT_ID_R3_SKILL).activeSkill).toBeUndefined();
      expect(screen.getByText(/已移除不可用技能 \/code-review/)).toBeVisible();
    });
    expect(textarea.value).toBe('请审查');
    expect(chatApiMock.submitInput).not.toHaveBeenCalled();

    // Also verify runtime-without-skills still cleans up persisted activeSkill once runtime metadata resolves
    sessionStorage.setItem(
      `sidera.chat-draft.v1:${CHAT_ID_R3_NOSKILL}`,
      JSON.stringify({
        text: '保留正文无技能运行时',
        activeSkill: 'code-review',
        revision: 2,
        projectRefs: [],
        attachments: []
      })
    );
    const noSkillsRuntime: RuntimeInstallation = {
      ...CODEX_RUNTIME,
      capabilities: {
        ...CODEX_RUNTIME.capabilities,
        resources: { status: 'unsupported', reasonCode: 'not_supported' }
      }
    };
    const noSkillChat = makeChat({ chatId: CHAT_ID_R3_NOSKILL });
    setupDefaultChatMocks(noSkillChat);
    rerender(
      <ChatWorkspace
        key="no-skills-case"
        chat={noSkillChat}
        role={BASE_ROLE}
        roles={[BASE_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[noSkillsRuntime]}
        resources={[SKILL_RESOURCE]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '移除技能 code-review' })).toBeNull();
      expect(loadChatDraft(CHAT_ID_R3_NOSKILL).activeSkill).toBeUndefined();
    });
    expect((screen.getByLabelText('给 核心工程师 发消息') as HTMLTextAreaElement).value).toBe(
      '保留正文无技能运行时'
    );
    expect(chatApiMock.submitInput).not.toHaveBeenCalled();
  });

  it('WBX2-R2-02: keeps @ failure suppression across turn completion while explicit workspace refresh re-indexes an open @ menu', async () => {
    const runningChat = makeChat({
      chatId: CHAT_ID_R3_REFRESH,
      currentInputId: 'in-1',
      currentExecutionId: 'exec-1',
      currentExecutionState: 'running'
    });
    setupDefaultChatMocks(runningChat);
    chatApiMock.getChatWorkspaceTree.mockRejectedValueOnce(new ApiError(500, 'tree_down', 'tree failed'));

    const { rerender } = render(
      <ChatWorkspace
        chat={runningChat}
        role={BASE_ROLE}
        roles={[BASE_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={[SKILL_RESOURCE]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    const textarea = screen.getByLabelText('给 核心工程师 发消息') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '@app', selectionStart: 4, selectionEnd: 4 } });

    await waitFor(() => {
      expect(chatApiMock.getChatWorkspaceTree).toHaveBeenCalledTimes(1);
    });
    // Degraded open listbox shows Git changed file only, without tree-only file yet
    expect(screen.getByRole('listbox', { name: '工作区文件候选' })).toBeVisible();
    expect(screen.getByRole('option', { name: /App\.tsx/ })).toBeVisible();
    expect(screen.queryByRole('option', { name: /app-fresh-tree-only\.ts/ })).toBeNull();

    // Open Git tab in drawer so Refresh button is mounted without drawer file-tree crawling root
    fireEvent.click(screen.getByRole('button', { name: '变更对比' }));
    const drawer = await screen.findByRole('complementary', { name: '工作区文件与 Git 变更' });

    // Turn settles (running: true -> false): must refresh summary, MUST NOT reset/retry @ index
    const settledChat = makeChat({
      chatId: CHAT_ID_R3_REFRESH,
      currentInputId: 'in-1',
      currentExecutionId: 'exec-1',
      currentExecutionState: 'succeeded'
    });
    setupDefaultChatMocks(settledChat);
    chatApiMock.getChatWorkspaceTree.mockImplementation(async (id: string, relPath: string) => {
      if (relPath === '') {
        return makeTreeResult(
          '',
          [
            {
              name: 'app-fresh-tree-only.ts',
              path: 'app-fresh-tree-only.ts',
              kind: 'file',
              sizeBytes: 312,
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

    rerender(
      <ChatWorkspace
        chat={settledChat}
        role={BASE_ROLE}
        roles={[BASE_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={[SKILL_RESOURCE]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(chatApiMock.getChatWorkspaceTree).toHaveBeenCalledTimes(1);

    // Explicitly clicking Refresh while @app menu is open MUST immediately re-index and display tree-only file!
    expect(screen.getByRole('listbox', { name: '工作区文件候选' })).toBeVisible();
    fireEvent.click(within(drawer).getByRole('button', { name: '刷新工作区' }));

    await waitFor(() => {
      expect(chatApiMock.getChatWorkspaceTree).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('option', { name: /app-fresh-tree-only\.ts/ })).toBeVisible();
    });
  });
});

describe('WBX-2 Post-R3 single-point closure (WBX2-R3-01)', () => {
  it('WBX2-R3-01: disables "作为普通消息发送" and blocks submitOrdinary while persisted activeSkill verification is pending, then enables after verification succeeds', async () => {
    const ordinaryChat = makeChat({ chatId: CHAT_ID_R3_ORDINARY });
    setupDefaultChatMocks(ordinaryChat);
    sessionStorage.setItem(
      `sidera.chat-draft.v1:${CHAT_ID_R3_ORDINARY}`,
      JSON.stringify({
        text: '/unknowncmd',
        activeSkill: 'code-review',
        revision: 1,
        projectRefs: [],
        attachments: []
      })
    );

    let resolveSkillPackage!: (pkg: {
      manifest: {
        format: string;
        root: string;
        files: Array<{ path: string; size: number; sha256: string }>;
        totalBytes: number;
        packageHash: string;
      };
      files: Array<{ path: string; encoding: string; content: string }>;
    }) => void;
    chatApiMock.getSkillPackage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSkillPackage = resolve;
        })
    );

    render(
      <ChatWorkspace
        chat={ordinaryChat}
        role={BASE_ROLE}
        roles={[BASE_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={[SKILL_RESOURCE]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    await waitFor(() => expect(resolveSkillPackage).toBeDefined());
    const textarea = screen.getByLabelText('给 核心工程师 发消息') as HTMLTextAreaElement;
    expect(textarea.value).toBe('/unknowncmd');
    expect(screen.getByRole('button', { name: '移除技能 code-review' })).toBeVisible();

    // Ordinary send button for unknown '/' command MUST stay disabled while skillBlocked
    const ordinaryBtn = screen.getByRole('button', { name: '作为普通消息发送' });
    expect(ordinaryBtn).toBeDisabled();
    fireEvent.click(ordinaryBtn);
    expect(chatApiMock.submitInput).not.toHaveBeenCalled();
    expect(textarea.value).toBe('/unknowncmd');
    expect(screen.getByRole('button', { name: '移除技能 code-review' })).toBeVisible();
    expect(loadChatDraft(CHAT_ID_R3_ORDINARY).activeSkill).toBe('code-review');

    // Once mounted skill verification completes cleanly, ordinary fallback becomes enabled again
    resolveSkillPackage({
      manifest: {
        format: 'sidera-skill-v1',
        root: 'SKILL.md',
        files: [{ path: 'SKILL.md', size: 64, sha256: 'abc' }],
        totalBytes: 64,
        packageHash: 'pkg-wbx2'
      },
      files: [
        {
          path: 'SKILL.md',
          encoding: 'utf8',
          content: '---\nname: code-review\ndescription: "只读代码与规范审查"\n---\n'
        }
      ]
    });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '作为普通消息发送' })).toBeEnabled();
    });
    expect(chatApiMock.submitInput).not.toHaveBeenCalled();
  });
});
