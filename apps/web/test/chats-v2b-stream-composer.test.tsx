// @vitest-environment jsdom
import * as React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AgentProfile,
  ChatDetailResponse,
  ChatSummary,
  QueuedInput,
  RuntimeOverviewEntry
} from '../src/shared/types';
import { ChatsPanel } from '../src/panels/chats';
import { ChatComposer } from '../src/panels/chats/ChatComposer';
import { ChatStream } from '../src/panels/chats/ChatStream';

interface CallRecord {
  readonly method: string;
  readonly url: string;
  readonly path: string;
  readonly body: unknown;
}
type RouteHandler = (call: CallRecord) => unknown;

function installFetch(handlers: Record<string, RouteHandler> = {}): {
  readonly calls: CallRecord[];
} {
  const calls: CallRecord[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      const rawUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(rawUrl, 'http://localhost');
      let body: unknown;
      if (typeof init?.body === 'string' && init.body.length > 0) {
        try {
          body = JSON.parse(init.body);
        } catch {
          body = init.body;
        }
      }
      const call: CallRecord = { method, url: rawUrl, path: url.pathname, body };
      calls.push(call);
      const handler = handlers[`${method} ${url.pathname}`];
      const payload = handler ? handler(call) : {};
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify(payload);
        }
      } as unknown as Response;
    })
  );
  return { calls };
}

const NOW = '2026-12-21T08:00:00.000Z';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('L4-V2-B ChatStream special cards, smart file chips, selection quote and find/trace affordances', () => {
  it('renders dispatch wakeup and conversation share cards without raw XML, resolves bare file chips, long-question folding, find bar and minimap', async () => {
    const onOpenFile = vi.fn();
    const onQuoteText = vi.fn();
    const onOpenShareReader = vi.fn();
    const dispatchPayload = {
      kind: 'sidera_dispatch_wakeup',
      count: 1,
      readableSummary: '1 条回执',
      receipts: [
        {
          subtaskId: 'sub-1',
          role: 'coder',
          status: 'completed',
          branch: 'feat/demo',
          summary: '实现了终端抽屉',
          diff: { files: 2, additions: 10, deletions: 1 }
        }
      ]
    };
    const shareEnvelope = `<sidera_conversation_share id="shr_1" mode="selected_turns" title="支付改造分享" source-chat="s1" created-at="${NOW}">\n## 精简总结\n\n分享正文内容\n</sidera_conversation_share>`;
    const longUserText = '这是一个很长的问题。'.repeat(60);
    const detail: ChatDetailResponse = {
      chat: {
        id: 's1',
        sessionId: 's1',
        title: '对话',
        pinned: false,
        archived: false,
        createdAt: NOW,
        updatedAt: NOW,
        runtimeId: 'claude',
        cwd: '/tmp/project',
        model: 'sonnet',
        effort: null,
        turnCount: 2,
        running: false,
        status: 'idle'
      },
      state: {
        sessionId: 's1',
        runtimeId: 'claude',
        cwd: '/tmp/project',
        model: 'sonnet',
        effort: null,
        turnCount: 2,
        nativeCursors: {},
        queuedInputs: [],
        createdAt: NOW,
        updatedAt: NOW
      },
      running: false,
      latestEventSeq: 1,
      ledger: [
        {
          kind: 'turn_completed',
          seq: 1,
          turnNumber: 1,
          turnId: 't1',
          runtimeId: 'claude',
          model: 'sonnet',
          userText: longUserText,
          assistantText: `完成。<sidera_dispatch_wakeup>${JSON.stringify(dispatchPayload)}</sidera_dispatch_wakeup>${shareEnvelope} 请看 \`App.tsx:42\``,
          toolSummaries: [
            {
              callId: 'call-1',
              toolName: 'grep',
              status: 'failed',
              preview: 'failed preview'
            }
          ],
          timestamp: NOW
        },
        {
          kind: 'turn_completed',
          seq: 2,
          turnNumber: 2,
          turnId: 't2',
          runtimeId: 'claude',
          model: 'sonnet',
          userText: 'find hello',
          assistantText: 'find answer',
          toolSummaries: [],
          timestamp: NOW
        }
      ],
      pendingAskUser: null,
      queuedInputs: []
    };
    const baseProps = {
      detail,
      loading: false,
      running: false,
      streaming: false,
      liveText: '',
      runtimeId: 'claude',
      model: 'sonnet',
      workspaceFiles: ['src/App.tsx'],
      cwd: '/tmp/project',
      sideQuestions: [
        {
          localId: 'side-local-1',
          result: {
            ok: true,
            question: '副作用是什么？',
            answer: '无主账本副作用',
            usage: { inputTokens: 5, outputTokens: 2 },
            mechanism: 'ephemeral_readonly' as const,
            runtimeId: 'claude',
            answeredAt: NOW
          }
        }
      ],
      shellRecords: [
        {
          id: 'shl-1',
          command: 'echo hi',
          cwd: '/tmp/project',
          exitCode: 0,
          stdout: 'hi\n',
          stderr: '',
          truncated: false,
          timedOut: false,
          startedAt: NOW,
          completedAt: NOW,
          durationMs: 12
        }
      ],
      findOpen: true,
      onCloseFind: vi.fn(),
      onOpenBlob: vi.fn(),
      onOpenFile,
      onQuoteFile: vi.fn(),
      onQuoteText,
      onEditUserText: vi.fn(),
      onFork: vi.fn(),
      onOpenTrace: vi.fn(),
      onOpenShareReader,
      onRemoveSideQuestion: vi.fn(),
      onQuoteSideAnswer: vi.fn()
    };
    render(<ChatStream {...baseProps} />);

    expect(screen.getByText(/这是一个很长的问题/)).toBeTruthy();
    // Long user question is folded and expands on demand.
    const expandButton = screen.getByRole('button', { name: '展开长提问' });
    fireEvent.click(expandButton);
    expect(screen.getByRole('button', { name: '收起长提问' })).toBeTruthy();
    expect(screen.getByText(longUserText)).toBeTruthy();

    const dispatchCard = screen.getByTestId('dispatch-wakeup-card');
    expect(dispatchCard.textContent).toContain('子任务回执汇总');
    expect(document.body.textContent).not.toContain('<sidera_dispatch_wakeup');
    fireEvent.click(within(dispatchCard).getByRole('button'));
    expect(within(dispatchCard).getByText('实现了终端抽屉')).toBeTruthy();
    expect(within(dispatchCard).getByText(/feat\/demo/)).toBeTruthy();

    const shareCard = screen.getByTestId('conversation-share-card');
    expect(shareCard.textContent).toContain('支付改造分享');
    expect(document.body.textContent).not.toContain('<sidera_conversation_share');
    fireEvent.click(within(shareCard).getByRole('button', { name: /打开分享阅读/ }));
    expect(onOpenShareReader).toHaveBeenCalled();

    const chip = screen.getByRole('button', { name: 'App.tsx:42' });
    fireEvent.click(chip);
    expect(onOpenFile).toHaveBeenCalledWith('src/App.tsx', 42, 42);

    const failedTool = document.querySelector('.tool-card.failed') as HTMLDetailsElement;
    expect(failedTool).toBeTruthy();
    expect(failedTool.open).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '打开 Trace 轨迹' }));
    expect(baseProps.onOpenTrace).toHaveBeenCalledWith(1);

    const findInput = screen.getByLabelText('会话内查找');
    fireEvent.change(findInput, { target: { value: 'find' } });
    expect(screen.getByText(/匹配 2 处/)).toBeTruthy();

    expect(screen.getAllByRole('button', { name: /第 \d+ 轮刻度/ })).toHaveLength(2);
    expect(screen.getByTestId('side-question-card').textContent).toContain(
      '旁路快问 · 未计入主对话上下文'
    );
    expect(screen.getByTestId('side-question-card').textContent).toContain('只读旁路');
    fireEvent.click(screen.getByRole('button', { name: /引用到输入框/ }));
    expect(baseProps.onQuoteSideAnswer).toHaveBeenCalledWith('无主账本副作用');
    expect(screen.getByTestId('shell-command-card').textContent).toContain('退出码 0');
    expect(screen.getByTestId('shell-command-card').textContent).toContain('echo hi');
  });

  it('shows selection quote button when assistant text is selected and supports quote action', () => {
    const onQuoteText = vi.fn();
    const detail: ChatDetailResponse = {
      chat: {
        id: 's1',
        sessionId: 's1',
        title: '选择引用',
        pinned: false,
        archived: false,
        createdAt: NOW,
        updatedAt: NOW,
        runtimeId: 'claude',
        cwd: '/tmp/project',
        model: null,
        effort: null,
        turnCount: 1,
        running: false,
        status: 'idle'
      },
      state: {
        sessionId: 's1',
        runtimeId: 'claude',
        cwd: '/tmp/project',
        model: null,
        effort: null,
        turnCount: 1,
        nativeCursors: {},
        queuedInputs: [],
        createdAt: NOW,
        updatedAt: NOW
      },
      running: false,
      ledger: [
        {
          kind: 'turn_completed',
          seq: 1,
          turnNumber: 1,
          turnId: 't1',
          runtimeId: 'claude',
          model: null,
          userText: '问',
          assistantText: '助手的可选中回答',
          toolSummaries: [],
          timestamp: NOW
        }
      ],
      pendingAskUser: null,
      queuedInputs: []
    };
    vi.spyOn(window, 'getSelection').mockReturnValue({
      toString: () => '可选中回答'
    } as unknown as Selection);
    render(
      <ChatStream
        detail={detail}
        loading={false}
        running={false}
        streaming={false}
        liveText=""
        runtimeId="claude"
        model={null}
        workspaceFiles={[]}
        cwd="/tmp/project"
        sideQuestions={[]}
        shellRecords={[]}
        findOpen={false}
        onCloseFind={vi.fn()}
        onOpenBlob={vi.fn()}
        onOpenFile={vi.fn()}
        onQuoteFile={vi.fn()}
        onQuoteText={onQuoteText}
        onEditUserText={vi.fn()}
        onFork={vi.fn()}
        onOpenTrace={vi.fn()}
        onOpenShareReader={vi.fn()}
        onRemoveSideQuestion={vi.fn()}
        onQuoteSideAnswer={vi.fn()}
      />
    );
    fireEvent.mouseUp(screen.getByText('助手的可选中回答').closest('.bubble.assistant')!);
    const quoteButton = screen.getByTestId('selection-quote-button');
    fireEvent.click(quoteButton);
    expect(onQuoteText).toHaveBeenCalledWith('> 可选中回答\n');
  });
});

interface ComposerHarnessProps {
  readonly initialText?: string;
  readonly queuedInputs?: readonly QueuedInput[];
  readonly overrides?: Partial<React.ComponentProps<typeof ChatComposer>>;
}

const SAMPLE_PROFILES: readonly AgentProfile[] = [
  {
    id: 'assistant',
    name: '日常助手',
    description: '通用助手',
    avatar: 'pixel:assistant',
    skillSlugs: [],
    mcpServerNames: []
  },
  {
    id: 'manager',
    name: '项目总管',
    description: '总管',
    avatar: 'pixel:manager',
    skillSlugs: [],
    mcpServerNames: []
  }
];

const SAMPLE_RUNTIMES: readonly RuntimeOverviewEntry[] = [
  {
    id: 'claude',
    descriptor: {
      id: 'claude',
      brand: { name: 'Claude', icon: 'claude' },
      binaryNames: ['claude'],
      supportsCrossCwdResume: true,
      supportsHistoryInjection: false
    },
    probe: null,
    binaryPath: null
  }
];

function ComposerHarness(props: ComposerHarnessProps): React.ReactElement {
  const [text, setText] = React.useState(props.initialText ?? '');
  const effectiveProps: React.ComponentProps<typeof ChatComposer> = {
    chatId: 's1',
    profileId: 'assistant',
    profiles: SAMPLE_PROFILES,
    runtimeId: 'claude',
    model: 'sonnet',
    effort: null,
    runtimes: SAMPLE_RUNTIMES,
    running: false,
    streaming: false,
    busy: false,
    compactBusy: false,
    text,
    onTextChange: setText,
    attachments: [],
    onRemoveAttachment: vi.fn(),
    onMentionFile: vi.fn(),
    cwd: '/tmp/project',
    authMode: 'local_loopback',
    detail: null,
    queuedInputs: props.queuedInputs ?? [],
    queueBusy: false,
    onEditQueue: vi.fn(),
    onSteerQueue: vi.fn(),
    onWithdrawQueue: vi.fn(),
    onSend: vi.fn(),
    onInterrupt: vi.fn(),
    onCompact: vi.fn(),
    onSideQuestion: vi.fn(),
    onSwitchRuntime: vi.fn(),
    onChangeProfile: vi.fn(),
    onChangeAutonomy: vi.fn(),
    historyTexts: [],
    ...(props.overrides ?? {})
  };
  return <ChatComposer {...effectiveProps} />;
}

describe('L4-V2-B ChatComposer slash/@/shell, queue edit/steer, stash, paste, model popover and manager inbox protection', () => {
  it('offers /compact and /btw skill menu, executes /btw side-question without normal send, and handles !shell mode', async () => {
    const { calls } = installFetch({
      'GET /api/skills': () => ({
        skills: [{ slug: 'deploy', name: 'Deploy', description: '部署技能', sourceDir: '/tmp' }]
      })
    });
    const onSideQuestion = vi.fn();
    const onSend = vi.fn();
    render(
      <ComposerHarness
        initialText="/"
        overrides={{ onSideQuestion, onSend }}
      />
    );
    expect(await screen.findByText('/deploy')).toBeTruthy();
    expect(screen.getByRole('option', { name: /\/compact/ })).toBeTruthy();
    expect(screen.getByRole('option', { name: /\/btw/ }).textContent).toContain(
      '旁路快问（不污染上下文）'
    );
    fireEvent.click(screen.getByRole('option', { name: /\/btw/ }));
    const textarea = screen.getByRole('textbox', { name: '消息内容' }) as HTMLTextAreaElement;
    expect(textarea.value).toBe('/btw ');

    fireEvent.change(textarea, { target: { value: '/btw 这个报错是什么？' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(onSideQuestion).toHaveBeenCalledWith('这个报错是什么？'));
    expect(onSend).not.toHaveBeenCalled();
    expect(textarea.value).toBe('');

    fireEvent.change(textarea, { target: { value: '!echo hello' } });
    expect(screen.getByText(/本地工作区 Shell 直跑模式/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '运行命令' }));
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('send', '!echo hello'));
    expect(calls.some((call) => call.path === '/api/skills')).toBe(true);
  });

  it('supports pending queue edit/steer/withdraw and draft stash restore', async () => {
    const onEditQueue = vi.fn();
    const onSteerQueue = vi.fn();
    const onWithdrawQueue = vi.fn();
    const queued: QueuedInput[] = [
      { queueId: 'q1', text: '排队旧消息', enqueuedAt: NOW }
    ];
    render(
      <ComposerHarness
        initialText="草稿内容"
        queuedInputs={queued}
        overrides={{ onEditQueue, onSteerQueue, onWithdrawQueue }}
      />
    );
    const textarea = screen.getByRole('textbox', { name: '消息内容' }) as HTMLTextAreaElement;
    fireEvent.click(screen.getByRole('button', { name: /草稿暂存箱/ }));
    fireEvent.click(screen.getByRole('button', { name: '暂存当前草稿' }));
    expect(textarea.value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: /草稿暂存箱/ }));
    fireEvent.click(screen.getByRole('button', { name: '恢复' }));
    expect(textarea.value).toBe('草稿内容');

    fireEvent.click(screen.getByRole('button', { name: '编辑排队消息' }));
    const editInput = screen.getByLabelText('编辑排队消息文本');
    fireEvent.change(editInput, { target: { value: '排队新消息' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(onEditQueue).toHaveBeenCalledWith('q1', '排队新消息'));
    fireEvent.click(screen.getByRole('button', { name: '打断并立即发送 Steer' }));
    expect(onSteerQueue).toHaveBeenCalledWith('q1');
    fireEvent.click(screen.getByRole('button', { name: '撤回' }));
    expect(onWithdrawQueue).toHaveBeenCalledWith('q1');
  });

  it('folds large pasted text into a chip and still sends combined effective text', async () => {
    const onSend = vi.fn();
    render(<ComposerHarness overrides={{ onSend }} />);
    const textarea = screen.getByRole('textbox', { name: '消息内容' });
    const big = Array.from({ length: 160 }, (_, index) => `line ${index}`).join('\n');
    fireEvent.paste(textarea, {
      clipboardData: { getData: () => big }
    });
    expect(screen.getByText(/大段粘贴已折叠 · 160 行/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    const [mode, effectiveText] = onSend.mock.calls[0] as [string, string];
    expect(mode).toBe('send');
    expect(effectiveText).toContain('line 159');
  });

  it('shows OAR 0.155.4 effortDetails descriptions, never defaults to low, and supports restore defaults + permission banner', async () => {
    const onSwitchRuntime = vi.fn();
    const onResetDefaults = vi.fn();
    installFetch({
      'GET /api/runtimes/claude/models': () => ({
        runtimeId: 'claude',
        models: [
          {
            id: 'sonnet',
            label: 'Sonnet',
            effortLevels: ['low', 'high'],
            effortDetails: [
              { id: 'low', displayName: '低', description: '快速响应' },
              { id: 'high', displayName: '高', description: '更慢更深入' }
            ],
            defaultEffort: 'low'
          }
        ]
      })
    });
    render(
      <ComposerHarness
        overrides={{
          onSwitchRuntime,
          onResetDefaults,
          model: 'sonnet',
          effort: null
        }}
      />
    );
    const trigger = screen.getByRole('button', { name: '当前运行时与模型' });
    expect(trigger.textContent).toContain('思考：默认');
    expect(trigger.textContent).not.toContain('思考：low');
    fireEvent.click(trigger);
    await screen.findByText('快速响应');
    expect(screen.getByText('更慢更深入')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '恢复默认' }));
    expect(onResetDefaults).toHaveBeenCalled();
    fireEvent.click(trigger);
    await screen.findByText('更慢更深入');
    const highButton = screen.getByRole('button', { name: /高.*更慢更深入/ });
    fireEvent.click(highButton);
    await waitFor(() =>
      expect(onSwitchRuntime).toHaveBeenCalledWith('claude', 'sonnet', 'high')
    );

    fireEvent.click(screen.getByRole('combobox', { name: '权限模式' }));
    fireEvent.click(screen.getByRole('option', { name: /只读规划/ }));
    expect(screen.getByText(/只读规划模式/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '一键切回执行' }));
    expect(screen.queryByText(/只读规划模式/)).toBeNull();
  });

  it('heartbeats manager presence every 8s and shows the manager inbox protection bar with flush action', async () => {
    const { calls } = installFetch({
      'POST /api/task-spaces/presence': () => ({ ok: true }),
      'GET /api/task-spaces/inbox': () => ({
        chatId: 'm1',
        inbox: [],
        count: 2,
        parkedCount: 2,
        held: true
      }),
      'POST /api/task-spaces/inbox/flush': () => ({ flushed: true, inboxCount: 0 })
    });
    render(
      <ComposerHarness
        initialText="我正在给总管打字"
        overrides={{
          chatId: 'm1',
          profileId: 'manager',
          onChangeProfile: vi.fn()
        }}
      />
    );
    const bar = await screen.findByTestId('manager-inbox-protection-bar');
    expect(bar.textContent).toContain('后台信箱有 2 条子任务回执待处理 · 对话保护中');
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === 'POST' &&
            call.path === '/api/task-spaces/presence' &&
            (call.body as Record<string, unknown> | undefined)?.active === true &&
            (call.body as Record<string, unknown> | undefined)?.reason === 'typing'
        )
      ).toBe(true)
    );
    fireEvent.click(within(bar).getByRole('button', { name: '立即让总管处理' }));
    await waitFor(() =>
      expect(calls.some((call) => call.path === '/api/task-spaces/inbox/flush')).toBe(true)
    );
  });
});


describe('L4-V2-B R2 controlled permission mode and backend reset-default integration', () => {
  it('calls onChangePermissionMode for read-only selection and the one-click switch-back banner', () => {
    const onChangePermissionMode = vi.fn();
    render(
      <ComposerHarness
        overrides={{
          permissionMode: null,
          onChangePermissionMode
        }}
      />
    );
    fireEvent.click(screen.getByRole('combobox', { name: '权限模式' }));
    fireEvent.click(screen.getByRole('option', { name: /只读规划/ }));
    expect(onChangePermissionMode).toHaveBeenCalledWith('read-only');
    expect(screen.getByText(/只读规划模式/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '一键切回执行' }));
    expect(onChangePermissionMode).toHaveBeenCalledWith('full-access');
    expect(screen.queryByText(/只读规划模式/)).toBeNull();
  });

  it('triggers POST switch-runtime resetDefaults from 恢复默认 and PATCH permissionMode from the permission picker', async () => {
    vi.stubGlobal(
      'EventSource',
      class {
        onopen: ((event: Event) => void) | null = null;
        onmessage: ((event: MessageEvent) => void) | null = null;
        onerror: ((event: Event) => void) | null = null;
        close(): void {}
      } as unknown as typeof EventSource
    );
    const NOW = '2026-12-21T08:00:00.000Z';
    let model = 'override-model';
    let effort: string | null = 'high';
    let permissionMode: 'full-access' | 'read-only' | 'inherit' | null = null;
    const chat = (): ChatSummary => ({
      id: 's1',
      sessionId: 's1',
      title: '模型恢复测试',
      pinned: false,
      archived: false,
      createdAt: NOW,
      updatedAt: NOW,
      runtimeId: 'claude',
      cwd: '/tmp/project',
      profileId: 'assistant',
      baseProfileId: 'assistant',
      permissionMode,
      model,
      effort,
      turnCount: 0,
      running: false,
      status: 'idle'
    });
    const state = () => ({
      sessionId: 's1',
      runtimeId: 'claude',
      cwd: '/tmp/project',
      profileId: 'assistant',
      model,
      effort,
      turnCount: 0,
      nativeCursors: {},
      queuedInputs: [],
      createdAt: NOW,
      updatedAt: NOW
    });
    const detail = (): ChatDetailResponse => ({
      chat: chat(),
      state: state(),
      running: false,
      latestEventSeq: 0,
      ledger: [],
      pendingAskUser: null,
      queuedInputs: []
    });
    const { calls } = installFetch({
      'GET /api/chats': () => ({ chats: [chat()] }),
      'GET /api/chats/s1': () => detail(),
      'GET /api/roles': () => ({
        roles: [
          {
            id: 'assistant',
            name: '日常助手',
            description: '通用助手',
            skillSlugs: [],
            mcpServerNames: []
          }
        ],
        avatars: []
      }),
      'GET /api/runtimes': () => ({ runtimes: [] }),
      'GET /api/workspace/file-index': () => ({
        root: '/tmp/project',
        files: [],
        total: 0,
        limit: 5000,
        truncated: false
      }),
      'GET /api/workspace/git-status': () => ({
        isGitRepo: false,
        branch: null,
        files: []
      }),
      'POST /api/chats/s1/switch-runtime': (call) => {
        const body = call.body as Record<string, unknown>;
        expect(body.runtimeId).toBe('claude');
        expect(body.resetDefaults).toBe(true);
        model = 'default-model';
        effort = null;
        return {
          state: state(),
          handoffStrategy: 'budgeted_envelope',
          handoffNotice: {
            fromRuntimeId: 'claude',
            toRuntimeId: 'claude',
            handoffStrategy: 'budgeted_envelope',
            strategy: 'budgeted_envelope',
            message: '已恢复默认模型'
          }
        };
      },
      'PATCH /api/chats/s1': (call) => {
        const body = call.body as Record<string, unknown>;
        if (body.permissionMode === 'read-only') permissionMode = 'read-only';
        else if (body.permissionMode === 'full-access') permissionMode = 'full-access';
        else if (body.permissionMode === null) permissionMode = null;
        return { chat: chat(), state: state() };
      }
    });
    render(<ChatsPanel authMode="local_loopback" />);
    fireEvent.click(await screen.findByRole('button', { name: /模型恢复测试/ }));
    const trigger = await screen.findByRole('button', { name: '当前运行时与模型' });
    expect(trigger.textContent).toContain('override-model');
    expect(trigger.textContent).toContain('思考：high');
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole('button', { name: '恢复默认' }));
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === 'POST' &&
            call.path === '/api/chats/s1/switch-runtime' &&
            (call.body as Record<string, unknown> | undefined)?.resetDefaults === true
        )
      ).toBe(true)
    );
    await waitFor(() => {
      const nextTrigger = screen.getByRole('button', { name: '当前运行时与模型' });
      expect(nextTrigger.textContent).toContain('default-model');
      expect(nextTrigger.textContent).toContain('思考：默认');
    });

    fireEvent.click(screen.getByRole('combobox', { name: '权限模式' }));
    fireEvent.click(screen.getByRole('option', { name: /只读规划/ }));
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === 'PATCH' &&
            call.path === '/api/chats/s1' &&
            (call.body as Record<string, unknown> | undefined)?.permissionMode === 'read-only'
        )
      ).toBe(true)
    );
    expect(await screen.findByText(/只读规划模式/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '一键切回执行' }));
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === 'PATCH' &&
            call.path === '/api/chats/s1' &&
            (call.body as Record<string, unknown> | undefined)?.permissionMode === 'full-access'
        )
      ).toBe(true)
    );
    await waitFor(() => expect(screen.queryByText(/只读规划模式/)).toBeNull());
  });
});
