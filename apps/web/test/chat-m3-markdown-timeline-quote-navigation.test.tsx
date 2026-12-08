// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';

import type {
  ChatInput,
  ChatRecord,
  ChatSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from '../src/features/chat/types.js';
import { ChatMarkdown } from '../src/features/chat/ChatMarkdown.js';
import { ChatComposer } from '../src/features/chat/ChatComposer.js';
import { ChatWorkspace } from '../src/features/chat/ChatWorkspace.js';
import { MermaidBlock } from '../src/features/chat/MermaidBlock.js';
import { ZoomableImage } from '../src/features/chat/ZoomableImage.js';
import { parseFormattedSkillMessage } from '../src/features/chat/slashCommands.js';
import { TurnActivityTimeline } from '../src/features/chat/TurnActivityTimeline.js';
import { ThreadFindBar } from '../src/features/chat/ThreadFindBar.js';
import { TimelineMinimap } from '../src/features/chat/TimelineMinimap.js';
import { WorkspaceFilePreviewPane } from '../src/features/chat/WorkspaceFilePreviewPane.js';
import {
  clearCodeHighlightCache,
  codeHighlightCacheSize,
  highlightCode
} from '../src/shared/ui/codeHighlight.js';
import { markChatVisited } from '../src/features/chat/unreadState.js';
import { loadChatDraft, updateChatDraft } from '../src/features/chat/draft.js';
import { clearChatDraft } from '../src/features/chat/draft.js';
import { clearRoleSwitchIntents } from '../src/features/chat/roleSwitchIntent.js';
import { clearPendingSubmissions } from '../src/features/chat/pendingSubmissions.js';
import { clearPriorityControls } from '../src/features/chat/priorityControl.js';
import type { ExecutionTrace, TraceTool } from '../src/features/chat/trace.js';

const api = vi.hoisted(() => ({
  submitInput: vi.fn(),
  getExecution: vi.fn(),
  getProjectContext: vi.fn(),
  getDirectorySuggestions: vi.fn(),
  getChatWorkspaceFilePreviewText: vi.fn(),
  openLocalWorkspaceTarget: vi.fn(),
  updateSettings: vi.fn()
}));

const data = vi.hoisted(() => ({
  refresh: vi.fn(async () => undefined),
  applyAuthoritativeChat: vi.fn(),
  inputs: [] as ChatInput[],
  records: [] as ChatRecord[],
  chat: null as ChatSummary | null
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      submitInput: api.submitInput,
      getExecution: api.getExecution,
      getProjectContext: api.getProjectContext,
      getDirectorySuggestions: api.getDirectorySuggestions,
      getChatWorkspaceFilePreviewText: api.getChatWorkspaceFilePreviewText,
      openLocalWorkspaceTarget: api.openLocalWorkspaceTarget,
      updateSettings: api.updateSettings
    }
  };
});

vi.mock('../src/features/chat/useChatData.js', () => ({
  useChatData: () => ({
    chat: data.chat ?? baseChat,
    inputs: data.inputs,
    records: data.records,
    loading: false,
    error: null,
    streamState: 'live',
    refresh: data.refresh,
    retry: () => undefined,
    applyAuthoritativeChat: (next: ChatSummary) => {
      data.chat = next;
      data.applyAuthoritativeChat(next);
      return { applied: true, chat: next };
    }
  })
}));

const at = '2026-12-08T00:00:00.000Z';
const runtime: RuntimeInstallation = {
  runtimeId: 'runtime-1',
  kind: 'codex',
  executablePath: '/usr/bin/codex',
  version: '1.0.0',
  capabilities: {},
  registeredAt: at
};
const config: RuntimeConfigSummary = {
  runtimeConfigId: 'config-a',
  name: 'Codex',
  description: '',
  runtimeId: runtime.runtimeId,
  revision: 1,
  createdAt: at,
  updatedAt: at,
  archived: false,
  credentialIds: [],
  missing: [],
  runnable: true
};
const role: RoleSummary = {
  roleId: 'role-a',
  name: 'M3 助手',
  description: '',
  instructions: '',
  revision: 1,
  createdAt: at,
  updatedAt: at,
  archived: false,
  runtimeConfigId: config.runtimeConfigId,
  resources: [],
  missing: [],
  runnable: true
};
const baseChat: ChatSummary = {
  chatId: 'chat-m3',
  roleId: role.roleId,
  title: 'M3 对话',
  status: 'active',
  queuePaused: false,
  settings: {},
  revision: 1,
  createdAt: at,
  updatedAt: at
};

function inputView(overrides: Partial<ChatInput> = {}): ChatInput {
  return {
    inputId: crypto.randomUUID(),
    chatId: baseChat.chatId,
    kind: 'message',
    text: '消息',
    status: 'succeeded',
    queueOrder: 1,
    revision: 1,
    createdAt: at,
    updatedAt: at,
    ...overrides
  };
}

function seedTurn(text: string, order: number, updatedAt = at) {
  return inputView({
    inputId: `input-${order}`,
    text,
    queueOrder: order,
    updatedAt,
    executionId: `exec-${order}`
  });
}

function renderWorkspace() {
  return render(
    <ChatWorkspace
      chat={data.chat ?? baseChat}
      role={role}
      roles={[role]}
      configs={[config]}
      runtimes={[runtime]}
      onChatChanged={() => undefined}
      onArchive={async () => undefined}
      onStartNewChat={vi.fn()}
    />
  );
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
    roleName: role.name,
    ...overrides
  };
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  clearChatDraft(baseChat.chatId);
  clearChatDraft('__new__');
  clearRoleSwitchIntents();
  clearPendingSubmissions();
  clearPriorityControls();
  data.inputs = [];
  data.records = [];
  data.chat = baseChat;
  data.refresh.mockClear();
  for (const mock of Object.values(api)) mock.mockReset();
  api.getProjectContext.mockResolvedValue({ authorized: true });
  api.getDirectorySuggestions.mockResolvedValue({
    chatId: baseChat.chatId,
    scope: 'authorized-roots',
    suggestions: [],
    truncated: false
  });
  api.getExecution.mockRejectedValue(new Error('none'));
  api.submitInput.mockImplementation(async (_chatId: string, input: { inputId: string }) => ({
    inputId: input.inputId,
    chatId: baseChat.chatId,
    status: 'accepted'
  }));
  api.getChatWorkspaceFilePreviewText.mockResolvedValue({
    kind: 'text',
    path: 'src/app.ts',
    sizeBytes: 40,
    truncated: false,
    content: 'const count = 42;\nexport default count;\n'
  });
  api.openLocalWorkspaceTarget.mockResolvedValue({
    opened: true,
    appId: 'cursor',
    targetPath: '/repo/src/app.ts',
    command: 'cursor',
    args: []
  });
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn(async () => undefined) }
  });
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  window.sessionStorage.clear();
  clearCodeHighlightCache();
  vi.restoreAllMocks();
});

describe('CHAT-M3 code highlighting', () => {
  it('preserves every character across supported languages and bounds the LRU', () => {
    const samples: readonly (readonly [string, string])[] = [
      ['typescript', 'const x: number = 1; // hi\nfunction f() { return "ok"; }'],
      ['python', 'def f(x):\n    # note\n    return x + 1'],
      ['json', '{"a": 1, "b": [true, null]}'],
      ['bash', 'for f in *.ts; do echo "$f"; done # loop'],
      ['sql', 'SELECT id FROM users WHERE id = 3; -- q'],
      ['rust', 'fn main() { let x: u8 = 1; }'],
      ['go', 'func main() { fmt.Println("hi") }'],
      ['css', '.a { color: #fff; }'],
      ['yaml', 'name: test\nvalue: 1'],
      ['diff', '+added\n-removed\n context']
    ];
    for (const [language, source] of samples) {
      const tokens = highlightCode(source, language);
      expect(tokens.map((token) => token.text).join('')).toBe(source);
    }
    clearCodeHighlightCache();
    for (let index = 0; index < 501; index += 1) {
      highlightCode(`const value${index} = ${index};`, 'typescript');
    }
    expect(codeHighlightCacheSize()).toBe(500);
    const huge = 'x'.repeat(100_001);
    const tokens = highlightCode(huge, 'typescript');
    expect(tokens).toEqual([{ kind: 'plain', text: huge }]);
  });

  it('renders highlighted code with wrap toggle and copy without changing textContent', async () => {
    const user = userEvent.setup();
    const source = 'const answer = 42;\nfunction run() {\n  return answer;\n}';
    render(<ChatMarkdown source={`\`\`\`ts\n${source}\n\`\`\``} />);
    const pre = screen.getByLabelText('代码块');
    expect(pre.textContent).toBe(`${source}\n`);
    const toggle = screen.getByRole('button', { name: '切换代码自动换行' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(pre).toHaveClass('is-wrapped');
    expect(screen.getByRole('button', { name: '复制代码' })).toBeVisible();
  });
});

describe('CHAT-M3 markdown file links and mermaid', () => {
  it('detects workspace paths and ignores ordinary inline code', async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    render(
      <ChatMarkdown
        chatId={baseChat.chatId}
        chatDirectory="/repo"
        onOpenWorkspaceFile={onOpen}
        source={'`src/app.ts:42` and `inline()` and [file](src/other.ts#L10-L20)'}
      />
    );
    const chip = screen.getByRole('button', { name: /src\/app\.ts:42/ });
    await user.click(chip);
    expect(onOpen).toHaveBeenCalledWith({ relativePath: 'src/app.ts', lineStart: 42, lineEnd: 42 });
    expect(screen.getByText('inline()').tagName).toBe('CODE');
    expect(screen.getByRole('button', { name: /src\/other\.ts:10-20/ })).toBeVisible();
  });

  it('opens an accessible file context menu and restores focus on Escape', async () => {
    const user = userEvent.setup();
    render(
      <ChatMarkdown
        chatId={baseChat.chatId}
        chatDirectory="/repo"
        source={'`src/app.ts:2`'}
      />
    );
    const chip = screen.getByRole('button', { name: /src\/app\.ts:2/ });
    fireEvent.contextMenu(chip);
    const menu = screen.getByRole('menu', { name: '文件操作' });
    expect(within(menu).getByRole('menuitem', { name: '在外部编辑器打开' })).toBeVisible();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText');
    await user.click(within(menu).getByRole('menuitem', { name: '复制相对路径' }));
    expect(writeText).toHaveBeenCalledWith('src/app.ts');
    fireEvent.contextMenu(chip);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu', { name: '文件操作' })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(chip);
  });

  it('renders flowchart and sequence diagrams, toggles source and falls back safely', async () => {
    const user = userEvent.setup();
    const { unmount } = render(
      <MermaidBlock source={'flowchart TD\nA[开始] --> B{判断}\nB --> C[结束]'} />
    );
    expect(screen.getByRole('img', { name: 'Mermaid 图表' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: '源码' }));
    expect(screen.getByLabelText('代码块').textContent).toContain('flowchart TD');
    await user.click(screen.getByRole('button', { name: '图表' }));
    expect(screen.getByRole('img', { name: 'Mermaid 图表' })).toBeVisible();
    unmount();

    const sequence = render(
      <MermaidBlock
        source={'sequenceDiagram\nparticipant A\nparticipant B\nA->>B: 你好\nB-->>A: 收到'}
      />
    );
    expect(screen.getByRole('img', { name: 'Mermaid 时序图' })).toBeVisible();

    sequence.unmount();
    render(<MermaidBlock source={'unknownDiagram\nA ??? B'} />);
    expect(screen.getByText('已回退源码视图')).toBeVisible();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });
});

describe('CHAT-M3 safe images', () => {
  it('rejects external images and opens authorized workspace images in a lightbox', async () => {
    const user = userEvent.setup();
    const { unmount } = render(
      <ChatMarkdown
        chatId={baseChat.chatId}
        chatDirectory="/repo"
        source={'![remote](https://evil.example/x.png)'}
      />
    );
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    unmount();

    render(
      <ZoomableImage
        src="src/assets/shot.png"
        alt="截图"
        chatId={baseChat.chatId}
        chatDirectory="/repo"
      />
    );
    const trigger = screen.getByRole('button', { name: '放大图片 src/assets/shot.png' });
    await user.click(trigger);
    const dialog = screen.getByRole('dialog', { name: '图片预览 src/assets/shot.png' });
    expect(within(dialog).getByRole('img', { name: '截图' })).toHaveAttribute(
      'src',
      `/api/chats/${encodeURIComponent(baseChat.chatId)}/workspace/file-preview?path=${encodeURIComponent('src/assets/shot.png')}`
    );
    await user.click(within(dialog).getByRole('button', { name: '放大图片' }));
    expect(within(dialog).getByRole('button', { name: '重置图片缩放' })).toHaveTextContent('125%');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '图片预览 src/assets/shot.png' })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });
});

describe('CHAT-M3 tool timeline and workspace preview', () => {
  function tool(overrides: Partial<TraceTool>): TraceTool {
    return {
      key: 'step-1',
      name: 'read_file',
      toolCallId: 'step-1',
      assistantMessageId: 'msg-1',
      identity: 'exact',
      status: 'completed',
      ok: true,
      input: { state: 'available', format: 'json', text: '{"path":"src/app.ts"}', reason: null },
      output: { state: 'available', format: 'text', text: 'ok', reason: null },
      error: { state: 'missing', format: 'text', text: null, reason: null },
      fragments: [],
      firstSequence: 1,
      lastSequence: 2,
      startMissing: false,
      resultMissing: false,
      ...overrides
    } as TraceTool;
  }
  function trace(tools: readonly TraceTool[]): ExecutionTrace {
    return {
      executionId: 'exec-1',
      items: tools.map((item) => ({ kind: 'tool' as const, tool: item })),
      events: [],
      tools,
      usage: null,
      terminalOutcome: null,
      hasGap: false,
      hasUnknown: false,
      recordCount: tools.length
    };
  }

  it('shows a running timer and recent three steps, auto-expands failures and links files', async () => {
    const user = userEvent.setup();
    const onOpenFile = vi.fn();
    const { unmount } = render(
      <TurnActivityTimeline
        trace={trace([
          tool({ key: 'a', toolCallId: 'a', name: 'read_file' }),
          tool({ key: 'b', toolCallId: 'b', name: 'bash' }),
          tool({ key: 'c', toolCallId: 'c', name: 'grep' }),
          tool({ key: 'd', toolCallId: 'd', name: 'read_file' })
        ])}
        reasoning=""
        isRunning
        hasReplyText={false}
        startedAtMs={Date.now() - 3400}
        chatDirectory="/repo"
        onOpenWorkspaceFile={onOpenFile}
      />
    );
    expect(screen.getByText(/\d+\.\ds/)).toBeVisible();
    expect(screen.getByLabelText('最近工具步骤').children).toHaveLength(3);
    unmount();

    render(
      <TurnActivityTimeline
        trace={trace([
          tool({
            key: 'fail',
            toolCallId: 'fail',
            name: 'bash',
            status: 'failed',
            ok: false,
            input: { state: 'available', format: 'json', text: '{"command":"npm test"}', reason: null },
            error: { state: 'available', format: 'text', text: 'boom', reason: null }
          }),
          tool({
            key: 'read',
            toolCallId: 'read',
            name: 'read_file',
            input: { state: 'available', format: 'json', text: '{"path":"src/app.ts"}', reason: null }
          })
        ])}
        reasoning=""
        isRunning={false}
        hasReplyText
        startedAtMs={Date.now() - 5000}
        endedAtMs={Date.now()}
        autoExpandFailed
        chatDirectory="/repo"
        onOpenWorkspaceFile={onOpenFile}
      />
    );
    expect(screen.getByRole('button', { name: /含 1 项失败/ }).closest('button')).toBeVisible();
    expect(screen.getByText('boom')).toBeVisible();
    const fileButton = screen.getByRole('button', { name: '查看文件 src/app.ts' });
    await user.click(fileButton);
    expect(onOpenFile).toHaveBeenCalledWith({ relativePath: 'src/app.ts' });
  });

  it('loads a source preview, highlights the requested lines and adds a ranged ref', async () => {
    const user = userEvent.setup();
    const onAdd = vi.fn();
    render(
      <WorkspaceFilePreviewPane
        chatId={baseChat.chatId}
        chatDirectory="/repo"
        target={{ relativePath: 'src/app.ts', lineStart: 2, lineEnd: 2 }}
        onBack={vi.fn()}
        onAddProjectRef={onAdd}
      />
    );
    expect(await screen.findByRole('region', { name: '文件源码' })).toHaveTextContent('export default count');
    const highlighted = document.querySelector('[data-line="2"]');
    expect(highlighted).toHaveClass('is-highlighted-line');
    await user.click(screen.getByRole('button', { name: /@ 引用到输入框/ }));
    expect(onAdd).toHaveBeenCalledWith({
      relativePath: 'src/app.ts',
      lineStart: 2,
      lineEnd: 2
    });
    await user.click(screen.getByRole('button', { name: '在编辑器打开' }));
    expect(api.openLocalWorkspaceTarget).toHaveBeenCalledWith(baseChat.chatId, {
      relativePath: 'src/app.ts',
      line: 2
    });
  });
});

describe('CHAT-M3 message fold, actions, quote, unread, minimap and find', () => {
  function seedTurn(text: string, order: number, updatedAt = at) {
    return inputView({
      inputId: `input-${order}`,
      text,
      queueOrder: order,
      updatedAt,
      executionId: `exec-${order}`
    });
  }

  it('folds long user text and supports edit/resend, reply copy, retry and fork', async () => {
    const user = userEvent.setup();
    const longText = Array.from({ length: 12 }, (_, index) => `第 ${index + 1} 行`).join('\n');
    data.inputs = [seedTurn(longText, 1)];
    data.records = [
      {
        chatId: baseChat.chatId,
        sequence: 1,
        kind: 'reply.delta',
        executionId: 'exec-1',
        data: { delta: '最终回复正文', assistantMessageId: 'm1' },
        createdAt: at
      },
      {
        chatId: baseChat.chatId,
        sequence: 2,
        kind: 'terminal',
        executionId: 'exec-1',
        data: { outcome: 'succeeded' },
        createdAt: at
      }
    ];
    renderWorkspace();
    expect(screen.getByRole('button', { name: /展开全部（12 行）/ })).toBeVisible();
    await user.click(screen.getByRole('button', { name: /展开全部（12 行）/ }));
    expect(screen.getByRole('button', { name: '收起' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: '编辑并重发' }));
    expect(screen.getByRole('textbox', { name: `给 ${role.name} 发消息` })).toHaveValue(longText);
    expect(screen.getByText('复制纯净正文')).toBeVisible();
    expect(screen.getByRole('button', { name: '复制回复' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: '重试本轮' }));
    await waitFor(() =>
      expect(api.submitInput).toHaveBeenCalledWith(
        baseChat.chatId,
        expect.objectContaining({ text: longText })
      )
    );
    const onStartNewChat = vi.fn();
    cleanup();
    data.inputs = [seedTurn(longText, 1)];
    data.records = [
      {
        chatId: baseChat.chatId,
        sequence: 1,
        kind: 'terminal',
        executionId: 'exec-1',
        data: { outcome: 'succeeded' },
        createdAt: at
      }
    ];
    render(
      <ChatWorkspace
        chat={data.chat ?? baseChat}
        role={role}
        roles={[role]}
        configs={[config]}
        runtimes={[runtime]}
        onChatChanged={() => undefined}
        onArchive={async () => undefined}
        onStartNewChat={onStartNewChat}
      />
    );
    await user.click(screen.getByRole('button', { name: '从此轮分叉新对话' }));
    expect(onStartNewChat).toHaveBeenCalledTimes(1);
    expect(loadChatDraft('__new__').text).toContain('对话上下文摘要');
  });

  it('captures assistant selection into a quoted card and prepends the Markdown quote on send', async () => {
    const user = userEvent.setup();
    data.inputs = [seedTurn('请解释引用功能', 1)];
    data.records = [
      {
        chatId: baseChat.chatId,
        sequence: 1,
        kind: 'reply.delta',
        executionId: 'exec-1',
        data: { delta: '这是需要被引用的助手原文。', assistantMessageId: 'm1' },
        createdAt: at
      },
      {
        chatId: baseChat.chatId,
        sequence: 2,
        kind: 'terminal',
        executionId: 'exec-1',
        data: { outcome: 'succeeded' },
        createdAt: at
      }
    ];
    renderWorkspace();
    const markdown = document.querySelector('.turn--assistant .chat-markdown p')!;
    const range = document.createRange();
    range.selectNodeContents(markdown);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    fireEvent.mouseUp(markdown);
    const quote = await screen.findByRole('button', { name: '引用选中内容追问' });
    await user.click(quote);
    const card = screen.getByRole('group', { name: '引用内容' });
    expect(card).toHaveTextContent('这是需要被引用的助手原文。');
    const textarea = screen.getByRole('textbox', { name: `给 ${role.name} 发消息` });
    await user.type(textarea, '继续追问');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() =>
      expect(api.submitInput).toHaveBeenCalledWith(
        baseChat.chatId,
        expect.objectContaining({
          text: '> 这是需要被引用的助手原文。\n\n继续追问'
        })
      )
    );
    await waitFor(() =>
      expect(screen.queryByRole('group', { name: '引用内容' })).not.toBeInTheDocument()
    );
  });

  it('hides the minimap below six turns and renders it at six', () => {
    const { rerender } = render(
      <TimelineMinimap turns={data.inputs.slice(0, 0)} activeIndex={0} onJump={vi.fn()} />
    );
    expect(screen.queryByRole('navigation', { name: '对话回合导航' })).not.toBeInTheDocument();
    const turns = Array.from({ length: 6 }, (_, index) => ({
      input: seedTurn(`轮次 ${index + 1}`, index + 1),
      assistant: null
    }));
    rerender(<TimelineMinimap turns={turns} activeIndex={2} onJump={vi.fn()} />);
    const minimap = screen.getByRole('navigation', { name: '对话回合导航' });
    expect(within(minimap).getAllByRole('button')).toHaveLength(6);
    fireEvent.mouseEnter(within(minimap).getByRole('button', { name: /第 3 轮/ }));
    expect(within(minimap).getByRole('tooltip')).toHaveTextContent('轮次 3');
  });

  it('unlocks stick-to-bottom on upward wheel and restores it from the jump pill', async () => {
    const user = userEvent.setup();
    data.inputs = Array.from({ length: 6 }, (_, index) =>
      seedTurn(`滚动轮次 ${index + 1}`, index + 1)
    );
    renderWorkspace();
    const messages = document.querySelector('.messages') as HTMLDivElement;
    Object.defineProperty(messages, 'scrollHeight', { configurable: true, value: 1200 });
    Object.defineProperty(messages, 'clientHeight', { configurable: true, value: 300 });
    messages.scrollTop = 900;
    fireEvent.scroll(messages);
    messages.scrollTop = 100;
    fireEvent.wheel(messages, { deltaY: -120 });
    const jump = await screen.findByRole('button', { name: '回到底部' });
    await user.click(jump);
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: '回到底部' })).not.toBeInTheDocument()
    );
  });

  it('opens the workspace file preview from a markdown file chip and highlights the line', async () => {
    const user = userEvent.setup();
    data.chat = { ...baseChat, directory: '/repo' };
    data.inputs = [seedTurn('请查看文件', 1)];
    data.records = [
      {
        chatId: baseChat.chatId,
        sequence: 1,
        kind: 'reply.delta',
        executionId: 'exec-1',
        data: {
          delta: '请检查 `src/app.ts:2` 这一行。',
          assistantMessageId: 'm1'
        },
        createdAt: at
      },
      {
        chatId: baseChat.chatId,
        sequence: 2,
        kind: 'terminal',
        executionId: 'exec-1',
        data: { outcome: 'succeeded' },
        createdAt: at
      }
    ];
    renderWorkspace();
    const chip = await screen.findByRole('button', { name: /src\/app\.ts:2/ });
    await user.click(chip);
    const pane = await screen.findByRole('region', { name: '工作区文件预览' });
    expect(pane).toHaveTextContent('export default count');
    expect(document.querySelector('[data-line="2"]')).toHaveClass('is-highlighted-line');
    await user.click(screen.getByRole('tab', { name: /Git 变更/ }));
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: '工作区文件预览' })).not.toBeInTheDocument()
    );
  });

  it('parses file:// links only inside the chat directory', () => {
    render(
      <ChatMarkdown
        chatId={baseChat.chatId}
        chatDirectory="/repo"
        source={'[inside](file:///repo/src/app.ts#L10-L20) [outside](file:///tmp/a.ts)'}
      />
    );
    expect(screen.getByRole('button', { name: /src\/app\.ts:10-20/ })).toBeVisible();
    expect(screen.queryByRole('button', { name: /tmp\/a\.ts/ })).not.toBeInTheDocument();
  });

  it('shows the quote toolbar in the second and later assistant turns', async () => {
    const user = userEvent.setup();
    data.inputs = [1, 2, 3].map((order) => seedTurn(`第 ${order} 个问题`, order));
    data.records = [1, 2, 3].flatMap((order) => [
      {
        chatId: baseChat.chatId,
        sequence: order * 2 - 1,
        kind: 'reply.delta',
        executionId: `exec-${order}`,
        data: {
          delta: `第 ${order} 轮助手回复文本`,
          assistantMessageId: `m${order}`
        },
        createdAt: at
      },
      {
        chatId: baseChat.chatId,
        sequence: order * 2,
        kind: 'terminal',
        executionId: `exec-${order}`,
        data: { outcome: 'succeeded' },
        createdAt: at
      }
    ]);
    renderWorkspace();
    const markdowns = document.querySelectorAll('.turn--assistant .chat-markdown p');
    const second = markdowns[1]!;
    const range = document.createRange();
    range.selectNodeContents(second);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    fireEvent.mouseUp(second);
    expect(
      await screen.findByRole('button', { name: '引用选中内容追问' })
    ).toBeVisible();
    await user.click(screen.getByRole('button', { name: '引用选中内容追问' }));
    expect(screen.getByRole('group', { name: '引用内容' })).toHaveTextContent(
      '第 2 轮助手回复文本'
    );
  });

  it('renders the unread divider, six-turn minimap and Ctrl+F find bar', async () => {
    const user = userEvent.setup();
    markChatVisited(baseChat.chatId, '2026-12-07T12:00:00.000Z');
    data.inputs = Array.from({ length: 6 }, (_, index) =>
      seedTurn(
        `第${index + 1}轮 needle 内容`,
        index + 1,
        index >= 2 ? '2026-12-08T00:00:00.000Z' : '2026-12-07T00:00:00.000Z'
      )
    );
    renderWorkspace();
    expect(screen.getByRole('separator', { name: '上次查看位置' })).toBeVisible();
    const minimap = screen.getByRole('navigation', { name: '对话回合导航' });
    expect(within(minimap).getAllByRole('button')).toHaveLength(6);
    await user.click(
      within(minimap).getByRole('button', { name: /跳转到第 6 轮/ })
    );
    fireEvent.keyDown(document, { key: 'f', metaKey: true });
    const input = await screen.findByRole('searchbox', { name: '在当前对话中查找' });
    await user.type(input, 'needle');
    await waitFor(() => expect(screen.getByText(/第 1 \/ 共 6 处/)).toBeVisible());
    expect(document.querySelectorAll('mark.chat-find-mark').length).toBe(6);
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(screen.getByText(/第 2 \/ 共 6 处/)).toBeVisible()
    );
    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByRole('searchbox', { name: '在当前对话中查找' })).not.toBeInTheDocument()
    );
    expect(document.querySelectorAll('mark.chat-find-mark').length).toBe(0);
  });
});

describe('CHAT-M3 R2 repairs', () => {
  it('does not turn whitespace-bearing commands into file chips or load images without a directory', () => {
    render(
      <ChatMarkdown
        chatId={baseChat.chatId}
        chatDirectory="/repo"
        source={'`git diff a/b` `GET /api/chats/:chatId` `rm -rf packages/*/dist`'}
      />
    );
    expect(screen.queryByRole('button', { name: /git diff/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /GET/ })).not.toBeInTheDocument();
    cleanup();

    render(
      <ChatMarkdown
        chatId={baseChat.chatId}
        source={'![pic](assets/logo.png) `src/app.ts`'}
      />
    );
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /src\/app\.ts/ })).not.toBeInTheDocument();
  });

  it('accepts root workspace images and closes the lightbox from every path', async () => {
    const user = userEvent.setup();
    const { unmount } = render(
      <ZoomableImage src="logo.png" alt="logo" chatId={baseChat.chatId} chatDirectory="/repo" />
    );
    const trigger = screen.getByRole('button', { name: '放大图片 logo.png' });
    await user.click(trigger);
    await user.click(screen.getByRole('button', { name: '关闭图片预览' }));
    expect(screen.queryByRole('dialog', { name: '图片预览 logo.png' })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
    unmount();
  });

  it('parses absolute tool paths inside chatDirectory for 查看文件', async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    const trace: ExecutionTrace = {
      executionId: 'exec-abs',
      items: [
        {
          kind: 'tool',
          tool: {
            key: 'abs',
            executionId: 'exec-abs',
            toolCallId: 'abs',
            assistantMessageId: null,
            identity: 'exact',
            name: 'read_file',
            status: 'completed',
            ok: true,
            input: {
              state: 'available',
              format: 'json',
              text: '{"file_path":"/repo/src/app.ts"}',
              reason: null
            },
            output: { state: 'missing', format: 'text', text: null, reason: null },
            error: { state: 'missing', format: 'text', text: null, reason: null },
            fragments: [],
            firstSequence: 1,
            lastSequence: 2,
            startMissing: false,
            resultMissing: false
          }
        }
      ],
      events: [],
      tools: [],
      usage: null,
      terminalOutcome: null,
      hasGap: false,
      hasUnknown: false,
      recordCount: 1
    };
    trace.tools = trace.items.map((item) => (item.kind === 'tool' ? item.tool : item));
    render(
      <TurnActivityTimeline
        trace={trace}
        reasoning=""
        isRunning={false}
        hasReplyText
        autoExpandFailed
        chatDirectory="/repo"
        onOpenWorkspaceFile={onOpen}
      />
    );
    await user.click(document.querySelector('.turn-activity__trigger') as HTMLElement);
    await user.click(screen.getByRole('button', { name: '查看文件 src/app.ts' }));
    expect(onOpen).toHaveBeenCalledWith({ relativePath: 'src/app.ts' });
  });

  it('supports TD/TB/LR/RL Mermaid layout directions', () => {
    const { container, rerender } = render(
      <MermaidBlock source={'flowchart TD\nA[开始] --> B[结束]'} />
    );
    const node = (id: string) =>
      container.querySelector(`[data-node-id="${id}"] rect`) as SVGRectElement;
    expect(Number(node('B').getAttribute('y'))).toBeGreaterThan(
      Number(node('A').getAttribute('y'))
    );
    rerender(<MermaidBlock source={'flowchart LR\nA[开始] --> B[结束]'} />);
    expect(Number(node('B').getAttribute('x'))).toBeGreaterThan(
      Number(node('A').getAttribute('x'))
    );
    rerender(<MermaidBlock source={'flowchart RL\nA[开始] --> B[结束]'} />);
    expect(Number(node('B').getAttribute('x'))).toBeLessThan(
      Number(node('A').getAttribute('x'))
    );
  });

  it('highlights nested markdown directly once and keeps file chips clickable during find', async () => {
    const user = userEvent.setup();
    data.chat = { ...baseChat, directory: '/repo' };
    data.inputs = [seedTurn('请查看', 1)];
    data.records = [
      {
        chatId: baseChat.chatId,
        sequence: 1,
        kind: 'reply.delta',
        executionId: 'exec-1',
        data: {
          delta: '> **hello** and `src/app.ts:2`',
          assistantMessageId: 'm1'
        },
        createdAt: at
      },
      {
        chatId: baseChat.chatId,
        sequence: 2,
        kind: 'terminal',
        executionId: 'exec-1',
        data: { outcome: 'succeeded' },
        createdAt: at
      }
    ];
    renderWorkspace();
    fireEvent.keyDown(document, { key: 'f', metaKey: true });
    const input = await screen.findByRole('searchbox', { name: '在当前对话中查找' });
    await user.type(input, 'hello');
    await waitFor(() => expect(screen.getByText(/第 1 \/ 共 1 处/)).toBeVisible());
    expect(document.querySelectorAll('mark.chat-find-mark').length).toBe(1);
    await user.clear(input);
    await user.type(input, 'app');
    const chip = await screen.findByRole('button', { name: /src\/app\.ts:2/ });
    expect(chip).toBeVisible();
    await user.click(chip);
    expect(await screen.findByRole('region', { name: '工作区文件预览' })).toBeVisible();
  });

  it('resets the find index when the query changes', async () => {
    const user = userEvent.setup();
    data.inputs = [seedTurn('alpha alpha alpha', 1)];
    renderWorkspace();
    fireEvent.keyDown(document, { key: 'f', metaKey: true });
    const input = await screen.findByRole('searchbox', { name: '在当前对话中查找' });
    await user.type(input, 'alpha');
    await waitFor(() => expect(screen.getByText(/第 1 \/ 共 3 处/)).toBeVisible());
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.getByText(/第 3 \/ 共 3 处/)).toBeVisible());
    await user.clear(input);
    await user.type(input, 'alpha');
    await waitFor(() => expect(screen.getByText(/第 1 \/ 共 3 处/)).toBeVisible());
  });

  it('keeps stick-to-bottom released after a small upward wheel even when a scroll event follows', async () => {
    data.inputs = Array.from({ length: 6 }, (_, index) =>
      seedTurn(`锁存轮次 ${index + 1}`, index + 1)
    );
    renderWorkspace();
    const messages = document.querySelector('.messages') as HTMLDivElement;
    Object.defineProperty(messages, 'scrollHeight', { configurable: true, value: 1200 });
    Object.defineProperty(messages, 'clientHeight', { configurable: true, value: 300 });
    messages.scrollTop = 890;
    fireEvent.scroll(messages);
    fireEvent.wheel(messages, { deltaY: -10 });
    messages.scrollTop = 880;
    fireEvent.scroll(messages);
    expect(await screen.findByRole('button', { name: '回到底部' })).toBeVisible();
  });

  it('does not attach current draft files to a retry turn', async () => {
    const user = userEvent.setup();
    data.inputs = [seedTurn('历史问题', 1)];
    data.records = [
      {
        chatId: baseChat.chatId,
        sequence: 1,
        kind: 'terminal',
        executionId: 'exec-1',
        data: { outcome: 'succeeded' },
        createdAt: at
      }
    ];
    updateChatDraft(
      baseChat.chatId,
      '',
      [],
      0,
      [
        {
          clientUploadId: 'draft-file',
          filename: 'draft.txt',
          contentType: 'text/plain',
          sizeBytes: 3,
          status: 'uploading'
        }
      ]
    );
    renderWorkspace();
    await user.click(screen.getByRole('button', { name: '重试本轮' }));
    await waitFor(() =>
      expect(api.submitInput).toHaveBeenCalledWith(
        baseChat.chatId,
        expect.not.objectContaining({ attachmentIds: expect.anything() })
      )
    );
  });

  it('keeps quoted text when sending a typed skill invocation', async () => {
    const user = userEvent.setup();
    const onSend = vi.fn(async () => true);
    render(
      <ChatComposer
        {...(composerProps({
          value: '/tdd 请继续',
          quotedText: '需要保留的引用',
          mountedSkills: [{ resourceId: 's1', name: 'tdd', description: 'TDD' }],
          onSend
        }) as Parameters<typeof ChatComposer>[0])}
      />
    );
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', code: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalled());
    expect(onSend.mock.calls[0]![0]).toContain('> 需要保留的引用');
    expect(onSend.mock.calls[0]![0]).toContain('[Skill: tdd]');
  });
});

describe('CHAT-M3 R3 repairs', () => {
  it('observes the stable messages content wrapper and only follows when stuck', async () => {
    const observers: Array<{ callback: () => void; targets: Element[] }> = [];
    class MockResizeObserver {
      private readonly entry: { callback: () => void; targets: Element[] };
      constructor(callback: () => void) {
        this.entry = { callback, targets: [] };
        observers.push(this.entry);
      }
      observe(target: Element) {
        this.entry.targets.push(target);
      }
      disconnect() {}
      unobserve() {}
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver);
    data.inputs = [seedTurn('初始消息', 1)];
    renderWorkspace();
    const messages = document.querySelector('.messages') as HTMLDivElement;
    expect(document.querySelector('.messages__content')).toBeInTheDocument();
    Object.defineProperty(messages, 'clientHeight', { configurable: true, value: 300 });
    let scrollHeight = 1200;
    Object.defineProperty(messages, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight
    });
    messages.scrollTop = 1200;
    fireEvent.scroll(messages);
    messages.scrollTop = 900;
    scrollHeight = 1500;
    const content = document.querySelector('.messages__content')!;
    const contentObserver = observers.find((observer) =>
      observer.targets.includes(content)
    );
    expect(contentObserver).toBeDefined();
    contentObserver!.callback();
    expect(messages.scrollTop).toBe(1500);

    fireEvent.wheel(messages, { deltaY: -10 });
    messages.scrollTop = 100;
    scrollHeight = 2200;
    contentObserver!.callback();
    expect(messages.scrollTop).toBe(100);
    vi.unstubAllGlobals();
  });

  it('keeps large single-line JSON linear and preserves bash shebang/comments', () => {
    const fields = Array.from({ length: 5000 }, (_, index) => `"key${index}":${index}`);
    const big = `{${fields.join(',')}}`;
    const started = performance.now();
    const tokens = highlightCode(big, 'json');
    const elapsed = performance.now() - started;
    expect(tokens.map((token) => token.text).join('')).toBe(big);
    expect(elapsed).toBeLessThan(50);
    const bash = highlightCode('#!/usr/bin/env bash\n# comment\necho hi', 'bash');
    expect(bash[0]).toMatchObject({ kind: 'comment', text: '#!/usr/bin/env bash' });
    expect(bash.some((token) => token.kind === 'comment' && token.text === '# comment')).toBe(true);
  });

  it('clears an existing skill pill when editing and resending a normal history message', async () => {
    const user = userEvent.setup();
    updateChatDraft(baseChat.chatId, '旧草稿', [], 0, undefined, 'tdd');
    data.inputs = [seedTurn('普通历史消息', 1)];
    renderWorkspace();
    await user.click(screen.getByRole('button', { name: '编辑并重发' }));
    expect(loadChatDraft(baseChat.chatId).activeSkill).toBeUndefined();
    expect(screen.getByRole('textbox', { name: `给 ${role.name} 发消息` })).toHaveValue(
      '普通历史消息'
    );
  });
});

describe('CHAT-M3 QA-FIX regressions', () => {
  it('prevents the lightbox overlay mousedown default and restores trigger focus', async () => {
    const user = userEvent.setup();
    render(
      <ZoomableImage src="logo.png" alt="logo" chatId={baseChat.chatId} chatDirectory="/repo" />
    );
    const trigger = screen.getByRole('button', { name: '放大图片 logo.png' });
    await user.click(trigger);
    const dialog = screen.getByRole('dialog', { name: '图片预览 logo.png' });
    const overlay = dialog.parentElement;
    expect(overlay).toHaveClass('chat-image-lightbox');
    const mouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    fireEvent(overlay!, mouseDown);
    expect(mouseDown.defaultPrevented).toBe(true);
    expect(screen.queryByRole('dialog', { name: '图片预览 logo.png' })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });

  it('puts a quoted typed skill body on its own line after the skill marker', async () => {
    const typedSend = vi.fn(async () => true);
    const typed = render(
      <ChatComposer
        {...(composerProps({
          value: '/tdd 请继续',
          quotedText: '需要保留的引用',
          mountedSkills: [{ resourceId: 's1', name: 'tdd', description: 'TDD' }],
          onSend: typedSend
        }) as Parameters<typeof ChatComposer>[0])}
      />
    );
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', code: 'Enter' });
    await waitFor(() => expect(typedSend).toHaveBeenCalled());
    const typedSent = typedSend.mock.calls[0]![0] as string;
    expect(typedSent).toBe('[Skill: tdd]\n> 需要保留的引用\n\n请继续');
    expect(parseFormattedSkillMessage(typedSent)).toEqual({
      skillName: 'tdd',
      body: '> 需要保留的引用\n\n请继续'
    });
    expect(parseFormattedSkillMessage(typedSent)!.body.startsWith('> ')).toBe(true);
    typed.unmount();

    const mountedSend = vi.fn(async () => true);
    render(
      <ChatComposer
        {...(composerProps({
          value: '请继续',
          quotedText: '需要保留的引用',
          activeSkill: 'tdd',
          mountedSkills: [{ resourceId: 's1', name: 'tdd', description: 'TDD' }],
          onSend: mountedSend
        }) as Parameters<typeof ChatComposer>[0])}
      />
    );
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', code: 'Enter' });
    await waitFor(() => expect(mountedSend).toHaveBeenCalled());
    const mountedSent = mountedSend.mock.calls[0]![0] as string;
    expect(mountedSent).toBe('[Skill: tdd]\n> 需要保留的引用\n\n请继续');
    expect(parseFormattedSkillMessage(mountedSent)).toEqual({
      skillName: 'tdd',
      body: '> 需要保留的引用\n\n请继续'
    });
  });
});
