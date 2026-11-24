// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ChatApprovalReplyReceipt,
  ChatInput,
  ChatRecord,
  ChatSummary,
  ExecutionSnapshot,
  RoleSummary
} from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  replyApproval: vi.fn(),
  getExecution: vi.fn(),
  getProjectContext: vi.fn(),
  getDirectorySuggestions: vi.fn(),
  stop: vi.fn(),
  submitInput: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      replyApproval: api.replyApproval,
      getExecution: api.getExecution,
      getProjectContext: api.getProjectContext,
      getDirectorySuggestions: api.getDirectorySuggestions,
      stop: api.stop,
      submitInput: api.submitInput
    }
  };
});

const data = vi.hoisted(() => ({
  refresh: vi.fn(async () => undefined),
  chat: null as ChatSummary | null,
  inputs: [] as ChatInput[],
  records: [] as ChatRecord[]
}));

vi.mock('../src/features/chat/useChatData.js', () => ({
  useChatData: () => ({
    chat: data.chat ?? chatValue,
    inputs: data.inputs,
    records: data.records,
    loading: false,
    error: null,
    streamState: 'live',
    refresh: data.refresh,
    retry: () => undefined
  })
}));

const CHAT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_CHAT_ID = '12121212-1212-4212-8212-121212121212';
const INPUT_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_INPUT_ID = '23232323-2323-4232-8232-232323232323';
const EXECUTION_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_EXECUTION_ID = '34343434-3434-4434-8434-343434343434';
const REQUEST_ID = 'perm-web-1';
const OTHER_REQUEST_ID = 'perm-web-2';
const RUNTIME_ID = '44444444-4444-4444-8444-444444444444';
const SESSION_ID = 'ses_w11_d2_fixture';
const AT = '2026-11-24T00:00:00.000Z';

const chatValue: ChatSummary = {
  chatId: CHAT_ID,
  roleId: '55555555-5555-4555-8555-555555555555',
  title: '审批测试',
  status: 'active',
  queuePaused: false,
  settings: {},
  revision: 2,
  currentInputId: INPUT_ID,
  currentExecutionId: EXECUTION_ID,
  currentExecutionState: 'waiting',
  nativeSessionRef: { runtimeId: RUNTIME_ID, sessionId: SESSION_ID },
  createdAt: AT,
  updatedAt: AT
};

const role: RoleSummary = {
  roleId: '55555555-5555-4555-8555-555555555555',
  name: '审批角色',
  description: '',
  instructions: '',
  revision: 1,
  createdAt: AT,
  updatedAt: AT,
  archived: false,
  resources: [],
  missing: [],
  runnable: true
};

const inputValue: ChatInput = {
  inputId: INPUT_ID,
  chatId: CHAT_ID,
  kind: 'message',
  text: '请处理这个文件',
  status: 'waiting',
  queueOrder: 1,
  revision: 1,
  executionId: EXECUTION_ID,
  createdAt: AT,
  updatedAt: AT
};

function approvalRecord(
  overrides: Record<string, unknown> = {},
  executionId = EXECUTION_ID,
  sequence = 1
): ChatRecord {
  return {
    chatId: CHAT_ID,
    sequence,
    kind: 'approval',
    executionId,
    data: {
      requestId: REQUEST_ID,
      action: 'write',
      resources: ['src/example.ts'],
      message: '允许写入这个文件吗？',
      status: 'pending',
      ...overrides
    },
    createdAt: AT
  };
}

function snapshot(overrides: Partial<ExecutionSnapshot> = {}): ExecutionSnapshot {
  return {
    contractVersion: 'workbench.v1',
    executionId: EXECUTION_ID,
    runtimeId: RUNTIME_ID,
    state: 'waiting',
    requestedModel: { providerId: 'fixture', modelId: 'fixture' },
    nativeSessionRef: { runtimeId: RUNTIME_ID, sessionId: SESSION_ID },
    lastEventSequence: 1,
    ...overrides
  };
}

function receipt(
  operationId: string,
  decision: 'once' | 'reject',
  chats = CHAT_ID,
  requestId = REQUEST_ID,
  status: 'accepted' | 'unknown' = 'accepted'
): ChatApprovalReplyReceipt {
  return {
    operationId,
    chatId: chats,
    inputId: INPUT_ID,
    executionId: EXECUTION_ID,
    requestId,
    decision,
    status
  };
}

const { ChatWorkspace } = await import('../src/features/chat/ChatWorkspace.js');
const {
  clearApprovalReplyIntent,
  clearApprovalReplyIntents,
  getApprovalReplyIntent,
  matchesApprovalReplyReceipt,
  resetApprovalReplyIntentMemory,
  setApprovalReplyIntent,
  updateApprovalReplyIntent
} = await import('../src/features/chat/approvalReplyIntent.js');
const { clearChatDraft } = await import('../src/features/chat/draft.js');
const { clearPendingSubmissions } = await import('../src/features/chat/pendingSubmissions.js');
const { clearPriorityControls } = await import('../src/features/chat/priorityControl.js');

function workspaceElement(chat: ChatSummary = chatValue) {
  return (
    <ChatWorkspace
      chat={chat}
      role={role}
      configs={[]}
      onChatChanged={() => undefined}
      onArchive={async () => undefined}
    />
  );
}

function renderWorkspace(chat: ChatSummary = chatValue) {
  return render(workspaceElement(chat));
}

beforeEach(() => {
  window.sessionStorage.clear();
  clearApprovalReplyIntents();
  clearChatDraft(CHAT_ID);
  clearPendingSubmissions();
  clearPriorityControls();
  data.refresh.mockReset().mockResolvedValue(undefined);
  data.chat = chatValue;
  data.inputs = [inputValue];
  data.records = [approvalRecord()];
  api.replyApproval.mockReset();
  api.getExecution.mockReset().mockResolvedValue(snapshot());
  api.getProjectContext.mockReset().mockResolvedValue({ authorized: true });
  api.getDirectorySuggestions.mockReset().mockResolvedValue({
    chatId: CHAT_ID,
    scope: 'authorized-roots',
    suggestions: [],
    truncated: false
  });
  api.stop.mockReset().mockResolvedValue({
    operationId: 'stop-operation',
    chatId: CHAT_ID,
    status: 'accepted'
  });
  api.submitInput.mockReset();
});

afterEach(() => {
  cleanup();
  clearApprovalReplyIntents();
  clearChatDraft(CHAT_ID);
  clearPendingSubmissions();
  clearPriorityControls();
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});

describe('W11 D2 Chat-scoped approval reply', () => {
  it('offers only once/reject and submits the exact pinned tuple', async () => {
    const user = userEvent.setup();
    api.replyApproval.mockImplementation(
      async (chatId: string, requestId: string, body: Record<string, unknown>) =>
        receipt(
          String(body.operationId),
          body.decision as 'once' | 'reject',
          chatId,
          requestId
        )
    );
    renderWorkspace();

    expect(await screen.findByRole('button', { name: '允许一次' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '拒绝' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: '始终允许' })).toBeNull();
    expect(screen.queryByText(/始终允许/)).toBeNull();

    await user.click(screen.getByRole('button', { name: '允许一次' }));
    expect(api.replyApproval).toHaveBeenCalledTimes(1);
    const [chatId, requestId, body] = api.replyApproval.mock.calls[0]!;
    expect(chatId).toBe(CHAT_ID);
    expect(requestId).toBe(REQUEST_ID);
    expect(body).toEqual({
      operationId: expect.any(String),
      executionId: EXECUTION_ID,
      expectedCurrentInputId: INPUT_ID,
      decision: 'once'
    });
    expect(await screen.findByText(/已提交，等待结果/)).toBeVisible();
    expect(screen.queryByRole('button', { name: '允许一次' })).toBeNull();
    expect(
      getApprovalReplyIntent(CHAT_ID, EXECUTION_ID, REQUEST_ID)
    ).toMatchObject({
      operationId: body.operationId,
      decision: 'once',
      phase: 'accepted'
    });
    await waitFor(() =>
      expect(document.activeElement?.textContent).toContain('已提交，等待结果')
    );
  });

  it('submits reject with the same exact contract', async () => {
    const user = userEvent.setup();
    api.replyApproval.mockImplementation(
      async (chatId: string, requestId: string, body: Record<string, unknown>) =>
        receipt(
          String(body.operationId),
          body.decision as 'once' | 'reject',
          chatId,
          requestId
        )
    );
    renderWorkspace();
    await user.click(await screen.findByRole('button', { name: '拒绝' }));
    expect(api.replyApproval.mock.calls[0]?.[2]).toMatchObject({ decision: 'reject' });
    expect(
      getApprovalReplyIntent(CHAT_ID, EXECUTION_ID, REQUEST_ID)
    ).toMatchObject({ decision: 'reject', phase: 'accepted' });
  });

  it('treats malformed or mismatched receipts as unknown and never resubmits', async () => {
    const user = userEvent.setup();
    api.replyApproval.mockImplementation(
      async (_chatId: string, _requestId: string, body: Record<string, unknown>) => ({
        ...receipt(String(body.operationId), 'once'),
        requestId: OTHER_REQUEST_ID
      })
    );
    renderWorkspace();
    await user.click(await screen.findByRole('button', { name: '允许一次' }));
    const card = await screen.findByRole('group', { name: '权限请求' });
    expect(within(card).getByText(/结果未确认/)).toBeVisible();
    expect(
      getApprovalReplyIntent(CHAT_ID, EXECUTION_ID, REQUEST_ID)?.phase
    ).toBe('unknown');
    expect(screen.queryByRole('button', { name: '允许一次' })).toBeNull();

    await user.click(screen.getByRole('button', { name: '核对状态' }));
    await waitFor(() => expect(data.refresh).toHaveBeenCalled());
    expect(api.replyApproval).toHaveBeenCalledTimes(1);
  });

  it('does not treat a void 202 as an applied decision', async () => {
    const user = userEvent.setup();
    api.replyApproval.mockResolvedValue(undefined);
    renderWorkspace();
    await user.click(await screen.findByRole('button', { name: '允许一次' }));
    const card = await screen.findByRole('group', { name: '权限请求' });
    expect(within(card).getByText(/结果未确认/)).toBeVisible();
    expect(
      getApprovalReplyIntent(CHAT_ID, EXECUTION_ID, REQUEST_ID)?.phase
    ).toBe('unknown');
    expect(api.replyApproval).toHaveBeenCalledTimes(1);
  });

  it('classifies HTTP refusals by the public status/code pair', async () => {
    const user = userEvent.setup();
    const { ApiError } = await import('../src/shared/api/client.js');
    api.replyApproval.mockRejectedValue(
      new ApiError(500, 'approval_reply_conflict', 'server failed')
    );
    const view = renderWorkspace();
    await user.click(await screen.findByRole('button', { name: '允许一次' }));
    const card = await screen.findByRole('group', { name: '权限请求' });
    expect(within(card).getByText(/结果未确认/)).toBeVisible();
    expect(
      getApprovalReplyIntent(CHAT_ID, EXECUTION_ID, REQUEST_ID)
    ).toMatchObject({ phase: 'unknown' });
    view.unmount();
    clearApprovalReplyIntent(CHAT_ID, EXECUTION_ID, REQUEST_ID);

    api.replyApproval.mockRejectedValue(
      new ApiError(409, 'local_owner_required', 'not owner')
    );
    renderWorkspace();
    await user.click(await screen.findByRole('button', { name: '允许一次' }));
    const refusedCard = await screen.findByRole('group', { name: '权限请求' });
    expect(within(refusedCard).getByText(/审批未被受理/)).toBeVisible();
    expect(
      getApprovalReplyIntent(CHAT_ID, EXECUTION_ID, REQUEST_ID)
    ).toMatchObject({ phase: 'refused', reasonCode: 'local_owner_required' });
  });

  it('keeps unknown on transport failure and only checks read-only', async () => {
    const user = userEvent.setup();
    api.replyApproval.mockRejectedValue(new TypeError('Failed to fetch'));
    renderWorkspace();
    await user.click(await screen.findByRole('button', { name: '允许一次' }));
    const card = await screen.findByRole('group', { name: '权限请求' });
    expect(within(card).getByText(/结果未确认/)).toBeVisible();
    expect(
      getApprovalReplyIntent(CHAT_ID, EXECUTION_ID, REQUEST_ID)?.phase
    ).toBe('unknown');
    await user.click(screen.getByRole('button', { name: '核对状态' }));
    await waitFor(() => expect(data.refresh).toHaveBeenCalled());
    expect(api.replyApproval).toHaveBeenCalledTimes(1);
  });

  it('recognizes a definite refusal without inventing an unknown result', async () => {
    const user = userEvent.setup();
    const { ApiError } = await import('../src/shared/api/client.js');
    api.replyApproval.mockRejectedValue(
      new ApiError(409, 'approval_reply_conflict', 'conflict')
    );
    const view = renderWorkspace();
    await user.click(await screen.findByRole('button', { name: '允许一次' }));
    const card = await screen.findByRole('group', { name: '权限请求' });
    expect(within(card).getByText(/审批未被受理/)).toBeVisible();
    expect(within(card).queryByRole('button', { name: '允许一次' })).toBeNull();
    expect(
      getApprovalReplyIntent(CHAT_ID, EXECUTION_ID, REQUEST_ID)
    ).toMatchObject({ phase: 'refused', reasonCode: 'approval_reply_conflict' });
    expect(api.replyApproval).toHaveBeenCalledTimes(1);
    view.unmount();
    renderWorkspace();
    expect(await screen.findByText(/该请求不会从此页重新提交/)).toBeVisible();
    expect(screen.queryByRole('button', { name: '允许一次' })).toBeNull();
    expect(screen.queryByRole('button', { name: '拒绝' })).toBeNull();
    expect(api.replyApproval).toHaveBeenCalledTimes(1);
  });

  it('refuses to POST when the original intent cannot be persisted', async () => {
    const user = userEvent.setup();
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key.startsWith('workbench.chat-approval-reply.v1:')) {
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      }
      return original.call(this, key, value);
    });
    renderWorkspace();
    await user.click(await screen.findByRole('button', { name: '允许一次' }));
    expect(await screen.findByText(/无法持久保存审批意图/)).toBeVisible();
    expect(api.replyApproval).not.toHaveBeenCalled();
    expect(getApprovalReplyIntent(CHAT_ID, EXECUTION_ID, REQUEST_ID)).toBeNull();
  });

  it('deduplicates rapid clicks and keeps competing decisions on one operation', async () => {
    let resolveReply!: (value: ChatApprovalReplyReceipt) => void;
    api.replyApproval.mockImplementation(
      (_chatId: string, _requestId: string, body: Record<string, unknown>) =>
        new Promise<ChatApprovalReplyReceipt>((resolve) => {
          resolveReply = () =>
            resolve(receipt(String(body.operationId), body.decision as 'once' | 'reject'));
        })
    );
    renderWorkspace();
    const allow = await screen.findByRole('button', { name: '允许一次' });
    const reject = screen.getByRole('button', { name: '拒绝' });
    fireEvent.click(allow);
    fireEvent.click(reject);
    expect(api.replyApproval).toHaveBeenCalledTimes(1);
    expect(getApprovalReplyIntent(CHAT_ID, EXECUTION_ID, REQUEST_ID)).not.toBeNull();
    resolveReply();
    expect(await screen.findByText(/已提交，等待结果/)).toBeVisible();
    expect(api.replyApproval).toHaveBeenCalledTimes(1);
  });

  it('keeps persisted intents across remount without a second POST', async () => {
    const user = userEvent.setup();
    api.replyApproval.mockImplementation(
      async (chatId: string, requestId: string, body: Record<string, unknown>) =>
        receipt(String(body.operationId), 'once', chatId, requestId)
    );
    const first = renderWorkspace();
    await user.click(await screen.findByRole('button', { name: '允许一次' }));
    expect(await screen.findByText(/已提交，等待结果/)).toBeVisible();
    expect(api.replyApproval).toHaveBeenCalledTimes(1);
    first.unmount();

    renderWorkspace();
    expect(await screen.findByText(/已提交，等待结果/)).toBeVisible();
    expect(screen.queryByRole('button', { name: '允许一次' })).toBeNull();
    expect(api.replyApproval).toHaveBeenCalledTimes(1);
    const before = data.refresh.mock.calls.length;
    await user.click(screen.getByRole('button', { name: '核对状态' }));
    await waitFor(() => expect(data.refresh.mock.calls.length).toBeGreaterThan(before));
    expect(api.replyApproval).toHaveBeenCalledTimes(1);
  });

  it('clears the original intent only when the same request has an observed outcome', async () => {
    const user = userEvent.setup();
    api.replyApproval.mockImplementation(
      async (chatId: string, requestId: string, body: Record<string, unknown>) =>
        receipt(String(body.operationId), 'once', chatId, requestId)
    );
    const view = renderWorkspace();
    await user.click(await screen.findByRole('button', { name: '允许一次' }));
    expect(await screen.findByText(/已提交，等待结果/)).toBeVisible();
    expect(getApprovalReplyIntent(CHAT_ID, EXECUTION_ID, REQUEST_ID)).not.toBeNull();

    data.records = [approvalRecord({ status: 'replied' })];
    view.rerender(workspaceElement());
    await waitFor(() =>
      expect(getApprovalReplyIntent(CHAT_ID, EXECUTION_ID, REQUEST_ID)).toBeNull()
    );
    expect(screen.queryByText(/已提交，等待结果/)).toBeNull();
    expect(screen.queryByRole('button', { name: '拒绝' })).toBeNull();
    expect(api.replyApproval).toHaveBeenCalledTimes(1);
  });

  it('does not let a late result steal focus manually moved to Stop', async () => {
    const user = userEvent.setup();
    let resolveReply!: (value: ChatApprovalReplyReceipt) => void;
    api.replyApproval.mockImplementation(
      (_chatId: string, _requestId: string, body: Record<string, unknown>) =>
        new Promise<ChatApprovalReplyReceipt>((resolve) => {
          resolveReply = () =>
            resolve(receipt(String(body.operationId), body.decision as 'once' | 'reject'));
        })
    );
    renderWorkspace();
    await user.click(await screen.findByRole('button', { name: '允许一次' }));
    const stop = screen.getByRole('button', { name: '停止当前轮' });
    stop.focus();
    resolveReply();
    expect(await screen.findByText(/已提交，等待结果/)).toBeVisible();
    expect(document.activeElement).toBe(stop);
  });

  it('keeps a held response from affecting a switched chat', async () => {
    const user = userEvent.setup();
    let resolveReply!: (value: ChatApprovalReplyReceipt) => void;
    api.replyApproval.mockImplementation(
      (_chatId: string, _requestId: string, body: Record<string, unknown>) =>
        new Promise<ChatApprovalReplyReceipt>((resolve) => {
          resolveReply = () =>
            resolve(receipt(String(body.operationId), body.decision as 'once' | 'reject'));
        })
    );
    const first = renderWorkspace();
    await user.click(await screen.findByRole('button', { name: '允许一次' }));
    first.unmount();

    data.chat = {
      ...chatValue,
      chatId: OTHER_CHAT_ID,
      currentInputId: OTHER_INPUT_ID,
      currentExecutionId: OTHER_EXECUTION_ID,
      title: '另一个聊天'
    };
    data.inputs = [
      {
        ...inputValue,
        inputId: OTHER_INPUT_ID,
        chatId: OTHER_CHAT_ID,
        executionId: OTHER_EXECUTION_ID
      }
    ];
    data.records = [];
    api.getExecution.mockResolvedValue(snapshot({ executionId: OTHER_EXECUTION_ID }));
    renderWorkspace(data.chat);

    resolveReply();
    await waitFor(() =>
      expect(
        getApprovalReplyIntent(CHAT_ID, EXECUTION_ID, REQUEST_ID)?.phase
      ).toBe('accepted')
    );
    expect(screen.queryByText(/已提交，等待结果/)).toBeNull();
    expect(screen.queryByRole('button', { name: '允许一次' })).toBeNull();
    expect(api.replyApproval).toHaveBeenCalledTimes(1);
  });

  it('keeps an earlier unresolved request reachable when a newer request is latest', async () => {
    const user = userEvent.setup();
    api.replyApproval.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const view = renderWorkspace();
    await user.click(await screen.findByRole('button', { name: '允许一次' }));
    const firstCard = await screen.findByRole('group', { name: '权限请求' });
    expect(within(firstCard).getByText(/结果未确认/)).toBeVisible();

    data.records = [
      approvalRecord(),
      approvalRecord({ requestId: OTHER_REQUEST_ID, action: 'read' }, EXECUTION_ID, 2)
    ];
    view.rerender(workspaceElement());
    const secondCard = await screen.findByRole('group', { name: '权限请求' });
    expect(within(secondCard).getByRole('button', { name: '允许一次' })).toBeEnabled();
    const earlier = screen.getByRole('group', { name: '审批提交状态' });
    expect(within(earlier).getByText(/结果未确认/)).toBeVisible();
    expect(within(earlier).getByText(/动作：write/)).toBeVisible();
    expect(within(earlier).getByText(/范围：src\/example.ts/)).toBeVisible();
    expect(within(earlier).getByText(/允许写入这个文件吗/)).toBeVisible();
    expect(within(earlier).getByRole('button', { name: '核对状态' })).toBeVisible();

    data.records = [
      approvalRecord(),
      approvalRecord(
        { requestId: OTHER_REQUEST_ID, status: 'replied', decision: 'once' },
        EXECUTION_ID,
        2
      )
    ];
    view.rerender(workspaceElement());
    await waitFor(() =>
      expect(screen.getByRole('group', { name: '审批提交状态' })).toBeVisible()
    );
    expect(screen.queryByRole('button', { name: '允许一次' })).toBeNull();
    expect(within(screen.getByRole('group', { name: '审批提交状态' })).getByText(/结果未确认/)).toBeVisible();
  });

  it('does not report a storage failure when observation resolves before the 202', async () => {
    const user = userEvent.setup();
    let resolveReply!: (value: ChatApprovalReplyReceipt) => void;
    api.replyApproval.mockImplementation(
      (_chatId: string, _requestId: string, body: Record<string, unknown>) =>
        new Promise<ChatApprovalReplyReceipt>((resolve) => {
          resolveReply = () =>
            resolve(receipt(String(body.operationId), body.decision as 'once' | 'reject'));
        })
    );
    const view = renderWorkspace();
    await user.click(await screen.findByRole('button', { name: '允许一次' }));
    data.records = [approvalRecord({ status: 'replied' })];
    view.rerender(workspaceElement());
    await waitFor(() =>
      expect(getApprovalReplyIntent(CHAT_ID, EXECUTION_ID, REQUEST_ID)).toBeNull()
    );
    resolveReply();
    await waitFor(() => expect(api.replyApproval).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(/未能保存等待状态/)).toBeNull();
    expect(screen.queryByText(/无法确认原等待状态/)).toBeNull();
    expect(screen.queryByRole('button', { name: '允许一次' })).toBeNull();
  });

  it('moves focus to the local status immediately while the response is held', async () => {
    const user = userEvent.setup();
    let resolveReply!: (value: ChatApprovalReplyReceipt) => void;
    api.replyApproval.mockImplementation(
      (_chatId: string, _requestId: string, body: Record<string, unknown>) =>
        new Promise<ChatApprovalReplyReceipt>((resolve) => {
          resolveReply = () =>
            resolve(receipt(String(body.operationId), body.decision as 'once' | 'reject'));
        })
    );
    renderWorkspace();
    await user.click(await screen.findByRole('button', { name: '允许一次' }));
    await waitFor(() =>
      expect(document.activeElement?.textContent).toContain('正在提交审批')
    );
    resolveReply();
    expect(await screen.findByText(/已提交，等待结果/)).toBeVisible();
  });

  it('moves focus away from a focused status when an observed outcome removes it', async () => {
    const user = userEvent.setup();
    api.replyApproval.mockImplementation(
      async (chatId: string, requestId: string, body: Record<string, unknown>) =>
        receipt(String(body.operationId), 'once', chatId, requestId)
    );
    const view = renderWorkspace();
    await user.click(await screen.findByRole('button', { name: '允许一次' }));
    expect(await screen.findByText(/已提交，等待结果/)).toBeVisible();
    await waitFor(() =>
      expect(document.activeElement?.textContent).toContain('已提交，等待结果')
    );
    data.records = [approvalRecord({ status: 'replied' })];
    view.rerender(workspaceElement());
    await waitFor(() =>
      expect(screen.queryByRole('group', { name: '权限请求' })).toBeNull()
    );
    expect(
      document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.tagName
    ).toBe('停止当前轮');
  });

  it('does not reclaim focus after manual Stop disappears during a held response', async () => {
    const user = userEvent.setup();
    let resolveReply!: (value: ChatApprovalReplyReceipt) => void;
    api.replyApproval.mockImplementation(
      (_chatId: string, _requestId: string, body: Record<string, unknown>) =>
        new Promise<ChatApprovalReplyReceipt>((resolve) => {
          resolveReply = () =>
            resolve(receipt(String(body.operationId), body.decision as 'once' | 'reject'));
        })
    );
    const view = renderWorkspace();
    await user.click(await screen.findByRole('button', { name: '允许一次' }));
    await waitFor(() =>
      expect(document.activeElement?.textContent).toContain('正在提交审批')
    );
    const stop = screen.getByRole('button', { name: '停止当前轮' });
    stop.focus();
    data.chat = { ...chatValue, currentExecutionId: undefined, currentExecutionState: undefined };
    view.rerender(workspaceElement(data.chat));
    expect(screen.queryByRole('button', { name: '停止当前轮' })).toBeNull();
    resolveReply();
    expect(await screen.findByText(/已提交，等待结果/)).toBeVisible();
    expect(document.activeElement?.hasAttribute('data-approval-status')).toBe(false);
    expect(document.activeElement?.closest('.approval-card')).toBeNull();
  });

  it('rejects whitespace request ids before action or storage', () => {
    data.records = [approvalRecord({ requestId: '   ' })];
    renderWorkspace();
    expect(screen.queryByRole('button', { name: '允许一次' })).toBeNull();
    expect(
      setApprovalReplyIntent({
        chatId: CHAT_ID,
        inputId: INPUT_ID,
        executionId: EXECUTION_ID,
        requestId: '   ',
        operationId: 'abababab-abab-4bab-8bab-abababababab',
        decision: 'once',
        phase: 'submitting'
      })
    ).toBe(false);
    expect(getApprovalReplyIntent(CHAT_ID, EXECUTION_ID, '   ')).toBeNull();
  });

  it('restores a refused reason through real storage hydration', async () => {
    const operationId = 'acacacac-acac-4cac-8cac-acacacacacac';
    expect(
      setApprovalReplyIntent({
        chatId: CHAT_ID,
        inputId: INPUT_ID,
        executionId: EXECUTION_ID,
        requestId: REQUEST_ID,
        operationId,
        decision: 'once',
        phase: 'submitting'
      })
    ).toBe(true);
    expect(
      updateApprovalReplyIntent(
        CHAT_ID,
        EXECUTION_ID,
        REQUEST_ID,
        operationId,
        'refused',
        'approval_reply_conflict'
      )
    ).toBe(true);
    resetApprovalReplyIntentMemory();
    renderWorkspace();
    const card = await screen.findByRole('group', { name: '权限请求' });
    expect(within(card).getByText(/审批决定与原操作冲突/)).toBeVisible();
    expect(within(card).queryByRole('button', { name: '允许一次' })).toBeNull();
    expect(
      getApprovalReplyIntent(CHAT_ID, EXECUTION_ID, REQUEST_ID)
    ).toMatchObject({ phase: 'refused', reasonCode: 'approval_reply_conflict' });
  });

  it('does not lose focus when the same request moves from the main card to the supplementary card', async () => {
    const user = userEvent.setup();
    api.replyApproval.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const view = renderWorkspace();
    await user.click(await screen.findByRole('button', { name: '允许一次' }));
    expect(await screen.findByText(/结果未确认/)).toBeVisible();
    await waitFor(() =>
      expect(document.activeElement?.textContent).toContain('结果未确认')
    );

    data.records = [
      approvalRecord(),
      approvalRecord({ requestId: OTHER_REQUEST_ID, action: 'read' }, EXECUTION_ID, 2)
    ];
    view.rerender(workspaceElement());
    await screen.findByRole('group', { name: '审批提交状态' });
    await waitFor(() =>
      expect(
        document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.tagName
      ).toBe('停止当前轮')
    );
    expect(document.activeElement?.hasAttribute('data-approval-status')).toBe(false);
  });

  it('does not transfer focused approval action from A to B', async () => {
    const user = userEvent.setup();
    api.replyApproval.mockImplementation(
      async (chatId: string, requestId: string, body: Record<string, unknown>) =>
        receipt(String(body.operationId), 'once', chatId, requestId)
    );
    const view = renderWorkspace();
    const allow = await screen.findByRole('button', { name: '允许一次' });
    allow.focus();
    data.records = [
      approvalRecord(),
      approvalRecord({ requestId: OTHER_REQUEST_ID, action: 'read' }, EXECUTION_ID, 2)
    ];
    view.rerender(workspaceElement());
    const bCard = await screen.findByRole('group', { name: '权限请求' });
    const bKey = `${CHAT_ID}:${EXECUTION_ID}:${OTHER_REQUEST_ID}`;
    await user.keyboard('{Enter}');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(api.replyApproval).not.toHaveBeenCalled();
    expect(api.stop).not.toHaveBeenCalled();
    expect(api.submitInput).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(document.activeElement?.getAttribute('data-approval-card')).toBe(bKey)
    );
    expect(document.activeElement?.getAttribute('data-approval-primary')).toBe('true');
    expect(document.activeElement?.closest('button')).toBeNull();
    expect(bCard).toBeInTheDocument();

    const bAllow = screen
      .getAllByRole('button', { name: '允许一次' })
      .find((button) => button.closest('.approval-card') !== null);
    expect(bAllow).toBeDefined();
    if (bAllow !== undefined) await user.click(bAllow);
    expect(api.replyApproval).toHaveBeenCalledTimes(1);
    expect(api.replyApproval.mock.calls[0]?.[1]).toBe(OTHER_REQUEST_ID);
  });

  it('falls back to the composer input when Stop is disabled', async () => {
    const user = userEvent.setup();
    let resolveStop!: (value: unknown) => void;
    api.stop.mockImplementation(
      () => new Promise((resolve) => { resolveStop = resolve; })
    );
    api.replyApproval.mockImplementation(
      async (chatId: string, requestId: string, body: Record<string, unknown>) =>
        receipt(String(body.operationId), 'once', chatId, requestId)
    );
    const view = renderWorkspace();
    await user.click(await screen.findByRole('button', { name: '允许一次' }));
    const check = await screen.findByRole('button', { name: '核对状态' });
    const stop = screen.getByRole('button', { name: '停止当前轮' });
    await user.click(stop);
    await waitFor(() => expect(stop).toBeDisabled());
    check.focus();
    data.records = [approvalRecord({ status: 'replied' })];
    view.rerender(workspaceElement());
    await waitFor(() =>
      expect(screen.queryByRole('group', { name: '权限请求' })).toBeNull()
    );
    expect(document.activeElement?.getAttribute('aria-label')).toBe('给 审批角色 发消息');
    expect(api.replyApproval).toHaveBeenCalledTimes(1);
    resolveStop({ operationId: 'stop-operation', chatId: CHAT_ID, status: 'accepted' });
  });

  it('keeps A action/resources/message on the primary fallback card', async () => {
    const user = userEvent.setup();
    api.replyApproval.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const view = renderWorkspace();
    await user.click(await screen.findByRole('button', { name: '允许一次' }));
    expect(await screen.findByText(/结果未确认/)).toBeVisible();
    data.records = [
      approvalRecord(),
      approvalRecord({ requestId: '   ' }, EXECUTION_ID, 2)
    ];
    view.rerender(workspaceElement());
    const card = await screen.findByRole('group', { name: '权限请求' });
    expect(within(card).getByText(/动作：write/)).toBeVisible();
    expect(within(card).getByText(/范围：src\/example.ts/)).toBeVisible();
    expect(within(card).getByText(/允许写入这个文件吗/)).toBeVisible();
    expect(within(card).queryByRole('button', { name: '允许一次' })).toBeNull();
    expect(api.replyApproval).toHaveBeenCalledTimes(1);
  });

  it('does not expose actions for stale, terminal, archived, replied or missing evidence', async () => {
    data.chat = {
      ...chatValue,
      currentInputId: OTHER_INPUT_ID,
      currentExecutionState: 'waiting'
    };
    let view = renderWorkspace();
    expect(screen.queryByRole('button', { name: '允许一次' })).toBeNull();
    view.unmount();

    data.chat = { ...chatValue, currentExecutionState: 'succeeded' };
    view = renderWorkspace();
    expect(screen.queryByRole('button', { name: '允许一次' })).toBeNull();
    view.unmount();

    data.chat = { ...chatValue, status: 'archived' };
    view = renderWorkspace();
    expect(screen.queryByRole('button', { name: '允许一次' })).toBeNull();
    view.unmount();

    data.chat = chatValue;
    data.records = [approvalRecord({ status: 'replied' })];
    view = renderWorkspace();
    expect(screen.queryByRole('button', { name: '允许一次' })).toBeNull();
    view.unmount();

    data.records = [approvalRecord()];
    api.getExecution.mockResolvedValue(snapshot({ state: 'succeeded' }));
    view = renderWorkspace();
    await waitFor(() => expect(api.getExecution).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: '允许一次' })).toBeNull();
    view.unmount();

    data.records = [approvalRecord({}, OTHER_EXECUTION_ID)];
    view = renderWorkspace();
    expect(screen.queryByRole('button', { name: '允许一次' })).toBeNull();
    view.unmount();

    data.records = [
      approvalRecord(),
      {
        chatId: CHAT_ID,
        sequence: 2,
        kind: 'terminal',
        executionId: EXECUTION_ID,
        data: { outcome: 'succeeded' },
        createdAt: AT
      }
    ];
    view = renderWorkspace();
    expect(screen.queryByRole('button', { name: '允许一次' })).toBeNull();
    view.unmount();

    data.records = [approvalRecord()];
    api.getExecution.mockResolvedValue(
      snapshot({
        nativeSessionRef: { runtimeId: RUNTIME_ID, sessionId: 'ses_moved_elsewhere' }
      })
    );
    view = renderWorkspace();
    await waitFor(() => expect(api.getExecution).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: '允许一次' })).toBeNull();
    view.unmount();

    data.records = [];
    renderWorkspace();
    expect(screen.queryByRole('button', { name: '允许一次' })).toBeNull();
  });

  it('keeps distinct request identities and decisions in the intent store', () => {
    const firstOperation = '66666666-6666-4666-8666-666666666666';
    const secondOperation = '77777777-7777-4777-8777-777777777777';
    const base = {
      chatId: CHAT_ID,
      inputId: INPUT_ID,
      executionId: EXECUTION_ID,
      phase: 'submitting' as const
    };
    expect(
      setApprovalReplyIntent({
        ...base,
        requestId: REQUEST_ID,
        operationId: firstOperation,
        decision: 'once'
      })
    ).toBe(true);
    expect(
      setApprovalReplyIntent({
        ...base,
        requestId: OTHER_REQUEST_ID,
        operationId: secondOperation,
        decision: 'reject'
      })
    ).toBe(true);
    expect(getApprovalReplyIntent(CHAT_ID, EXECUTION_ID, REQUEST_ID)).toMatchObject({
      decision: 'once',
      operationId: firstOperation,
      phase: 'submitting'
    });
    expect(
      getApprovalReplyIntent(CHAT_ID, EXECUTION_ID, OTHER_REQUEST_ID)
    ).toMatchObject({ decision: 'reject', operationId: secondOperation, phase: 'submitting' });
    expect(
      setApprovalReplyIntent({
        ...base,
        requestId: REQUEST_ID,
        operationId: secondOperation,
        decision: 'reject'
      })
    ).toBe(false);
    expect(
      clearApprovalReplyIntent(CHAT_ID, EXECUTION_ID, REQUEST_ID, firstOperation)
    ).toBe(true);
    expect(getApprovalReplyIntent(CHAT_ID, EXECUTION_ID, REQUEST_ID)).toBeNull();
    expect(
      getApprovalReplyIntent(CHAT_ID, EXECUTION_ID, OTHER_REQUEST_ID)
    ).not.toBeNull();
    clearApprovalReplyIntent(
      CHAT_ID,
      EXECUTION_ID,
      OTHER_REQUEST_ID,
      secondOperation
    );
  });

  it('uses only the Chat-scoped route and exact JSON body', async () => {
    const actual = await vi.importActual<typeof import('../src/shared/api/client.js')>(
      '../src/shared/api/client.js'
    );
    const requestId = 'perm/web id';
    const operationId = '99999999-9999-4999-8999-999999999999';
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          data: {
            operationId,
            chatId: CHAT_ID,
            inputId: INPUT_ID,
            executionId: EXECUTION_ID,
            requestId,
            decision: 'once',
            status: 'accepted'
          }
        }),
        { status: 202, headers: { 'content-type': 'application/json' } }
      )
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      const result = await actual.chatApi.replyApproval(CHAT_ID, requestId, {
        operationId,
        executionId: EXECUTION_ID,
        expectedCurrentInputId: INPUT_ID,
        decision: 'once'
      });
      expect(result).toMatchObject({
        operationId,
        chatId: CHAT_ID,
        requestId,
        status: 'accepted'
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0]!;
      expect(url).toBe(
        `/api/chats/${CHAT_ID}/approvals/${encodeURIComponent(requestId)}/reply`
      );
      expect(String(url)).not.toContain('/api/executions/');
      expect(init).toMatchObject({ method: 'POST' });
      expect(JSON.parse(String(init?.body))).toEqual({
        operationId,
        executionId: EXECUTION_ID,
        expectedCurrentInputId: INPUT_ID,
        decision: 'once'
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('requires a 202 data envelope from the real approval client', async () => {
    const actual = await vi.importActual<typeof import('../src/shared/api/client.js')>(
      '../src/shared/api/client.js'
    );
    const body = {
      operationId: '99999999-9999-4999-8999-999999999999',
      executionId: EXECUTION_ID,
      expectedCurrentInputId: INPUT_ID,
      decision: 'once' as const
    };
    const run = async (status: number, payload: unknown) => {
      const fetchMock = vi.fn(async () =>
        new Response(JSON.stringify(payload), {
          status,
          headers: { 'content-type': 'application/json' }
        })
      );
      vi.stubGlobal('fetch', fetchMock);
      try {
        return await actual.chatApi.replyApproval(CHAT_ID, REQUEST_ID, body);
      } finally {
        vi.unstubAllGlobals();
      }
    };
    const data = receipt(body.operationId, 'once');
    await expect(run(200, { data })).rejects.toMatchObject({
      status: 200,
      reasonCode: 'approval_reply_unknown'
    });
    await expect(run(202, data)).rejects.toMatchObject({
      status: 202,
      reasonCode: 'approval_reply_unknown'
    });
    await expect(
      run(500, { error: 'approval_reply_conflict', message: 'server failed' })
    ).rejects.toMatchObject({
      status: 500,
      reasonCode: 'approval_reply_conflict'
    });
    await expect(run(202, { data })).resolves.toEqual(data);
  });

  it('validates the exact receipt identity and rejects void/mismatched shapes', () => {
    const intent = {
      chatId: CHAT_ID,
      inputId: INPUT_ID,
      executionId: EXECUTION_ID,
      requestId: REQUEST_ID,
      operationId: '88888888-8888-4888-8888-888888888888',
      decision: 'once' as const,
      phase: 'unknown' as const
    };
    expect(matchesApprovalReplyReceipt(receipt(intent.operationId, 'once'), intent)).toBe(true);
    expect(
      matchesApprovalReplyReceipt(
        receipt(intent.operationId, 'once', CHAT_ID, REQUEST_ID, 'unknown'),
        intent
      )
    ).toBe(true);
    expect(
      matchesApprovalReplyReceipt(
        { ...receipt(intent.operationId, 'once'), extra: true },
        intent
      )
    ).toBe(false);
    expect(
      matchesApprovalReplyReceipt(
        receipt(intent.operationId, 'once', CHAT_ID, OTHER_REQUEST_ID),
        intent
      )
    ).toBe(false);
    expect(matchesApprovalReplyReceipt(undefined, intent)).toBe(false);
  });
});
