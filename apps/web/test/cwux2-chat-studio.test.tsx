// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { summarizeTurnActivity } from '../src/features/chat/activitySummary.js';
import {
  appendWorkspacePathToDraft,
  buildSlashCommandItems,
  extractSlashMenuQuery,
  filterSlashCommands,
  type MountedSkillOption
} from '../src/features/chat/slashCommands.js';
import type { ExecutionTrace, TracePreview, TraceTool } from '../src/features/chat/trace.js';
import type {
  ChatProjectRef,
  ChatRecord,
  ChatSummary,
  ChatWorkspaceSummary,
  ChatWorkspaceTreeResult,
  ResourceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from '../src/features/chat/types.js';

const chatApiMock = vi.hoisted(() => ({
  getChat: vi.fn(),
  listInputs: vi.fn(),
  getRecords: vi.fn(),
  getProjectContext: vi.fn(),
  getDirectorySuggestions: vi.fn(),
  getExecution: vi.fn(),
  getChatWorkspace: vi.fn(),
  getChatWorkspaceTree: vi.fn(),
  runLocalCommand: vi.fn(),
  submitInput: vi.fn(),
  listInteractiveTerminals: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      getChat: chatApiMock.getChat,
      listInputs: chatApiMock.listInputs,
      getRecords: chatApiMock.getRecords,
      getProjectContext: chatApiMock.getProjectContext,
      getDirectorySuggestions: chatApiMock.getDirectorySuggestions,
      getExecution: chatApiMock.getExecution,
      getChatWorkspace: chatApiMock.getChatWorkspace,
      getChatWorkspaceTree: chatApiMock.getChatWorkspaceTree,
      runLocalCommand: chatApiMock.runLocalCommand,
      submitInput: chatApiMock.submitInput,
      listInteractiveTerminals: chatApiMock.listInteractiveTerminals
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

const { TurnActivityTimeline } = await import('../src/features/chat/TurnActivityTimeline.js');
const { ChatComposer } = await import('../src/features/chat/ChatComposer.js');
const { ChatWorkspace } = await import('../src/features/chat/ChatWorkspace.js');

function preview(
  text: string | null,
  state: TracePreview['state'] = text === null ? 'missing' : 'available',
  format: TracePreview['format'] = 'text',
  reason: string | null = null
): TracePreview {
  return { state, format, text, reason };
}

function makeTool(overrides: Partial<TraceTool> & { readonly key: string; readonly name: string }): TraceTool {
  return {
    executionId: 'exec-1',
    toolCallId: overrides.key,
    assistantMessageId: 'msg-1',
    identity: 'exact',
    status: 'completed',
    ok: true,
    input: preview(null, 'missing'),
    output: preview('ok', 'available'),
    error: preview(null, 'missing'),
    fragments: [],
    firstSequence: 1,
    lastSequence: 2,
    startMissing: false,
    resultMissing: false,
    ...overrides
  };
}

function makeTrace(tools: readonly TraceTool[]): ExecutionTrace {
  return {
    executionId: 'exec-1',
    items: tools.map((tool) => ({ kind: 'tool' as const, tool })),
    events: [],
    tools,
    usage: null,
    terminalOutcome: null,
    hasGap: false,
    hasUnknown: tools.some((t) => t.status === 'unknown'),
    recordCount: tools.length
  };
}

const VALID_UUID_1 = '11111111-1111-4111-8111-111111111111';
const VALID_UUID_2 = '22222222-2222-4222-8222-222222222222';

const BASE_ROLE: RoleSummary = {
  roleId: 'role-1',
  name: '前端工程师',
  description: 'Frontend specialist',
  instructions: '',
  revision: 3,
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:00.000Z',
  archived: false,
  runtimeConfigId: 'rc-codex',
  resources: [
    { resourceId: 'skill-review', revision: 1 },
    { resourceId: 'skill-archived', revision: 1 },
    { resourceId: 'mcp-1', revision: 1 }
  ],
  missing: [],
  runnable: true
};

const CODEX_CONFIG: RuntimeConfigSummary = {
  runtimeConfigId: 'rc-codex',
  name: 'Codex Default',
  description: '',
  runtimeId: 'rt-codex',
  revision: 1,
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:00.000Z',
  archived: false,
  authSource: 'native_current',
  credentialIds: [],
  missing: [],
  runnable: true
};

const AGY_CONFIG: RuntimeConfigSummary = {
  ...CODEX_CONFIG,
  runtimeConfigId: 'rc-agy',
  runtimeId: 'rt-agy'
};

const CODEX_RUNTIME: RuntimeInstallation = {
  runtimeId: 'rt-codex',
  kind: 'codex',
  executablePath: '/usr/local/bin/codex',
  version: '0.50.0',
  capabilities: {
    resources: { status: 'supported' },
    execution: { status: 'supported' }
  },
  registeredAt: '2026-12-05T00:00:00.000Z'
};

const AGY_RUNTIME: RuntimeInstallation = {
  runtimeId: 'rt-agy',
  kind: 'antigravity',
  executablePath: '/usr/local/bin/agy',
  version: '2.0.0',
  capabilities: {
    resources: {
      status: 'supported',
      constraints: { mcpServerCredentialsRefused: true }
    },
    execution: { status: 'supported' }
  },
  registeredAt: '2026-12-05T00:00:00.000Z'
};

const RESOURCES_FIXTURE: readonly ResourceSummary[] = [
  {
    resourceId: 'skill-review',
    kind: 'skill',
    name: 'code-review',
    description: '独立只读代码与 spec 审查',
    revision: 1,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
    archived: false,
    configuration: {},
    missing: [],
    runnable: true
  },
  {
    resourceId: 'skill-archived',
    kind: 'skill',
    name: 'old-archived-skill',
    description: '已归档技能',
    revision: 1,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
    archived: true,
    configuration: {},
    missing: [],
    runnable: false
  },
  {
    resourceId: 'mcp-1',
    kind: 'mcp',
    name: 'github-mcp',
    description: 'MCP server',
    revision: 1,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
    archived: false,
    configuration: {},
    missing: [],
    runnable: true
  }
];

function makeChat(overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    chatId: VALID_UUID_1,
    roleId: BASE_ROLE.roleId,
    title: 'CWUX-2 Worktree 对话',
    directory: '/repo/.herdr/worktrees/feat-cwux2',
    status: 'active',
    queuePaused: false,
    settings: {},
    revision: 1,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
    ...overrides
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  vi.stubGlobal('EventSource', FakeEventSource);
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn()
  });
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: vi.fn().mockResolvedValue(undefined)
    }
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('CWUX-2 pure activitySummary & TurnActivityTimeline', () => {
  it('classifies heterogeneous runtime tools accurately, including truncated JSON inputs, and computes running/settled summaries', () => {
    const tools: readonly TraceTool[] = [
      makeTool({
        key: 't1',
        name: 'read_file',
        input: preview('{"Path":"/repo/apps/web/src/App.tsx"}', 'available', 'json')
      }),
      makeTool({
        key: 't2',
        name: 'view_file',
        input: preview('{"file_path":"/repo/src/main.ts","extra":"…[truncated]', 'truncated', 'json')
      }),
      makeTool({
        key: 't3',
        name: 'apply_patch',
        input: preview('{"file_path":"/repo/src/ChatWorkspace.tsx"}', 'available', 'json')
      }),
      makeTool({
        key: 't4',
        name: 'grep_search',
        input: preview('{"Query":"TurnActivityTimeline"}', 'available', 'json')
      }),
      makeTool({
        key: 't5',
        name: 'run_command',
        input: preview('{"CommandLine":"npm test -- cwux2\necho done"}', 'available', 'json')
      }),
      makeTool({
        key: 't6',
        name: 'workbench_skills__code-review',
        input: preview('{}', 'available', 'json')
      }),
      makeTool({
        key: 't7',
        name: 'mcp__github__list_prs',
        input: preview('{}', 'available', 'json')
      }),
      makeTool({
        key: 't8',
        name: 'read_url_content',
        input: preview('{"Url":"https://docs.example.com/guide"}', 'available', 'json')
      }),
      makeTool({
        key: 't9',
        name: 'invoke_subagent',
        input: preview('{"skill":"research"}', 'available', 'json'),
        status: 'failed',
        ok: false
      }),
      makeTool({
        key: 't10',
        name: 'custom_widget',
        input: preview('raw-text', 'available', 'text'),
        status: 'in_progress',
        ok: null
      })
    ];

    const runningSummary = summarizeTurnActivity({
      tools,
      reasoning: '先检查架构再改前端代码',
      isRunning: true,
      hasReplyText: false
    });

    expect(runningSummary.hasActivity).toBe(true);
    expect(runningSummary.hasReasoning).toBe(true);
    expect(runningSummary.steps.map((s) => [s.category, s.headline])).toEqual([
      ['read', '读取 App.tsx'],
      ['read', '读取 main.ts'],
      ['edit', '编辑 ChatWorkspace.tsx'],
      ['search', '搜索 TurnActivityTimeline'],
      ['command', '运行 npm test -- cwux2'],
      ['skill', '调用技能 code-review'],
      ['mcp', '调用 MCP github/list_prs'],
      ['web', '检索网页 docs.example.com'],
      ['subagent', '委派子任务'],
      ['other', '调用 custom_widget']
    ]);
    expect(runningSummary.completedCount).toBe(8);
    expect(runningSummary.failedCount).toBe(1);
    expect(runningSummary.inProgressCount).toBe(1);
    expect(runningSummary.activeHeadline).toBe('正在调用 custom_widget…');

    const thinkingOnlyRunning = summarizeTurnActivity({
      tools: [],
      reasoning: '思考中',
      isRunning: true,
      hasReplyText: false
    });
    expect(thinkingOnlyRunning.activeHeadline).toBe('正在思考…');

    const settled = summarizeTurnActivity({
      tools: tools.slice(0, 5),
      reasoning: '分析完成',
      isRunning: false,
      hasReplyText: true
    });
    expect(settled.activeHeadline).toBeNull();
    expect(settled.settledSummaryLabel).toBe(
      '已思考 · 执行了 5 个步骤（读取 2 · 编辑 1 · 搜索 1 · 命令 1）'
    );

    const codexNativeSummary = summarizeTurnActivity({
      tools: [
        makeTool({
          key: 'c1',
          name: 'commandExecution',
          input: preview("/bin/zsh -lc 'cat notes/token.txt'", 'available', 'text')
        }),
        makeTool({
          key: 'c2',
          name: 'fileChange',
          input: preview('src/hello.ts', 'available', 'text')
        }),
        makeTool({
          key: 'c3',
          name: 'webSearch',
          input: preview('workbench git status', 'available', 'text')
        }),
        makeTool({
          key: 'c4',
          name: 'mcpToolCall',
          input: preview('github/list_issues', 'available', 'text')
        }),
        makeTool({
          key: 'c5',
          name: 'read_role_skill',
          input: preview('{"skillName":"cwux2-repo-audit"}', 'available', 'json')
        })
      ],
      reasoning: '',
      isRunning: false,
      hasReplyText: true
    });
    expect(codexNativeSummary.steps.map((s) => [s.category, s.headline])).toEqual([
      ['command', '运行 cat notes/token.txt'],
      ['edit', '编辑 hello.ts'],
      ['web', '检索网页 workbench git status'],
      ['mcp', '调用 MCP github/list_issues'],
      ['skill', '调用技能 cwux2-repo-audit']
    ]);
    expect(codexNativeSummary.settledSummaryLabel).toBe(
      '执行了 5 个步骤（编辑 1 · 命令 1 · 技能 1 · MCP 1 · 网页 1）'
    );
  });

  it('renders accessible two-state timeline, exposes failed/unknown badges prominently, and preserves 5-state previews + copy', async () => {
    const user = userEvent.setup();
    const tools: readonly TraceTool[] = [
      makeTool({
        key: 'step-ok',
        name: 'read_file',
        input: preview('{"path":"src/index.ts"}', 'available', 'json'),
        output: preview('const x = 1;…[truncated]', 'truncated', 'text')
      }),
      makeTool({
        key: 'step-fail',
        name: 'bash',
        status: 'failed',
        ok: false,
        input: preview('{"command":"npm test"}', 'available', 'json'),
        output: preview(null, 'omitted', 'text', 'content_limit_exceeded'),
        error: preview('Test suite failed with exit code 1', 'available', 'text')
      }),
      makeTool({
        key: 'step-unk',
        name: 'custom_probe',
        status: 'unknown',
        ok: null,
        input: preview(null, 'redacted', 'text'),
        output: preview(null, 'missing', 'text'),
        resultMissing: true
      })
    ];

    const runningTools: readonly TraceTool[] = [
      ...tools,
      makeTool({
        key: 'step-running',
        name: 'bash',
        status: 'in_progress',
        ok: null,
        input: preview('{"command":"npm test -- --watch=false"}', 'available', 'json'),
        output: preview(null, 'missing')
      })
    ];

    const { rerender } = render(
      <TurnActivityTimeline
        trace={makeTrace(runningTools)}
        reasoning="分析步骤并运行测试"
        isRunning={true}
        hasReplyText={false}
      />
    );

    const liveTrigger = screen.getByRole('button', { expanded: false });
    expect(liveTrigger).toHaveTextContent('正在运行 npm test -- --watch=false…');
    expect(liveTrigger).toHaveTextContent('1/4 步');
    expect(liveTrigger).toHaveTextContent('含 1 项失败');
    expect(liveTrigger).toHaveTextContent('含 1 项状态未知');

    rerender(
      <TurnActivityTimeline
        trace={makeTrace(tools)}
        reasoning="分析步骤并运行测试"
        isRunning={false}
        hasReplyText={true}
      />
    );

    const settledTrigger = screen.getByRole('button', { expanded: false });
    expect(settledTrigger).toHaveTextContent('已思考 · 执行了 3 个步骤（读取 1 · 命令 1 · 工具 1）');
    expect(settledTrigger).toHaveTextContent('含 1 项失败');
    expect(settledTrigger).toHaveTextContent('含 1 项状态未知');
    // Default collapsed: no buttons nested inside trigger
    expect(within(settledTrigger).queryByRole('button')).toBeNull();
    expect(screen.queryByText('分析步骤并运行测试')).toBeNull();

    // Expand outer timeline
    await user.click(settledTrigger);
    expect(settledTrigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('分析步骤并运行测试')).toBeVisible();

    const failStepToggle = screen.getByRole('button', { name: /运行 npm test/ });
    await user.click(failStepToggle);
    expect(screen.getByText('已省略')).toBeVisible();
    expect(screen.getByText('内容已省略（超出展示限制）')).toBeVisible();
    expect(screen.getByText('Test suite failed with exit code 1')).toBeVisible();

    // Copy error preview
    const writeTextSpy = vi.spyOn(navigator.clipboard, 'writeText');
    const copyButtons = screen.getAllByRole('button', { name: /复制代码/ });
    await user.click(copyButtons[copyButtons.length - 1]!);
    expect(writeTextSpy).toHaveBeenCalledWith(
      'Test suite failed with exit code 1'
    );
  });
});

describe('CWUX-2 slashCommands & ChatComposer integration', () => {
  function StatefulComposer({
    mountedSkills = [
      {
        resourceId: 'skill-1',
        name: 'code-review',
        description: '审查当前工作区变更'
      }
    ],
    initialValue = '',
    onSend = vi.fn().mockResolvedValue(undefined),
    onSendOrdinary = vi.fn().mockResolvedValue(undefined),
    onOpenSettings = vi.fn(),
    onStartNewChat = vi.fn(),
    directorySuggestionsState = 'ready' as const,
    directorySuggestions = [{ path: '/approved/root', label: 'root' }]
  }: {
    readonly mountedSkills?: readonly MountedSkillOption[];
    readonly initialValue?: string;
    readonly onSend?: (text: string, refs: readonly ChatProjectRef[]) => Promise<void>;
    readonly onSendOrdinary?: (text: string, refs: readonly ChatProjectRef[]) => Promise<void>;
    readonly onOpenSettings?: () => void;
    readonly onStartNewChat?: () => void;
    readonly directorySuggestionsState?: 'idle' | 'loading' | 'ready' | 'error';
    readonly directorySuggestions?: readonly { readonly path: string; readonly label: string }[];
  }) {
    const [val, setVal] = useState(initialValue);
    const [refs, setRefs] = useState<readonly ChatProjectRef[]>([]);
    return (
      <ChatComposer
        value={val}
        onChange={setVal}
        projectRefs={refs}
        onProjectRefsChange={setRefs}
        projectContext={{ chatId: VALID_UUID_1, authorized: true }}
        mountedSkills={mountedSkills}
        onOpenSettings={onOpenSettings}
        onStartNewChat={onStartNewChat}
        directorySuggestions={directorySuggestions}
        directorySuggestionsState={directorySuggestionsState}
        directorySuggestionContext={`${VALID_UUID_1}\u0000`}
        draftUnsaved={false}
        attachments={[]}
        onFiles={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onCheckAttachment={vi.fn()}
        onRetryAttachment={vi.fn()}
        onSend={onSend}
        onSendOrdinary={onSendOrdinary}
        onStop={vi.fn().mockResolvedValue(undefined)}
        sending={false}
        stopping={false}
        running={false}
        disabled={false}
        error={null}
        blockedReason={null}
        roleName="代码助手"
      />
    );
  }

  it('extracts slash queries strictly outside /cd directory suggestions and formats workspace path insertion', () => {
    expect(extractSlashMenuQuery('/')).toBe('');
    expect(extractSlashMenuQuery('/sk')).toBe('sk');
    expect(extractSlashMenuQuery('/skill:code-review')).toBe('skill:code-review');
    expect(extractSlashMenuQuery('/cd')).toBeNull();
    expect(extractSlashMenuQuery('/cd /tmp')).toBeNull();
    expect(extractSlashMenuQuery('hello /world')).toBeNull();
    expect(extractSlashMenuQuery('/a\n/b')).toBeNull();

    const items = buildSlashCommandItems({
      hasSettings: true,
      hasNewChat: true,
      mountedSkills: [{ resourceId: 's1', name: 'tdd', description: 'Test-driven dev' }]
    });
    expect(filterSlashCommands(items, 'foo')).toEqual([]);
    expect(filterSlashCommands(items, 'skill:tdd').map((i) => i.label)).toEqual(['/skill:tdd']);
    expect(appendWorkspacePathToDraft('', 'src/App.tsx')).toBe('`src/App.tsx`');
    expect(appendWorkspacePathToDraft('请查看', 'src/App.tsx')).toBe('请查看 `src/App.tsx`');
  });

  it('opens slash menu, selects /skill:<name> & commands cleanly, hands off /cd to 授权目录根, keeps /foo & direct /help Enter intact, and blocks during IME composing', async () => {
    const user = userEvent.setup();
    const onSend = vi.fn().mockResolvedValue(undefined);
    const onOpenSettings = vi.fn();
    const onStartNewChat = vi.fn();

    render(
      <StatefulComposer
        onSend={onSend}
        onOpenSettings={onOpenSettings}
        onStartNewChat={onStartNewChat}
      />
    );

    const textarea = screen.getByLabelText('给 代码助手 发消息') as HTMLTextAreaElement;

    // 1. Footer '/ 命令' toggle opens menu with mounted skill
    await user.click(screen.getByRole('button', { name: '斜杠命令' }));
    const listbox = screen.getByRole('listbox', { name: '斜杠命令与技能' });
    expect(listbox).toBeVisible();
    expect(within(listbox).getByRole('option', { name: /\/skill:code-review/ })).toBeVisible();

    // 2. Typing '/foo' hides menu and keeps '作为普通消息发送'
    fireEvent.change(textarea, { target: { value: '/foo' } });
    expect(screen.queryByRole('listbox', { name: '斜杠命令与技能' })).toBeNull();
    expect(screen.getByRole('button', { name: '作为普通消息发送' })).toBeVisible();

    // 3. Default activeSlashIndex = -1 -> pressing Enter directly on '/help' submits immediately without menu interception
    fireEvent.change(textarea, { target: { value: '/help' } });
    expect(screen.getByRole('listbox', { name: '斜杠命令与技能' })).toBeVisible();
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('/help', []);
    onSend.mockClear();

    // 4. IME composition guards Enter and ArrowDown
    fireEvent.change(textarea, { target: { value: '/skill' } });
    expect(screen.getByRole('listbox', { name: '斜杠命令与技能' })).toBeVisible();
    fireEvent.compositionStart(textarea);
    fireEvent.keyDown(textarea, { key: 'ArrowDown', isComposing: true });
    fireEvent.keyDown(textarea, { key: 'Enter', keyCode: 229 });
    expect(textarea.value).toBe('/skill');
    fireEvent.compositionEnd(textarea);

    // 5. After composition ends, ArrowDown + Enter selects /skill:code-review and inserts non-slash natural language prefix
    fireEvent.keyDown(textarea, { key: 'ArrowDown' });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(textarea.value).toBe('请使用已挂载技能「code-review」处理：');

    // User adds instruction and sends normal message
    fireEvent.change(textarea, {
      target: { value: `${textarea.value}检查 App.tsx` }
    });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('请使用已挂载技能「code-review」处理：检查 App.tsx', []);

    // 6. Selecting /cd hands over to '授权目录根' listbox
    fireEvent.change(textarea, { target: { value: '/cd' } });
    expect(screen.queryByRole('listbox', { name: '斜杠命令与技能' })).toBeNull();
    expect(screen.getByRole('listbox', { name: '授权目录根' })).toBeVisible();

    // 7. Clicking /model opens settings dialog; /new triggers onStartNewChat
    fireEvent.change(textarea, { target: { value: '/mod' } });
    await user.click(screen.getByRole('option', { name: /\/model/ }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(textarea.value).toBe('');

    fireEvent.change(textarea, { target: { value: '/ne' } });
    await user.click(screen.getByRole('option', { name: /\/new/ }));
    expect(onStartNewChat).toHaveBeenCalledTimes(1);
  });
});

describe('CWUX-2 ChatWorkspace header badges, lazy ChatWorkspaceDrawer, runtime skills gate, and race safety', () => {
  function setupChatDataMocks(chat: ChatSummary, options: {
    readonly records?: readonly ChatRecord[];
  } = {}) {
    chatApiMock.getChat.mockResolvedValue(chat);
    chatApiMock.listInputs.mockResolvedValue([]);
    chatApiMock.getRecords.mockResolvedValue({
      records: options.records ?? [],
      nextAfterSequence: 0,
      hasMore: false
    });
    chatApiMock.getProjectContext.mockResolvedValue({
      chatId: chat.chatId,
      authorized: true
    });
    chatApiMock.getDirectorySuggestions.mockResolvedValue({
      chatId: chat.chatId,
      scope: 'authorized-roots',
      suggestions: []
    });
  }

  it('skips getChatWorkspace completely when chat has no directory and preserves legacy meta text', async () => {
    const noDirChat = makeChat({ directory: undefined });
    setupChatDataMocks(noDirChat);

    render(
      <ChatWorkspace
        chat={noDirChat}
        role={BASE_ROLE}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={RESOURCES_FIXTURE}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    expect(screen.getByText('当前目录：未关联项目目录')).toBeVisible();
    expect(chatApiMock.getChatWorkspace).not.toHaveBeenCalled();
    expect(chatApiMock.getChatWorkspaceTree).not.toHaveBeenCalled();
  });

  it('displays git branch/worktree/dirty pills, lazy-loads workspace tree on open, links 插入路径 & @ 引用, refreshes after turn settles, and respects runtime skill delivery capability', async () => {
    const user = userEvent.setup();
    const runningChat = makeChat({
      currentInputId: 'in-1',
      currentExecutionId: 'exec-1',
      currentExecutionState: 'running'
    });
    setupChatDataMocks(runningChat);

    const summaryClean: ChatWorkspaceSummary = {
      chatId: VALID_UUID_1,
      status: 'ready',
      workspaceDirectory: runningChat.directory!,
      directoryName: 'feat-cwux2',
      projectContextAuthorized: true,
      isGitRepo: true,
      git: {
        branch: 'feat/cwux-2',
        detached: false,
        headShortSha: 'b724d92a',
        ahead: 1,
        behind: 0,
        worktreeRoot: runningChat.directory!,
        repoRoot: '/repo',
        isWorktree: true,
        statusAvailable: true,
        dirtySummary: {
          modified: 1,
          added: 0,
          deleted: 0,
          renamed: 0,
          untracked: 1,
          conflicted: 0,
          total: 2
        },
        changedFiles: [
          { path: 'src/index.ts', status: 'modified', staged: false, unstaged: true },
          { path: 'notes.txt', status: 'untracked', staged: false, unstaged: false }
        ],
        changedFilesTruncated: false
      }
    };

    const summarySettled: ChatWorkspaceSummary = {
      ...summaryClean,
      git: {
        ...summaryClean.git!,
        dirtySummary: {
          modified: 2,
          added: 1,
          deleted: 0,
          renamed: 0,
          untracked: 1,
          conflicted: 0,
          total: 4
        }
      }
    };

    const rootTree: ChatWorkspaceTreeResult = {
      chatId: VALID_UUID_1,
      status: 'ready',
      relativePath: '',
      totalEntries: 3,
      truncated: false,
      entries: [
        {
          name: 'node_modules',
          path: 'node_modules',
          kind: 'directory',
          sizeBytes: null,
          expandable: true,
          ignoredOrHeavy: true,
          referenceable: false
        },
        {
          name: 'src',
          path: 'src',
          kind: 'directory',
          sizeBytes: null,
          expandable: true,
          ignoredOrHeavy: false,
          referenceable: false
        },
        {
          name: 'notes.txt',
          path: 'notes.txt',
          kind: 'file',
          sizeBytes: 120,
          expandable: false,
          ignoredOrHeavy: false,
          referenceable: true
        }
      ]
    };

    const srcTree: ChatWorkspaceTreeResult = {
      chatId: VALID_UUID_1,
      status: 'ready',
      relativePath: 'src',
      totalEntries: 1,
      truncated: false,
      entries: [
        {
          name: 'index.ts',
          path: 'src/index.ts',
          kind: 'file',
          sizeBytes: 512,
          expandable: false,
          ignoredOrHeavy: false,
          referenceable: true
        }
      ]
    };

    chatApiMock.getChatWorkspace
      .mockResolvedValueOnce(summaryClean)
      .mockResolvedValueOnce(summarySettled);
    chatApiMock.getChatWorkspaceTree.mockImplementation(
      async (_chatId: string, relPath: string) => (relPath === 'src' ? srcTree : rootTree)
    );

    const { rerender } = render(
      <ChatWorkspace
        chat={runningChat}
        role={BASE_ROLE}
        roles={[BASE_ROLE]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={RESOURCES_FIXTURE}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
        onStartNewChat={vi.fn()}
      />
    );

    expect(screen.getByText(`当前目录：${runningChat.directory}`)).toBeVisible();

    await waitFor(() => {
      expect(screen.getByText('feat/cwux-2')).toBeVisible();
      expect(screen.getByText('worktree')).toBeVisible();
      expect(screen.getByText('2 项变更')).toBeVisible();
    });
    // Zero tree fetch while drawer is closed
    expect(chatApiMock.getChatWorkspaceTree).not.toHaveBeenCalled();

    // Runtime gate: Codex supports skill -> /skill:code-review visible in slash menu
    await user.click(screen.getByRole('button', { name: '斜杠命令' }));
    expect(screen.getByRole('option', { name: /\/skill:code-review/ })).toBeVisible();
    expect(screen.queryByRole('option', { name: /\/skill:old-archived-skill/ })).toBeNull();
    fireEvent.change(screen.getByLabelText('给 前端工程师 发消息'), { target: { value: '' } });

    // Open workspace drawer -> triggers root tree fetch
    await user.click(screen.getByRole('button', { name: '工作区文件' }));
    const drawer = await screen.findByRole('complementary', { name: '工作区文件与 Git 变更' });
    await waitFor(() => {
      expect(within(drawer).getByText('src')).toBeVisible();
      expect(within(drawer).getByText('产物/依赖')).toBeVisible();
    });

    // Expand 'src' folder on demand
    await user.click(within(drawer).getByRole('button', { name: /src/ }));
    await waitFor(() => {
      expect(within(drawer).getByText('index.ts')).toBeVisible();
    });

    // Click '插入路径' & '@ 引用' on src/index.ts
    const indexRow = within(drawer).getByText('index.ts').closest('.workspace-tree__file-row') as HTMLElement;
    await user.click(within(indexRow).getByRole('button', { name: '插入路径' }));
    expect((screen.getByLabelText('给 前端工程师 发消息') as HTMLTextAreaElement).value).toBe('`src/index.ts`');

    await user.click(within(indexRow).getByRole('button', { name: '@ 引用' }));
    expect(screen.getByText('src/index.ts')).toBeVisible();
    expect(within(indexRow).getByRole('button', { name: '已引用' })).toBeDisabled();

    // Switch to 'Git 变更' tab
    await user.click(within(drawer).getByRole('tab', { name: /Git 变更/ }));
    expect(within(drawer).getByText('修改 1')).toBeVisible();
    expect(within(drawer).getByText('未跟踪 1')).toBeVisible();

    // Close drawer via Escape -> restores focus to trigger button
    fireEvent.keyDown(drawer, { key: 'Escape' });
    expect(screen.queryByRole('complementary', { name: '工作区文件与 Git 变更' })).toBeNull();

    // Turn completes (running: true -> false) -> automatically refreshes workspace summary
    const settledChat = makeChat({
      currentInputId: 'in-1',
      currentExecutionId: 'exec-1',
      currentExecutionState: 'succeeded'
    });
    chatApiMock.getChat.mockResolvedValue(settledChat);
    rerender(
      <ChatWorkspace
        chat={settledChat}
        role={{ ...BASE_ROLE, runtimeConfigId: 'rc-agy' }}
        roles={[BASE_ROLE]}
        configs={[CODEX_CONFIG, AGY_CONFIG]}
        runtimes={[CODEX_RUNTIME, AGY_RUNTIME]}
        resources={RESOURCES_FIXTURE}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
        onStartNewChat={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('4 项变更')).toBeVisible();
    });

    // Antigravity mcpCredentialsRefused=true suppresses mounted skills in slash menu
    await user.click(screen.getByRole('button', { name: '斜杠命令' }));
    expect(screen.queryByRole('option', { name: /\/skill:code-review/ })).toBeNull();
  });

  it('silently isolates workspace API failures from main notice bar, hides @ 引用 when unauthorized, and drops stale responses across chat switches', async () => {
    const user = userEvent.setup();
    const chatA = makeChat({ chatId: VALID_UUID_1, directory: '/repo/a' });
    const chatB = makeChat({ chatId: VALID_UUID_2, directory: '/repo/b' });
    setupChatDataMocks(chatA);

    let resolveChatA!: (value: ChatWorkspaceSummary) => void;
    const chatAPromise = new Promise<ChatWorkspaceSummary>((resolve) => {
      resolveChatA = resolve;
    });

    chatApiMock.getChatWorkspace
      .mockReturnValueOnce(chatAPromise)
      .mockRejectedValueOnce(new Error('Workspace backend offline'));

    const { rerender } = render(
      <ChatWorkspace
        chat={chatA}
        role={BASE_ROLE}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    // Switch immediately to chatB while chatA workspace fetch is still in flight
    setupChatDataMocks(chatB);
    rerender(
      <ChatWorkspace
        key={chatB.chatId}
        chat={chatB}
        role={BASE_ROLE}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    // Resolve stale chatA response with distinct branch -> must be discarded cleanly
    resolveChatA({
      chatId: VALID_UUID_1,
      status: 'ready',
      workspaceDirectory: '/repo/a',
      directoryName: 'a',
      projectContextAuthorized: true,
      isGitRepo: true,
      git: {
        branch: 'stale-branch-a',
        detached: false,
        headShortSha: 'aaaaaaaa',
        ahead: 0,
        behind: 0,
        worktreeRoot: '/repo/a',
        repoRoot: '/repo/a',
        isWorktree: false,
        statusAvailable: true,
        dirtySummary: { modified: 0, added: 0, deleted: 0, renamed: 0, untracked: 0, conflicted: 0, total: 0 },
        changedFiles: [],
        changedFilesTruncated: false
      }
    });

    await waitFor(() => {
      expect(chatApiMock.getChatWorkspace).toHaveBeenCalledTimes(2);
    });
    expect(screen.queryByText('stale-branch-a')).toBeNull();
    // Main error notice banner is NOT polluted by workspace error
    expect(screen.queryByText(/Workspace backend offline/)).toBeNull();

    // Opening drawer reveals local workspace error & retry button
    await user.click(screen.getByRole('button', { name: '工作区文件' }));
    const drawer = await screen.findByRole('complementary', { name: '工作区文件与 Git 变更' });
    expect(within(drawer).getByText(/Workspace backend offline/)).toBeVisible();

    // Retry loads unauthorized directory (no WORKBENCH_PROJECT_ROOT) -> hides '@ 引用', shows quiet note
    chatApiMock.getChatWorkspace.mockResolvedValueOnce({
      chatId: VALID_UUID_2,
      status: 'ready',
      workspaceDirectory: '/repo/b',
      directoryName: 'b',
      projectContextAuthorized: false,
      isGitRepo: false,
      git: null
    });
    chatApiMock.getChatWorkspaceTree.mockResolvedValueOnce({
      chatId: VALID_UUID_2,
      status: 'ready',
      relativePath: '',
      totalEntries: 1,
      truncated: false,
      entries: [
        {
          name: 'readme.md',
          path: 'readme.md',
          kind: 'file',
          sizeBytes: 42,
          expandable: false,
          ignoredOrHeavy: false,
          referenceable: false
        }
      ]
    });

    await user.click(within(drawer).getByRole('button', { name: '重试' }));
    await waitFor(() => {
      expect(within(drawer).getByText('readme.md')).toBeVisible();
    });
    expect(within(drawer).getByRole('button', { name: '插入路径' })).toBeVisible();
    expect(within(drawer).queryByRole('button', { name: /@ 引用/ })).toBeNull();
    expect(within(drawer).getByText(/可在启动服务时配置/)).toBeVisible();
    expect(within(drawer).getByText('WORKBENCH_PROJECT_ROOT')).toBeVisible();
  });
});
