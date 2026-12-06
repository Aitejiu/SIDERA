// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildChatTimeline } from '../src/features/chat/chatRecords.js';
import type {
  ChatInput,
  ChatRecord,
  ChatTurnSnapshot,
  ExecutionSnapshot
} from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  getChatTurnSnapshot: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      ...api
    }
  };
});

const { ChatTrajectoryView } = await import(
  '../src/features/chat/ChatTrajectoryView.js'
);

const CHAT_ID = '11111111-1111-4111-8111-111111111111';
const EXEC_1 = '33333333-3333-4333-8333-333333333333';
const EXEC_2 = '44444444-4444-4444-8444-444444444444';
const RUNTIME_ID = '66666666-6666-4666-8666-666666666666';

const SNAPSHOT_READY: ChatTurnSnapshot = {
  executionId: EXEC_1,
  source: 'native-turn-snapshot',
  status: 'ready',
  observedAt: '2026-12-06T10:00:06.000Z',
  files: [
    {
      file: 'src/App.tsx',
      status: 'modified',
      additions: 48,
      deletions: 12,
      patchStatus: 'available',
      patch: '@@ -1 +1 @@\n-const count = 1;\n+const count = 42;',
      more: false
    }
  ],
  more: false,
  truncated: false
};

const SNAPSHOT_PENDING: ChatTurnSnapshot = {
  executionId: EXEC_1,
  source: 'native-turn-snapshot',
  status: 'pending',
  reasonCode: 'turn_in_progress'
};

function fixture(): {
  readonly inputs: ChatInput[];
  readonly records: ChatRecord[];
  readonly executionModels: Record<string, ExecutionSnapshot>;
} {
  const inputs: ChatInput[] = [
    {
      inputId: 'in-1',
      chatId: CHAT_ID,
      kind: 'message',
      text: '调整轨迹因果时间线',
      status: 'succeeded',
      queueOrder: 1,
      revision: 1,
      executionId: EXEC_1,
      createdAt: '2026-12-06T10:00:00.000Z',
      updatedAt: '2026-12-06T10:00:05.000Z'
    },
    {
      inputId: 'in-2',
      chatId: CHAT_ID,
      kind: 'message',
      text: '继续修复失败轮次',
      status: 'succeeded',
      queueOrder: 2,
      revision: 1,
      executionId: EXEC_2,
      createdAt: '2026-12-06T10:00:06.000Z',
      updatedAt: '2026-12-06T10:00:08.000Z'
    },
    {
      inputId: 'in-3',
      chatId: CHAT_ID,
      kind: 'directory_command',
      text: '/cd /tmp/workspace-next',
      status: 'succeeded',
      queueOrder: 3,
      revision: 1,
      createdAt: '2026-12-06T10:00:09.000Z',
      updatedAt: '2026-12-06T10:00:10.000Z'
    },
    {
      inputId: 'in-4',
      chatId: CHAT_ID,
      kind: 'directory_command',
      text: '/cd /tmp/denied',
      status: 'rejected',
      queueOrder: 4,
      revision: 1,
      createdAt: '2026-12-06T10:00:10.000Z',
      updatedAt: '2026-12-06T10:00:11.000Z'
    }
  ];

  const records: ChatRecord[] = [
    {
      chatId: CHAT_ID,
      sequence: 1,
      kind: 'input.submitted',
      data: { inputId: 'in-1', kind: 'message' },
      createdAt: '2026-12-06T10:00:00.000Z'
    },
    {
      chatId: CHAT_ID,
      sequence: 2,
      kind: 'execution.started',
      executionId: EXEC_1,
      data: {
        inputId: 'in-1',
        executionId: EXEC_1,
        requestedModel: 'opencode-go/deepseek-v4.1-flash',
        startedAt: '2026-12-06T10:00:00.500Z'
      },
      createdAt: '2026-12-06T10:00:00.500Z'
    },
    {
      chatId: CHAT_ID,
      sequence: 3,
      kind: 'reasoning.delta',
      executionId: EXEC_1,
      data: { inputId: 'in-1', delta: '先核对轮次起止，再整理工具调用。' },
      createdAt: '2026-12-06T10:00:01.000Z'
    },
    {
      chatId: CHAT_ID,
      sequence: 4,
      kind: 'tool.start',
      executionId: EXEC_1,
      data: {
        inputId: 'in-1',
        toolCallId: 'call-edit-1',
        name: 'edit_file',
        tool: 'edit_file',
        startedAt: '2026-12-06T10:00:01.500Z',
        input: { path: 'src/App.tsx' }
      },
      createdAt: '2026-12-06T10:00:01.500Z'
    },
    {
      chatId: CHAT_ID,
      sequence: 5,
      kind: 'tool.result',
      executionId: EXEC_1,
      data: {
        inputId: 'in-1',
        toolCallId: 'call-edit-1',
        ok: true,
        finishedAt: '2026-12-06T10:00:03.200Z',
        content: 'Updated src/App.tsx',
        fileChanges: [{ path: 'src/App.tsx', kind: 'modified' }]
      },
      createdAt: '2026-12-06T10:00:03.200Z'
    },
    {
      chatId: CHAT_ID,
      sequence: 6,
      kind: 'reply.delta',
      executionId: EXEC_1,
      data: { inputId: 'in-1', delta: '已整理单行摘要与纵向因果流。' },
      createdAt: '2026-12-06T10:00:04.000Z'
    },
    {
      chatId: CHAT_ID,
      sequence: 7,
      kind: 'usage',
      executionId: EXEC_1,
      data: {
        inputId: 'in-1',
        usage: { tokens: { input: 1200, output: 340, reasoning: 90 } },
        contextTokens: 96000,
        contextWindow: 200000
      },
      createdAt: '2026-12-06T10:00:04.500Z'
    },
    {
      chatId: CHAT_ID,
      sequence: 8,
      kind: 'terminal',
      executionId: EXEC_1,
      data: {
        inputId: 'in-1',
        outcome: 'succeeded',
        startedAt: '2026-12-06T10:00:00.500Z',
        finishedAt: '2026-12-06T10:00:05.000Z',
        turnChangesSummary: {
          fileCount: 2,
          additions: 48,
          deletions: 12,
          more: false,
          truncated: false,
          files: [
            { file: 'src/App.tsx', status: 'modified', additions: 30, deletions: 8 },
            { file: 'src/styles.css', status: 'modified', additions: 18, deletions: 4 }
          ]
        }
      },
      createdAt: '2026-12-06T10:00:05.000Z'
    },
    {
      chatId: CHAT_ID,
      sequence: 9,
      kind: 'input.submitted',
      data: { inputId: 'in-2', kind: 'message' },
      createdAt: '2026-12-06T10:00:06.000Z'
    },
    {
      chatId: CHAT_ID,
      sequence: 10,
      kind: 'execution.started',
      executionId: EXEC_2,
      data: {
        inputId: 'in-2',
        executionId: EXEC_2,
        startedAt: '2026-12-06T10:00:06.500Z'
      },
      createdAt: '2026-12-06T10:00:06.500Z'
    },
    {
      chatId: CHAT_ID,
      sequence: 11,
      kind: 'terminal',
      executionId: EXEC_2,
      data: {
        inputId: 'in-2',
        outcome: 'failed',
        startedAt: '2026-12-06T10:00:06.500Z',
        finishedAt: '2026-12-06T10:00:08.000Z'
      },
      createdAt: '2026-12-06T10:00:08.000Z'
    },
    {
      chatId: CHAT_ID,
      sequence: 12,
      kind: 'input.submitted',
      data: {
        inputId: 'in-3',
        kind: 'directory_command',
        text: '/cd /tmp/workspace-next'
      },
      createdAt: '2026-12-06T10:00:09.000Z'
    },
    {
      chatId: CHAT_ID,
      sequence: 13,
      kind: 'input.submitted',
      data: {
        inputId: 'in-4',
        kind: 'directory_command',
        text: '/cd /tmp/denied'
      },
      createdAt: '2026-12-06T10:00:10.000Z'
    }
  ];

  const executionModels: Record<string, ExecutionSnapshot> = {
    [EXEC_1]: {
      contractVersion: 'v1',
      executionId: EXEC_1,
      runtimeId: RUNTIME_ID,
      state: 'succeeded',
      requestedModel: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
      reportedModel: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
      lastEventSequence: 8
    },
    [EXEC_2]: {
      contractVersion: 'v1',
      executionId: EXEC_2,
      runtimeId: RUNTIME_ID,
      state: 'failed',
      requestedModel: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
      lastEventSequence: 11
    }
  };

  return { inputs, records, executionModels };
}

function renderTrajectory(options: {
  readonly directory: string | undefined;
  readonly hasWorkspaceDirectory: boolean;
}) {
  const { inputs, records, executionModels } = fixture();
  const timeline = buildChatTimeline(inputs, records);
  return render(
    <ChatTrajectoryView
      chatId={CHAT_ID}
      roleName="UX 工程师"
      directory={options.directory}
      hasWorkspaceDirectory={options.hasWorkspaceDirectory}
      turns={timeline.turns}
      records={records}
      executionModels={executionModels}
      onOpenDiffInDrawer={vi.fn()}
    />
  );
}

function stubViewport(width: number) {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width
  });
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: query.includes('max-width: 959px') ? width < 960 : false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn()
    }))
  );
}

function eventRow(name: RegExp): HTMLButtonElement {
  const row = screen
    .getAllByRole('button', { name })
    .find((element) => element.classList.contains('trajectory-event-row'));
  if (row === undefined) throw new Error(`Trajectory event row not found: ${name}`);
  return row as HTMLButtonElement;
}

beforeEach(() => {
  vi.clearAllMocks();
  stubViewport(1440);
  Object.defineProperty(Element.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn()
  });
  api.getChatTurnSnapshot.mockResolvedValue(SNAPSHOT_READY);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('UXR1-M2 trajectory causal stream', () => {
  it('never shows the directory-change warning for an unbound chat, while a real later /cd keeps the open gate', async () => {
    const unbound = renderTrajectory({
      directory: undefined,
      hasWorkspaceDirectory: false
    });
    fireEvent.click(screen.getByRole('button', { name: '文件改动' }));
    fireEvent.click(screen.getByRole('button', { name: /本轮改动 2 个文件/ }));
    expect(await screen.findByRole('tab', { name: '补丁对比' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(screen.queryByText(/工作区目录已变更/)).toBeNull();
    expect(screen.queryByRole('button', { name: '选择打开方式' })).toBeNull();
    unbound.unmount();

    renderTrajectory({
      directory: '/tmp/workspace',
      hasWorkspaceDirectory: true
    });
    fireEvent.click(screen.getByRole('button', { name: '文件改动' }));
    fireEvent.click(screen.getByRole('button', { name: /本轮改动 2 个文件/ }));
    expect(await screen.findByRole('tab', { name: '补丁对比' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(screen.getByText(/工作区目录已变更/)).toBeVisible();
    expect(screen.queryByRole('button', { name: '选择打开方式' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '全部' }));
    fireEvent.click(eventRow(/调整轨迹因果时间线/));
    expect(screen.queryByText(/工作区目录已变更/)).toBeNull();
  });

  it('renders a 38px single-line summary, connected segments, a collapsed system-event switch and no green recorded chips', () => {
    renderTrajectory({
      directory: '/tmp/workspace',
      hasWorkspaceDirectory: true
    });

    const toolbar = screen.getByRole('toolbar', { name: '轨迹工具栏' });
    expect(toolbar).toBeVisible();
    const summary = toolbar.querySelector('.trajectory-summary');
    expect(summary?.textContent).toContain('2 轮');
    expect(summary?.textContent).toContain('文件');
    expect(summary?.textContent).toContain('tokens');
    expect(summary?.textContent).toContain('失败');

    for (const label of ['全部', '工具与命令', '文件改动', '思考与回复']) {
      expect(within(toolbar).getByRole('button', { name: label })).toBeVisible();
    }

    const ledger = screen.getByRole('region', { name: '分轮次事件台账' });
    expect(within(ledger).queryByText('执行终止：failed')).toBeNull();
    expect(within(ledger).queryByText('执行终止：succeeded')).toBeNull();
    expect(within(ledger).queryByText('已记录')).toBeNull();
    expect(within(ledger).queryByText('已完成')).toBeNull();
    expect(within(ledger).getByText('已拒绝')).toBeVisible();
    expect(within(ledger).getByText('目录切换 /cd /tmp/denied')).toBeVisible();
    expect(
      ledger.querySelector('.trajectory-turn .trajectory-status--failed')
    ).not.toBeNull();

    fireEvent.click(within(toolbar).getByRole('button', { name: '系统事件' }));
    expect(within(toolbar).getByRole('button', { name: '系统事件' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    expect(within(ledger).getByText('执行终止：failed')).toBeVisible();
    expect(within(ledger).getByText('执行终止：succeeded')).toBeVisible();

    fireEvent.click(within(toolbar).getByRole('button', { name: '文件改动' }));
    expect(within(ledger).getByText('本轮改动 2 个文件 (+48 / -12)')).toBeVisible();
    expect(within(ledger).queryByText(/编辑 App\.tsx/)).toBeNull();

    fireEvent.click(within(toolbar).getByRole('button', { name: '思考与回复' }));
    expect(within(ledger).getByText(/思考链/)).toBeVisible();
    expect(within(ledger).queryByText('本轮改动 2 个文件 (+48 / -12)')).toBeNull();
  });

  it('auto-loads the turn snapshot and shows the patch diff when a file-change step is selected', async () => {
    renderTrajectory({
      directory: '/tmp/workspace',
      hasWorkspaceDirectory: true
    });

    expect(api.getChatTurnSnapshot).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '文件改动' }));
    fireEvent.click(
      screen.getByRole('button', { name: /本轮改动 2 个文件/ })
    );

    await waitFor(() =>
      expect(api.getChatTurnSnapshot).toHaveBeenCalledWith(CHAT_ID, EXEC_1)
    );
    expect(await screen.findByText(/const count = 42/)).toBeVisible();
    expect(screen.getByRole('tab', { name: '补丁对比' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
  });

  it('forces a fresh snapshot request when the auto-loaded snapshot is not ready', async () => {
    api.getChatTurnSnapshot
      .mockResolvedValueOnce(SNAPSHOT_PENDING)
      .mockResolvedValueOnce(SNAPSHOT_READY);
    renderTrajectory({
      directory: '/tmp/workspace',
      hasWorkspaceDirectory: true
    });

    fireEvent.click(screen.getByRole('button', { name: '文件改动' }));
    fireEvent.click(screen.getByRole('button', { name: /本轮改动 2 个文件/ }));
    expect(await screen.findByText(/当前执行快照暂不可用/)).toBeVisible();
    const retry = screen.getByRole('button', { name: '重新读取补丁' });

    fireEvent.click(retry);
    await waitFor(() =>
      expect(api.getChatTurnSnapshot).toHaveBeenCalledTimes(2)
    );
    expect(await screen.findByText(/const count = 42/)).toBeVisible();
    expect(
      screen.queryByRole('button', { name: /已加载补丁/ })
    ).toBeNull();
  });

  it('opens a full-width inspector on 390x844, focuses the back button, returns and restores focus with Escape', async () => {
    stubViewport(390);
    renderTrajectory({
      directory: '/tmp/workspace',
      hasWorkspaceDirectory: true
    });

    expect(screen.getByRole('region', { name: '分轮次事件台账' })).toBeVisible();
    expect(
      screen.queryByRole('complementary', { name: '事件详情检查器' })
    ).toBeNull();

    fireEvent.click(eventRow(/调整轨迹因果时间线/));
    const inspector = await screen.findByRole('complementary', {
      name: '事件详情检查器'
    });
    expect(inspector).toBeVisible();
    expect(
      screen.queryByRole('region', { name: '分轮次事件台账' })
    ).toBeNull();
    const back = screen.getByRole('button', { name: '返回轨迹列表' });
    await waitFor(() => expect(back).toHaveFocus());
    fireEvent.click(back);
    expect(screen.getByRole('region', { name: '分轮次事件台账' })).toBeVisible();
    expect(
      screen.queryByRole('complementary', { name: '事件详情检查器' })
    ).toBeNull();

    fireEvent.click(eventRow(/调整轨迹因果时间线/));
    await screen.findByRole('complementary', { name: '事件详情检查器' });
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() =>
      expect(
        screen.getByRole('region', { name: '分轮次事件台账' })
      ).toBeVisible()
    );
    expect(document.activeElement).toBe(eventRow(/调整轨迹因果时间线/));
  });

  it('keeps ledger arrow navigation inside the list without opening the mobile detail', async () => {
    stubViewport(390);
    renderTrajectory({
      directory: '/tmp/workspace',
      hasWorkspaceDirectory: true
    });
    const ledger = screen.getByRole('region', { name: '分轮次事件台账' });
    const rows = within(ledger)
      .getAllByRole('button')
      .filter((element) => element.classList.contains('trajectory-event-row'));
    expect(rows.length).toBeGreaterThan(1);
    rows[0]!.focus();

    fireEvent.keyDown(ledger, { key: 'ArrowDown' });

    await waitFor(() => expect(document.activeElement).toBe(rows[1]));
    expect(
      screen.getByRole('region', { name: '分轮次事件台账' })
    ).toBeVisible();
    expect(
      screen.queryByRole('complementary', { name: '事件详情检查器' })
    ).toBeNull();
  });

  it('does not close the mobile detail with Escape while an upper dialog owns focus', async () => {
    stubViewport(390);
    renderTrajectory({
      directory: '/tmp/workspace',
      hasWorkspaceDirectory: true
    });
    fireEvent.click(eventRow(/调整轨迹因果时间线/));
    const inspector = await screen.findByRole('complementary', {
      name: '事件详情检查器'
    });

    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.tabIndex = -1;
    document.body.appendChild(dialog);
    dialog.focus();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(inspector).toBeInTheDocument();

    dialog.remove();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() =>
      expect(
        screen.queryByRole('complementary', { name: '事件详情检查器' })
      ).toBeNull()
    );
  });
});
