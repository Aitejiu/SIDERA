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
  extractSkillFrontmatterMetadata,
  extractSlashMenuQuery,
  filterSlashCommands
} from '../src/features/chat/slashCommands.js';
import type { ExecutionTrace, TracePreview, TraceTool } from '../src/features/chat/trace.js';
import type {
  ChatInput,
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
  getResource: vi.fn(),
  getSkillPackage: vi.fn(),
  getChatWorkspace: vi.fn(),
  getChatWorkspaceTree: vi.fn(),
  runLocalCommand: vi.fn(),
  submitInput: vi.fn()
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
      getResource: chatApiMock.getResource,
      getSkillPackage: chatApiMock.getSkillPackage,
      getChatWorkspace: chatApiMock.getChatWorkspace,
      getChatWorkspaceTree: chatApiMock.getChatWorkspaceTree,
      runLocalCommand: chatApiMock.runLocalCommand,
      submitInput: chatApiMock.submitInput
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
    resources: {
      status: 'supported',
      constraints: { mcpTransports: ['http'] }
    },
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
      constraints: { mcpServerCredentialsRefused: true, mcpTransports: ['http'] }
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

function setViewportState(width: number, overlayMatches: boolean) {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width
  });
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('1119px') ? overlayMatches : false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn()
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  vi.stubGlobal('EventSource', FakeEventSource);
  setViewportState(1280, false);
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
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: 1024
  });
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
        name: 'sidera_skills__code-review',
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
      '思考并执行了 5 个步骤（读取 2 · 编辑 1 · 搜索 1 · 命令 1）'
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
    expect(settledTrigger).toHaveTextContent('思考并执行了 3 个步骤（读取 1 · 命令 1 · 工具 1）');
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
    expect(
      screen.getByText(
        (_text, element) =>
          element?.tagName === 'PRE' &&
          element.textContent === 'Test suite failed with exit code 1'
      )
    ).toBeVisible();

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
    expect(filterSlashCommands(items, 'skill:tdd').map((i) => i.label)).toEqual(['/tdd']);
    expect(appendWorkspacePathToDraft('', 'src/App.tsx')).toBe('`src/App.tsx`');
    expect(appendWorkspacePathToDraft('请查看', 'src/App.tsx')).toBe('请查看 `src/App.tsx`');
  });

  it('opens slash menu, selects /<skill> & commands cleanly, hands off /cd to 授权目录根, keeps /foo & direct /help Enter intact, and blocks during IME composing', async () => {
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

    // 1. No redundant '/ 命令' button in composer chrome; typing '/' opens menu with mounted skill
    expect(screen.queryByRole('button', { name: '斜杠命令' })).toBeNull();
    await user.type(textarea, '/');
    const listbox = screen.getByRole('listbox', { name: '斜杠命令与技能' });
    expect(listbox).toBeVisible();
    expect(within(listbox).getByRole('option', { name: /\/code-review/ })).toBeVisible();

    // 2. Typing '/foo' hides menu and keeps '作为普通消息发送'
    fireEvent.change(textarea, { target: { value: '/foo' } });
    expect(screen.queryByRole('listbox', { name: '斜杠命令与技能' })).toBeNull();
    expect(screen.getByRole('button', { name: '作为普通消息发送' })).toBeVisible();

    // 3. Default activeSlashIndex = 0 -> pressing Enter directly on '/help' activates option 0 (/help) and submits '/help'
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

    // 5. After composition ends, ArrowDown + Enter selects /code-review and mounts skill pill with clean textarea
    fireEvent.keyDown(textarea, { key: 'ArrowDown' });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(textarea.value).toBe('');
    expect(screen.getByRole('button', { name: '移除技能 code-review' })).toBeVisible();

    // User adds instruction and sends skill-prefixed message
    fireEvent.change(textarea, {
      target: { value: '检查 App.tsx' }
    });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('[Skill: code-review] 检查 App.tsx', []);
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '移除技能 code-review' })).toBeNull();
    });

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
    readonly inputs?: readonly ChatInput[];
    readonly records?: readonly ChatRecord[];
  } = {}) {
    chatApiMock.getChat.mockResolvedValue(chat);
    chatApiMock.listInputs.mockResolvedValue(options.inputs ?? []);
    chatApiMock.getRecords.mockResolvedValue({
      records: options.records ?? [],
      nextSequence: options.records?.at(-1)?.sequence ?? 0,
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
          { path: 'src/index.ts', status: 'modified', staged: false, unstaged: true, referenceable: true },
          { path: 'notes.txt', status: 'untracked', staged: false, unstaged: false, referenceable: true }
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
    chatApiMock.getResource.mockImplementation(async (resourceId: string) => {
      const found = RESOURCES_FIXTURE.find((item) => item.resourceId === resourceId);
      if (!found) throw new Error(`Missing resource ${resourceId}`);
      return found;
    });
    chatApiMock.getSkillPackage.mockResolvedValue({
      manifest: {
        format: 'sidera-skill-v1',
        root: 'SKILL.md',
        files: [{ path: 'SKILL.md', size: 80, sha256: 'abc' }],
        totalBytes: 80,
        packageHash: 'pkg-1'
      },
      files: [
        {
          path: 'SKILL.md',
          encoding: 'utf8',
          content: '---\nname: code-review\ndescription: "独立只读代码与 spec 审查"\n---\n\n# Review\n'
        }
      ]
    });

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
      expect(screen.getByText('🌿')).toBeVisible();
      expect(screen.getByText('2 项变更')).toBeVisible();
    });
    // Zero tree fetch while drawer is closed
    expect(chatApiMock.getChatWorkspaceTree).not.toHaveBeenCalled();

    // Runtime gate: Codex supports skill -> /code-review visible once pinned package resolves
    const textarea = screen.getByLabelText('给 前端工程师 发消息') as HTMLTextAreaElement;
    await user.type(textarea, '/');
    await waitFor(() => {
      expect(screen.getByRole('option', { name: /\/code-review/ })).toBeVisible();
    });
    expect(screen.queryByRole('option', { name: /\/old-archived-skill/ })).toBeNull();
    fireEvent.change(textarea, { target: { value: '' } });

    // Open workspace drawer -> triggers root tree fetch
    await user.click((screen.queryByRole('button', { name: '工作区文件' }) ?? screen.getByRole('button', { name: '打开工作区文件面板' })));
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

    // Click '插入路径' & '引用到输入框 (@)' via file row context menu on src/index.ts
    const indexRow = within(drawer).getByText('index.ts').closest('.workspace-tree__file-row') as HTMLElement;
    fireEvent.contextMenu(indexRow);
    await user.click(screen.getByRole('menuitem', { name: '插入路径' }));
    expect((screen.getByLabelText('给 前端工程师 发消息') as HTMLTextAreaElement).value).toBe('`src/index.ts`');

    fireEvent.contextMenu(indexRow);
    await user.click(screen.getByRole('menuitem', { name: '引用到输入框 (@)' }));
    expect(screen.getByText('src/index.ts')).toBeVisible();
    fireEvent.contextMenu(indexRow);
    expect(screen.getByRole('menuitem', { name: /引用到输入框 \(@\)/ })).toHaveAttribute(
      'aria-disabled',
      'true'
    );
    fireEvent.keyDown(document, { key: 'Escape' });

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
        roles={[{ ...BASE_ROLE, runtimeConfigId: 'rc-agy' }]}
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
    await user.type(textarea, '/');
    expect(screen.queryByRole('option', { name: /\/code-review/ })).toBeNull();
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
    await user.click((screen.queryByRole('button', { name: '工作区文件' }) ?? screen.getByRole('button', { name: '打开工作区文件面板' })));
    const drawer = await screen.findByRole('complementary', { name: '工作区文件与 Git 变更' });
    expect(within(drawer).getByText(/Workspace backend offline/)).toBeVisible();

    // Retry loads unauthorized directory (no SIDERA_PROJECT_ROOT) -> hides '@ 引用', shows quiet note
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
    const readmeRow = within(drawer).getByText('readme.md').closest('.workspace-tree__file-row') as HTMLElement;
    fireEvent.contextMenu(readmeRow);
    expect(screen.getByRole('menuitem', { name: '插入路径' })).toBeVisible();
    expect(screen.queryByRole('menuitem', { name: /引用到输入框 \(@\)/ })).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(within(drawer).getByText(/可在启动服务时配置/)).toBeVisible();
    expect(within(drawer).getByText('SIDERA_PROJECT_ROOT')).toBeVisible();
  });

  it('protects non-empty ordinary drafts from toolbar / 命令 click and toggles dismissed slash query safely (CWUX2-01)', async () => {
    const user = userEvent.setup();
    render(
      <ChatComposer
        value="请保留这段已编辑正文"
        onChange={vi.fn()}
        projectRefs={[]}
        onProjectRefsChange={vi.fn()}
        projectContext={{ chatId: VALID_UUID_1, authorized: true }}
        mountedSkills={[]}
        directorySuggestions={[]}
        directorySuggestionsState="idle"
        directorySuggestionContext={`${VALID_UUID_1}\u0000`}
        draftUnsaved={true}
        attachments={[]}
        onFiles={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onCheckAttachment={vi.fn()}
        onRetryAttachment={vi.fn()}
        onSend={vi.fn().mockResolvedValue(undefined)}
        onSendOrdinary={vi.fn().mockResolvedValue(undefined)}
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
    expect(screen.queryByRole('button', { name: '斜杠命令' })).toBeNull();
    expect(screen.queryByRole('listbox', { name: '斜杠命令与技能' })).toBeNull();
    expect((screen.getByLabelText('给 代码助手 发消息') as HTMLTextAreaElement).value).toBe('请保留这段已编辑正文');

    cleanup();
    const { StatefulComposer } = (() => {
      function Harness() {
        const [val, setVal] = useState('/he');
        return (
          <ChatComposer
            value={val}
            onChange={setVal}
            projectRefs={[]}
            onProjectRefsChange={vi.fn()}
            projectContext={{ chatId: VALID_UUID_1, authorized: true }}
            mountedSkills={[]}
            directorySuggestions={[]}
            directorySuggestionsState="idle"
            directorySuggestionContext={`${VALID_UUID_1}\u0000`}
            draftUnsaved={false}
            attachments={[]}
            onFiles={vi.fn()}
            onRemoveAttachment={vi.fn()}
            onCheckAttachment={vi.fn()}
            onRetryAttachment={vi.fn()}
            onSend={vi.fn().mockResolvedValue(undefined)}
            onSendOrdinary={vi.fn().mockResolvedValue(undefined)}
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
      return { StatefulComposer: Harness };
    })();

    render(<StatefulComposer />);
    const ta = screen.getByLabelText('给 代码助手 发消息') as HTMLTextAreaElement;
    expect(screen.getByRole('listbox', { name: '斜杠命令与技能' })).toBeVisible();
    fireEvent.keyDown(ta, { key: 'Escape' });
    expect(screen.queryByRole('listbox', { name: '斜杠命令与技能' })).toBeNull();
    await user.type(ta, 'l');
    expect(ta.value).toBe('/hel');
    expect(screen.getByRole('listbox', { name: '斜杠命令与技能' })).toBeVisible();

    cleanup();
    function SpaceSlashHarness() {
      const [val, setVal] = useState('  /');
      return (
        <ChatComposer
          value={val}
          onChange={setVal}
          projectRefs={[]}
          onProjectRefsChange={vi.fn()}
          projectContext={{ chatId: VALID_UUID_1, authorized: true }}
          mountedSkills={[]}
          directorySuggestions={[]}
          directorySuggestionsState="idle"
          directorySuggestionContext={`${VALID_UUID_1}\u0000`}
          draftUnsaved={false}
          attachments={[]}
          onFiles={vi.fn()}
          onRemoveAttachment={vi.fn()}
          onCheckAttachment={vi.fn()}
          onRetryAttachment={vi.fn()}
          onSend={vi.fn().mockResolvedValue(undefined)}
          onSendOrdinary={vi.fn().mockResolvedValue(undefined)}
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
    render(<SpaceSlashHarness />);
    const taSpace = screen.getByLabelText('给 代码助手 发消息') as HTMLTextAreaElement;
    expect(screen.getByRole('listbox', { name: '斜杠命令与技能' })).toBeVisible();
    fireEvent.keyDown(taSpace, { key: 'Escape' });
    expect(taSpace.value).toBe('  /');
    expect(screen.queryByRole('listbox', { name: '斜杠命令与技能' })).toBeNull();
    await user.type(taSpace, 's');
    expect(taSpace.value).toBe('  /s');
    expect(screen.getByRole('listbox', { name: '斜杠命令与技能' })).toBeVisible();
  });

  it('clears workspace summary immediately on directory change and blocks writes from stale directory drawer rows (CWUX2-02)', async () => {
    const user = userEvent.setup();
    const chatDir1 = makeChat({ chatId: VALID_UUID_1, directory: '/repo/one' });
    const chatDir2 = makeChat({ chatId: VALID_UUID_1, directory: '/repo/two', revision: 2 });
    setupChatDataMocks(chatDir1);

    let resolveSecond!: (value: ChatWorkspaceSummary) => void;
    const secondPromise = new Promise<ChatWorkspaceSummary>((resolve) => {
      resolveSecond = resolve;
    });

    chatApiMock.getChatWorkspace
      .mockResolvedValueOnce({
        chatId: VALID_UUID_1,
        status: 'ready',
        workspaceDirectory: '/repo/one',
        directoryName: 'one',
        projectContextAuthorized: true,
        isGitRepo: true,
        git: {
          branch: 'branch-one',
          detached: false,
          headShortSha: '11111111',
          ahead: 0,
          behind: 0,
          worktreeRoot: '/repo/one',
          repoRoot: '/repo/one',
          isWorktree: false,
          statusAvailable: true,
          dirtySummary: { modified: 1, added: 0, deleted: 0, renamed: 0, untracked: 0, conflicted: 0, total: 1 },
          changedFiles: [
            { path: 'old-only.ts', status: 'modified', staged: false, unstaged: true, referenceable: true }
          ],
          changedFilesTruncated: false
        }
      })
      .mockReturnValueOnce(secondPromise);
    chatApiMock.getChatWorkspaceTree.mockResolvedValue({
      chatId: VALID_UUID_1,
      status: 'ready',
      relativePath: '',
      totalEntries: 0,
      truncated: false,
      entries: []
    });

    const { rerender } = render(
      <ChatWorkspace
        chat={chatDir1}
        role={{ ...BASE_ROLE, resources: [] }}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );
    await waitFor(() => expect(screen.getByText('branch-one')).toBeVisible());
    await user.click((screen.queryByRole('button', { name: '工作区文件' }) ?? screen.getByRole('button', { name: '打开工作区文件面板' })));
    const drawer = await screen.findByRole('complementary', { name: '工作区文件与 Git 变更' });
    await user.click(within(drawer).getByRole('tab', { name: /Git 变更/ }));
    expect(within(drawer).getByText('old-only.ts')).toBeVisible();

    setupChatDataMocks(chatDir2);
    chatApiMock.getChat.mockResolvedValue(chatDir2);
    rerender(
      <ChatWorkspace
        chat={chatDir2}
        role={{ ...BASE_ROLE, resources: [] }}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    // Must clear immediately in the same render cycle while /repo/two summary is still pending
    expect(screen.queryByText('branch-one')).toBeNull();
    expect(within(drawer).queryByText('old-only.ts')).toBeNull();

    resolveSecond({
      chatId: VALID_UUID_1,
      status: 'ready',
      workspaceDirectory: '/repo/two',
      directoryName: 'two',
      projectContextAuthorized: true,
      isGitRepo: true,
      git: {
        branch: 'branch-two',
        detached: false,
        headShortSha: '22222222',
        ahead: 0,
        behind: 0,
        worktreeRoot: '/repo/two',
        repoRoot: '/repo/two',
        isWorktree: false,
        statusAvailable: true,
        dirtySummary: { modified: 0, added: 0, deleted: 0, renamed: 0, untracked: 0, conflicted: 0, total: 0 },
        changedFiles: [],
        changedFilesTruncated: false
      }
    });
    await waitFor(() => expect(screen.getAllByText('branch-two').length).toBeGreaterThan(0));
  });

  it('recovers aborted loading tree directories on tab switch and hides Git @ 引用 when file.referenceable=false (CWUX2-03 & CWUX2-04)', async () => {
    const user = userEvent.setup();
    const chat = makeChat();
    setupChatDataMocks(chat);
    chatApiMock.getChatWorkspace.mockResolvedValue({
      chatId: VALID_UUID_1,
      status: 'ready',
      workspaceDirectory: chat.directory!,
      directoryName: 'feat-cwux2',
      projectContextAuthorized: true,
      isGitRepo: true,
      git: {
        branch: 'feat/abort-recover',
        detached: false,
        headShortSha: 'abcdef01',
        ahead: 0,
        behind: 0,
        worktreeRoot: chat.directory!,
        repoRoot: '/repo',
        isWorktree: true,
        statusAvailable: true,
        dirtySummary: { modified: 1, added: 0, deleted: 0, renamed: 0, untracked: 1, conflicted: 0, total: 2 },
        changedFiles: [
          { path: 'symlink-hello.ts', status: 'untracked', staged: false, unstaged: false, referenceable: false },
          { path: 'src/ok.ts', status: 'modified', staged: false, unstaged: true, referenceable: true }
        ],
        changedFilesTruncated: false
      }
    });

    let rootAttempts = 0;
    chatApiMock.getChatWorkspaceTree.mockImplementation(
      (_id: string, relPath: string, signal?: AbortSignal) => {
        if (relPath === '') {
          rootAttempts += 1;
          if (rootAttempts === 1) {
            return new Promise<ChatWorkspaceTreeResult>((_resolve, reject) => {
              signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
            });
          }
          return Promise.resolve({
            chatId: VALID_UUID_1,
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
                referenceable: false
              }
            ]
          });
        }
        return Promise.resolve({
          chatId: VALID_UUID_1,
          status: 'ready',
          relativePath: 'src',
          totalEntries: 1,
          truncated: false,
          entries: [
            {
              name: 'ok.ts',
              path: 'src/ok.ts',
              kind: 'file',
              sizeBytes: 32,
              expandable: false,
              ignoredOrHeavy: false,
              referenceable: true
            }
          ]
        });
      }
    );

    render(
      <ChatWorkspace
        chat={chat}
        role={{ ...BASE_ROLE, resources: [] }}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );
    await waitFor(() => expect(screen.getByText('feat/abort-recover')).toBeVisible());
    await user.click((screen.queryByRole('button', { name: '工作区文件' }) ?? screen.getByRole('button', { name: '打开工作区文件面板' })));
    const drawer = await screen.findByRole('complementary', { name: '工作区文件与 Git 变更' });
    expect(within(drawer).getByText('正在读取目录…')).toBeVisible();

    // Abort in-flight root request by switching to Git tab -> verify CWUX2-04 symlink vs regular file @ 引用
    await user.click(within(drawer).getByRole('tab', { name: /Git 变更/ }));
    const symRow = within(drawer).getByText('symlink-hello.ts').closest('.workspace-git__file') as HTMLElement;
    const okRow = within(drawer).getByText('src/ok.ts').closest('.workspace-git__file') as HTMLElement;
    fireEvent.contextMenu(symRow);
    expect(screen.getByRole('menuitem', { name: '插入路径' })).toBeVisible();
    expect(screen.queryByRole('menuitem', { name: /引用到输入框 \(@\)/ })).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.contextMenu(okRow);
    expect(screen.getByRole('menuitem', { name: '引用到输入框 (@)' })).toBeVisible();
    fireEvent.keyDown(document, { key: 'Escape' });

    // Switch back to 文件 -> must NOT remain stuck on loading; auto-retries and renders `src`
    await user.click(within(drawer).getByRole('tab', { name: '文件' }));
    await waitFor(() => {
      expect(within(drawer).getByText('src')).toBeVisible();
    });
    expect(rootAttempts).toBe(2);
  });

  it('binds mounted skills strictly to verified runtime capability, pinned SKILL.md frontmatter name, and fails closed on duplicates (CWUX2-05)', async () => {
    const user = userEvent.setup();
    expect(
      extractSkillFrontmatterMetadata('---\nname: registered-slug\ndescription: "Real spec"\n---\n# Body\n', 'Display')
    ).toEqual({ name: 'registered-slug', description: 'Real spec' });

    const roleWithRenamedSkill: RoleSummary = {
      ...BASE_ROLE,
      resources: [{ resourceId: 'skill-review', revision: 4 }]
    };
    const chat = makeChat();
    setupChatDataMocks(chat);
    chatApiMock.getChatWorkspace.mockResolvedValue({
      chatId: VALID_UUID_1,
      status: 'ready',
      workspaceDirectory: chat.directory!,
      directoryName: 'feat-cwux2',
      projectContextAuthorized: false,
      isGitRepo: false,
      git: null
    });
    chatApiMock.getResource.mockResolvedValue({
      resourceId: 'skill-review',
      kind: 'skill',
      name: 'Display Name Differs',
      description: 'Catalog desc',
      revision: 4,
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:00.000Z',
      archived: false,
      ownership: { kind: 'shared' },
      configuration: {},
      missing: [],
      runnable: true
    });
    chatApiMock.getSkillPackage.mockResolvedValue({
      manifest: { format: 'sidera-skill-v1', root: 'SKILL.md', files: [], totalBytes: 10, packageHash: 'h1' },
      files: [
        {
          path: 'SKILL.md',
          encoding: 'utf8',
          content: '---\nname: cwux2-registered-slug\ndescription: "Frontmatter desc"\n---\n\n# Spec\n'
        }
      ]
    });

    // 1. activeRuntime missing -> fail closed ([])
    const { rerender } = render(
      <ChatWorkspace
        chat={chat}
        role={roleWithRenamedSkill}
        roles={[roleWithRenamedSkill]}
        configs={[CODEX_CONFIG]}
        runtimes={[]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );
    const composer = screen.getByLabelText('给 前端工程师 发消息');
    await user.type(composer, '/');
    await waitFor(() => {
      expect(screen.queryByRole('option', { name: /\/cwux2-registered-slug/ })).toBeNull();
      expect(screen.queryByRole('option', { name: /\/Display Name Differs/ })).toBeNull();
    });
    await user.clear(composer);

    // 2. Supported runtime -> advertises frontmatter name (`cwux2-registered-slug`), not display name
    rerender(
      <ChatWorkspace
        chat={chat}
        role={roleWithRenamedSkill}
        roles={[roleWithRenamedSkill]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );
    await waitFor(() => {
      expect(chatApiMock.getSkillPackage).toHaveBeenCalledWith(
        'skill-review',
        4,
        roleWithRenamedSkill.roleId,
        expect.anything()
      );
    });
    await user.type(composer, '/');
    await waitFor(() => {
      expect(screen.getByRole('option', { name: /\/cwux2-registered-slug/ })).toBeVisible();
    });
    expect(screen.queryByRole('option', { name: /\/Display Name Differs/ })).toBeNull();
    await user.click(screen.getByRole('option', { name: /\/cwux2-registered-slug/ }));
    expect((screen.getByLabelText('给 前端工程师 发消息') as HTMLTextAreaElement).value).toBe('');
    const removeSlugSkill = screen.getByRole('button', { name: '移除技能 cwux2-registered-slug' });
    expect(removeSlugSkill).toBeVisible();
    await user.click(removeSlugSkill);
    await user.clear(composer);

    // 3. Duplicate frontmatter skill name across two pins -> fail closed ([])
    const roleDuplicateSkills: RoleSummary = {
      ...roleWithRenamedSkill,
      revision: 4,
      resources: [
        { resourceId: 'skill-review', revision: 4 },
        { resourceId: 'skill-dup', revision: 1 }
      ]
    };
    chatApiMock.getResource.mockResolvedValue({
      resourceId: 'skill-dup',
      kind: 'skill',
      name: 'Second Display',
      description: '',
      revision: 1,
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:00.000Z',
      archived: false,
      ownership: { kind: 'shared' },
      configuration: {},
      missing: [],
      runnable: true
    });
    rerender(
      <ChatWorkspace
        chat={chat}
        role={roleDuplicateSkills}
        roles={[roleDuplicateSkills]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );
    await waitFor(() => {
      expect(chatApiMock.getSkillPackage).toHaveBeenCalledWith(
        'skill-dup',
        1,
        roleDuplicateSkills.roleId,
        expect.anything()
      );
    });
    await user.type(composer, '/');
    await waitFor(() => {
      expect(screen.queryByRole('option', { name: /\/cwux2-registered-slug/ })).toBeNull();
    });
  });

  it('acts as modal dialog with focus handover, inert background, focus trap, and immediate Escape focus restoration on narrow overlay viewports (CWUX2-06)', async () => {
    setViewportState(390, true);
    const user = userEvent.setup();
    const chat = makeChat();
    setupChatDataMocks(chat);
    chatApiMock.getChatWorkspace.mockResolvedValue({
      chatId: VALID_UUID_1,
      status: 'ready',
      workspaceDirectory: chat.directory!,
      directoryName: 'feat-cwux2',
      projectContextAuthorized: false,
      isGitRepo: false,
      git: null
    });
    chatApiMock.getChatWorkspaceTree.mockResolvedValue({
      chatId: VALID_UUID_1,
      status: 'ready',
      relativePath: '',
      totalEntries: 0,
      truncated: false,
      entries: []
    });

    render(
      <ChatWorkspace
        chat={chat}
        role={{ ...BASE_ROLE, resources: [] }}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    const toggleBtn = (screen.queryByRole('button', { name: '工作区文件' }) ?? screen.getByRole('button', { name: '打开工作区文件面板' }));
    await user.click(toggleBtn);
    const dialog = await screen.findByRole('dialog', { name: '工作区文件与 Git 变更' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    const closeBtn = within(dialog).getByRole('button', { name: '收起工作区面板' });
    expect(closeBtn).toHaveFocus();
    const mainColumn = document.querySelector('.chat-workspace-main') as HTMLElement;
    expect(mainColumn.hasAttribute('inert')).toBe(true);

    // External stray focus gets pulled back inside dialog
    const outsider = document.querySelector('.chat-header__title') as HTMLElement;
    fireEvent.focusIn(outsider);
    expect(dialog.contains(document.activeElement)).toBe(true);

    // Immediate Escape closes overlay dialog and returns focus to '工作区文件' toggle button
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '工作区文件与 Git 变更' })).toBeNull();
    expect(mainColumn.hasAttribute('inert')).toBe(false);
    expect(toggleBtn).toHaveFocus();
  });

  it('uses TraceTool.key for unique step keys and marks unverified requestedModel in assistant header (CWUX2-07 & CWUX2-08)', async () => {
    const duplicateIdTools: readonly TraceTool[] = [
      makeTool({ key: 'row-1', toolCallId: 'shared-call', name: 'read_file' }),
      makeTool({ key: 'row-2', toolCallId: 'shared-call', name: 'bash' })
    ];
    const summary = summarizeTurnActivity({
      tools: duplicateIdTools,
      reasoning: '',
      isRunning: false,
      hasReplyText: true
    });
    expect(summary.steps.map((step) => step.key)).toEqual(['row-1', 'row-2']);

    const chat = makeChat();
    const inputs: readonly ChatInput[] = [
      {
        inputId: 'in-m',
        chatId: VALID_UUID_1,
        kind: 'message',
        text: 'check model badge',
        status: 'succeeded',
        queueOrder: 1,
        revision: 1,
        executionId: 'exec-model-check',
        responsibleRole: { roleId: BASE_ROLE.roleId, roleRevision: 3, runtimeId: 'rt-codex' },
        createdAt: '2026-12-05T00:00:00.000Z',
        updatedAt: '2026-12-05T00:00:02.000Z'
      }
    ];
    const records: readonly ChatRecord[] = [
      {
        chatId: VALID_UUID_1,
        sequence: 1,
        kind: 'input.accepted',
        executionId: 'exec-model-check',
        data: {
          inputId: 'in-m',
          text: 'check model badge',
          responsibleRole: { roleId: BASE_ROLE.roleId, roleRevision: 3, runtimeId: 'rt-codex' }
        },
        createdAt: '2026-12-05T00:00:00.000Z'
      },
      {
        chatId: VALID_UUID_1,
        sequence: 2,
        kind: 'assistant',
        executionId: 'exec-model-check',
        data: { text: 'done' },
        createdAt: '2026-12-05T00:00:01.000Z'
      },
      {
        chatId: VALID_UUID_1,
        sequence: 3,
        kind: 'terminal',
        executionId: 'exec-model-check',
        data: { outcome: 'completed' },
        createdAt: '2026-12-05T00:00:02.000Z'
      }
    ];
    setupChatDataMocks(chat, { inputs, records });
    chatApiMock.getChatWorkspace.mockResolvedValue({
      chatId: VALID_UUID_1,
      status: 'no_directory',
      workspaceDirectory: null,
      directoryName: null,
      projectContextAuthorized: false,
      isGitRepo: false,
      git: null
    });
    chatApiMock.getExecution.mockResolvedValueOnce({
      executionId: 'exec-model-check',
      runtimeId: 'rt-codex',
      state: 'completed',
      outcome: 'completed',
      requestedModel: { providerId: 'openai', modelId: 'gpt-6.2-sol', variant: 'low' },
      events: [],
      startedAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:02.000Z'
    });

    const { unmount } = render(
      <ChatWorkspace
        chat={chat}
        role={{ ...BASE_ROLE, resources: [] }}
        roles={[{ ...BASE_ROLE, resources: [] }]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );
    await waitFor(() => {
      expect(document.querySelector('.assistant-role__model')?.textContent).toBe(
        'gpt-6.2-sol · low · 请求值（未核验）'
      );
    });
    unmount();

    chatApiMock.getExecution.mockResolvedValueOnce({
      executionId: 'exec-model-check',
      runtimeId: 'rt-codex',
      state: 'completed',
      outcome: 'completed',
      requestedModel: { providerId: 'openai', modelId: 'gpt-6.2-sol', variant: 'low' },
      reportedModel: { providerId: 'openai', modelId: 'gpt-6.2-sol', variant: 'low' },
      events: [],
      startedAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:02.000Z'
    });
    render(
      <ChatWorkspace
        chat={chat}
        role={{ ...BASE_ROLE, resources: [] }}
        roles={[{ ...BASE_ROLE, resources: [] }]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );
    await waitFor(() => {
      expect(document.querySelector('.assistant-role__model')?.textContent).toBe(
        'gpt-6.2-sol · low'
      );
    });
    expect(screen.queryByText(/请求值（未核验）/)).toBeNull();
  });

  it('drops workspace summary whose server workspaceDirectory does not match current chat directory (CWUX2-02)', async () => {
    const user = userEvent.setup();
    const mismatchChatId = '33333333-3333-4333-8333-333333333333';
    const chatA = makeChat({ chatId: mismatchChatId, directory: '/repo-a' });
    setupChatDataMocks(chatA);
    chatApiMock.getChatWorkspace.mockResolvedValue({
      chatId: mismatchChatId,
      status: 'ready',
      workspaceDirectory: '/repo-b',
      directoryName: 'repo-b',
      projectContextAuthorized: true,
      isGitRepo: true,
      git: {
        branch: 'wrong-dir-b',
        detached: false,
        headShortSha: '99999999',
        ahead: 0,
        behind: 0,
        worktreeRoot: '/repo-b',
        repoRoot: '/repo-b',
        isWorktree: false,
        statusAvailable: true,
        dirtySummary: { modified: 1, added: 0, deleted: 0, renamed: 0, untracked: 0, conflicted: 0, total: 1 },
        changedFiles: [
          { path: 'b-only.ts', status: 'modified', staged: false, unstaged: true, referenceable: true }
        ],
        changedFilesTruncated: false
      }
    });

    const { container } = render(
      <ChatWorkspace
        chat={chatA}
        role={{ ...BASE_ROLE, resources: [] }}
        roles={[{ ...BASE_ROLE, resources: [] }]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(chatApiMock.getChatWorkspace).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByText('wrong-dir-b')).toBeNull();

    await user.click((screen.queryByRole('button', { name: '工作区文件' }) ?? screen.getByRole('button', { name: '打开工作区文件面板' })));
    const drawer = await screen.findByRole('complementary', { name: '工作区文件与 Git 变更' });
    expect(within(drawer).getByText(/工作区目录已变更，请刷新重试。/)).toBeVisible();
    expect(within(drawer).getByRole('button', { name: '重试' })).toBeVisible();
    expect(within(drawer).getByRole('button', { name: '刷新工作区' })).not.toBeDisabled();
    expect(container.querySelector('.notice.notice-error')).toBeNull();

    await user.click(within(drawer).getByRole('tab', { name: /Git 变更/ }));
    expect(within(drawer).queryByText('b-only.ts')).toBeNull();
    expect(within(drawer).queryByRole('button', { name: '插入路径' })).toBeNull();
    expect(within(drawer).queryByRole('button', { name: /@ 引用/ })).toBeNull();
    expect(within(drawer).getByText(/工作区目录已变更，请刷新重试。/)).toBeVisible();
  });

  it('clears previously cached /repo-a summary and exits loading with local retry when refresh returns /repo-b (CWUX2-02 Post-R3)', async () => {
    const user = userEvent.setup();
    const chatId = '44444444-4444-4444-8444-444444444444';
    const chatA = makeChat({ chatId, directory: '/repo-a' });
    setupChatDataMocks(chatA);
    chatApiMock.getChatWorkspaceTree.mockResolvedValue({
      chatId,
      status: 'ready',
      relativePath: '',
      totalEntries: 1,
      truncated: false,
      entries: [
        { name: 'a-only.ts', path: 'a-only.ts', kind: 'file', gitStatus: 'modified', referenceable: true }
      ]
    });
    chatApiMock.getChatWorkspace
      .mockResolvedValueOnce({
        chatId,
        status: 'ready',
        workspaceDirectory: '/repo-a',
        directoryName: 'repo-a',
        projectContextAuthorized: true,
        isGitRepo: true,
        git: {
          branch: 'branch-a',
          detached: false,
          headShortSha: '1111aaaa',
          ahead: 0,
          behind: 0,
          worktreeRoot: '/repo-a',
          repoRoot: '/repo-a',
          isWorktree: false,
          statusAvailable: true,
          dirtySummary: { modified: 1, added: 0, deleted: 0, renamed: 0, untracked: 0, conflicted: 0, total: 1 },
          changedFiles: [
            { path: 'a-only.ts', status: 'modified', staged: false, unstaged: true, referenceable: true }
          ],
          changedFilesTruncated: false
        }
      })
      .mockResolvedValueOnce({
        chatId,
        status: 'ready',
        workspaceDirectory: '/repo-b',
        directoryName: 'repo-b',
        projectContextAuthorized: true,
        isGitRepo: true,
        git: {
          branch: 'wrong-dir-b',
          detached: false,
          headShortSha: '2222bbbb',
          ahead: 0,
          behind: 0,
          worktreeRoot: '/repo-b',
          repoRoot: '/repo-b',
          isWorktree: false,
          statusAvailable: true,
          dirtySummary: { modified: 1, added: 0, deleted: 0, renamed: 0, untracked: 0, conflicted: 0, total: 1 },
          changedFiles: [
            { path: 'b-only.ts', status: 'modified', staged: false, unstaged: true, referenceable: true }
          ],
          changedFilesTruncated: false
        }
      });

    const { container } = render(
      <ChatWorkspace
        chat={chatA}
        role={{ ...BASE_ROLE, resources: [] }}
        roles={[{ ...BASE_ROLE, resources: [] }]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getAllByText('branch-a').length).toBeGreaterThanOrEqual(1);
    });

    await user.click((screen.queryByRole('button', { name: '工作区文件' }) ?? screen.getByRole('button', { name: '打开工作区文件面板' })));
    const drawer = await screen.findByRole('complementary', { name: '工作区文件与 Git 变更' });
    await user.click(within(drawer).getByRole('tab', { name: /Git 变更/ }));
    const aOnlyRow = within(drawer).getByText('a-only.ts').closest('.workspace-git__file') as HTMLElement;
    expect(aOnlyRow).toBeVisible();
    fireEvent.contextMenu(aOnlyRow);
    expect(screen.getByRole('menuitem', { name: '插入路径' })).not.toHaveAttribute(
      'aria-disabled',
      'true'
    );
    expect(screen.getByRole('menuitem', { name: '引用到输入框 (@)' })).not.toHaveAttribute(
      'aria-disabled',
      'true'
    );
    fireEvent.keyDown(document, { key: 'Escape' });

    await user.click(within(drawer).getByRole('button', { name: '刷新工作区' }));
    await waitFor(() => {
      expect(chatApiMock.getChatWorkspace).toHaveBeenCalledTimes(2);
    });

    // 1. Wrong directory (/repo-b) branch and entries are never rendered
    expect(screen.queryByText('wrong-dir-b')).toBeNull();
    expect(within(drawer).queryByText('b-only.ts')).toBeNull();

    // 2. Previously cached /repo-a summary and actions are immediately cleared
    expect(screen.queryByText('branch-a')).toBeNull();
    expect(within(drawer).queryByText('a-only.ts')).toBeNull();
    expect(within(drawer).queryByRole('button', { name: '插入路径' })).toBeNull();
    expect(within(drawer).queryByRole('button', { name: /@ 引用/ })).toBeNull();

    // 3. Loading ends cleanly, refresh button is re-enabled, drawer shows local error & retry
    const refreshButton = within(drawer).getByRole('button', { name: '刷新工作区' }) as HTMLButtonElement;
    expect(refreshButton.disabled).toBe(false);
    expect(within(drawer).getByText(/工作区目录已变更，请刷新重试。/)).toBeVisible();
    expect(within(drawer).getByRole('button', { name: '重试' })).toBeVisible();

    // File tab also stays cleared behind drawer error without polluting main notice banner
    await user.click(within(drawer).getByRole('tab', { name: '文件' }));
    expect(within(drawer).queryByText('a-only.ts')).toBeNull();
    expect(within(drawer).getByText(/工作区目录已变更，请刷新重试。/)).toBeVisible();
    expect(container.querySelector('.notice.notice-error')).toBeNull();
  });

  it('resolves pinned v1 skill even when latest catalog resource v2 is unrunnable/renamed, and fails closed on duplicates (CWUX2-05)', async () => {
    const user = userEvent.setup();
    const pinnedRole: RoleSummary = {
      ...BASE_ROLE,
      revision: 9,
      resources: [{ resourceId: 'skill-versioned', revision: 1 }]
    };
    const latestCatalogList: readonly ResourceSummary[] = [
      {
        resourceId: 'skill-versioned',
        kind: 'mcp',
        name: 'v2-now-mcp-unrunnable',
        description: 'Latest v2 changed',
        revision: 2,
        createdAt: '2026-12-05T00:00:00.000Z',
        updatedAt: '2026-12-05T00:00:00.000Z',
        archived: false,
        ownership: { kind: 'shared' },
        configuration: {},
        missing: ['engine'],
        runnable: false
      }
    ];
    const pinnedChatId = '44444444-4444-4444-8444-444444444444';
    const chat = makeChat({ chatId: pinnedChatId });
    setupChatDataMocks(chat);
    chatApiMock.getChatWorkspace.mockResolvedValue({
      chatId: pinnedChatId,
      status: 'no_directory',
      workspaceDirectory: null,
      directoryName: null,
      projectContextAuthorized: false,
      isGitRepo: false,
      git: null
    });
    chatApiMock.getResource.mockImplementation(async (resourceId: string, revision?: number) => {
      if (resourceId === 'skill-versioned' && revision === 1) {
        return {
          resourceId: 'skill-versioned',
          kind: 'skill',
          name: 'Pinned V1 Display',
          description: 'Runnable v1',
          revision: 1,
          createdAt: '2026-12-05T00:00:00.000Z',
          updatedAt: '2026-12-05T00:00:00.000Z',
          archived: false,
          ownership: { kind: 'shared' },
          configuration: {},
          missing: [],
          runnable: true
        };
      }
      return {
        resourceId,
        kind: 'skill',
        name: 'Duplicate Skill Display',
        description: 'Duplicate slug at v1',
        revision: revision ?? 1,
        createdAt: '2026-12-05T00:00:00.000Z',
        updatedAt: '2026-12-05T00:00:00.000Z',
        archived: false,
        ownership: { kind: 'shared' },
        configuration: {},
        missing: [],
        runnable: true
      };
    });
    chatApiMock.getSkillPackage.mockResolvedValue({
      manifest: { format: 'sidera-skill-v1', root: 'SKILL.md', files: [], totalBytes: 10, packageHash: 'hv1' },
      files: [
        {
          path: 'SKILL.md',
          encoding: 'utf8',
          content: '---\nname: v1-pinned-skill\ndescription: "Pinned runnable skill"\n---\n\n# V1\n'
        }
      ]
    });

    const { rerender } = render(
      <ChatWorkspace
        chat={chat}
        role={pinnedRole}
        roles={[pinnedRole]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={latestCatalogList}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(chatApiMock.getSkillPackage).toHaveBeenCalledWith(
        'skill-versioned',
        1,
        pinnedRole.roleId,
        expect.anything()
      );
    });
    const composer = screen.getByLabelText('给 前端工程师 发消息');
    await user.type(composer, '/');
    await waitFor(() => {
      expect(screen.getByRole('option', { name: /\/v1-pinned-skill/ })).toBeVisible();
    });

    fireEvent.change(composer, { target: { value: '' } });

    const dupPinnedRole: RoleSummary = {
      ...pinnedRole,
      revision: 10,
      resources: [
        { resourceId: 'skill-versioned', revision: 1 },
        { resourceId: 'skill-dup-v1', revision: 1 }
      ]
    };
    rerender(
      <ChatWorkspace
        chat={chat}
        role={dupPinnedRole}
        roles={[dupPinnedRole]}
        configs={[CODEX_CONFIG]}
        runtimes={[CODEX_RUNTIME]}
        resources={latestCatalogList}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );
    await waitFor(() => {
      expect(chatApiMock.getSkillPackage).toHaveBeenCalledWith(
        'skill-dup-v1',
        1,
        dupPinnedRole.roleId,
        expect.anything()
      );
    });
    await user.type(composer, '/');
    await waitFor(() => {
      expect(screen.queryByRole('option', { name: /\/v1-pinned-skill/ })).toBeNull();
    });
  });
});
