// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, chatApi } from '../src/shared/api/client.js';
import { ChatWorkspace } from '../src/features/chat/ChatWorkspace.js';
import {
  boundaryForIntent,
  contextBoundarySettlement,
  findContextRestartCandidate,
  validateContextRestartReceipt
} from '../src/features/chat/contextRestart.js';
import {
  contextBoundaryEntries,
  mergeRecords
} from '../src/features/chat/chatRecords.js';
import {
  clearPendingSubmissions,
  setPendingSubmission
} from '../src/features/chat/pendingSubmissions.js';
import {
  clearContextRestartIntents,
  getContextRestartIntent,
  type ContextRestartIntent
} from '../src/features/chat/contextRestartIntent.js';
import type {
  ChatContextRestartReceipt,
  ChatInput,
  ChatRecord,
  ChatSummary,
  RoleSummary
} from '../src/features/chat/types.js';

const at = '2026-11-27T00:00:00.000Z';
const chatId = '11111111-1111-4111-8111-111111111111';
const roleId = '22222222-2222-4222-8222-222222222222';
const inputId = '33333333-3333-4333-8333-333333333333';
const operationId = '44444444-4444-4444-8444-444444444444';
const executionId = '55555555-5555-4555-8555-555555555555';
const storageKey = `workbench.chat-context-restart.v1:${chatId}`;

const role: RoleSummary = {
  roleId,
  name: '恢复角色',
  description: '',
  instructions: '',
  revision: 1,
  createdAt: at,
  updatedAt: at,
  archived: false,
  runtimeConfigId: undefined,
  model: { providerId: 'provider', modelId: 'synthetic' },
  thinking: { variant: 'max' },
  resources: [],
  missing: [],
  runnable: true
};

function pausedChat(overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    chatId,
    roleId,
    title: '上下文重开',
    status: 'active',
    queuePaused: true,
    directory: '/tmp/work',
    nativeSessionRef: { runtimeId: 'runtime-1', sessionId: 'ses-old' },
    settings: {},
    revision: 7,
    createdAt: at,
    updatedAt: at,
    ...overrides
  };
}

function rejectedInput(overrides: Partial<ChatInput> = {}): ChatInput {
  return {
    inputId,
    chatId,
    kind: 'message',
    text: '原消息',
    status: 'rejected',
    reasonCode: 'session_resume_not_found',
    queueOrder: 1,
    revision: 4,
    operationId,
    executionId,
    responsibleRole: { roleId, roleRevision: 1, runtimeId: 'runtime-1' },
    createdAt: at,
    updatedAt: at,
    ...overrides
  };
}

function boundaryRecord(
  sequence: number,
  overrides: Record<string, unknown> = {}
): ChatRecord {
  return {
    chatId,
    sequence,
    kind: 'chat.context_boundary',
    data: {
      operationId,
      unavailableInputId: inputId,
      unavailableExecutionId: executionId,
      roleId,
      runtimeId: 'runtime-1',
      directory: '/tmp/work',
      revision: 8,
      reasonCode: 'session_resume_not_found',
      queuePaused: true,
      queueResumed: false,
      next: 'explicit_input_and_resume',
      fromNativeSessionRef: {
        runtimeId: 'runtime-1',
        sessionId: 'ses-old'
      },
      ...overrides
    },
    createdAt: at
  };
}

function receipt(overrides: Partial<ChatContextRestartReceipt> = {}): ChatContextRestartReceipt {
  return {
    operationId,
    chatId,
    status: 'accepted',
    revision: 8,
    fromNativeSessionRef: { runtimeId: 'runtime-1', sessionId: 'ses-old' },
    unavailableInputId: inputId,
    unavailableExecutionId: executionId,
    boundarySequence: 12,
    roleId,
    runtimeId: 'runtime-1',
    directory: '/tmp/work',
    reasonCode: 'session_resume_not_found',
    queuePaused: true,
    next: 'explicit_input_and_resume',
    ...overrides
  };
}

let currentChat: ChatSummary;
let inputs: readonly ChatInput[];
let records: readonly ChatRecord[];
let restartCalls: Array<{ chatId: string; request: unknown }>;

function applyRestartedChat(next: Partial<ChatSummary> = {}): void {
  currentChat = {
    ...currentChat,
    revision: 8,
    nativeSessionRef: undefined,
    currentInputId: undefined,
    currentExecutionId: undefined,
    currentExecutionState: undefined,
    queuePaused: true,
    updatedAt: '2026-11-27T00:00:01.000Z',
    ...next
  };
}

function seedReloadedIntent(overrides: Partial<ContextRestartIntent> = {}): ContextRestartIntent {
  const value: ContextRestartIntent = {
    chatId,
    operationId,
    expectedRevision: 7,
    expectedNativeSessionRef: { runtimeId: 'runtime-1', sessionId: 'ses-old' },
    expectedDirectory: '/tmp/work',
    unavailableInputId: inputId,
    unavailableOperationId: operationId,
    roleId,
    phase: 'submitting',
    ...overrides
  };
  clearContextRestartIntents();
  window.sessionStorage.setItem(storageKey, JSON.stringify(value));
  return value;
}

beforeEach(() => {
  window.sessionStorage.clear();
  clearContextRestartIntents();
  clearPendingSubmissions();
  currentChat = pausedChat();
  inputs = [rejectedInput()];
  records = [];
  restartCalls = [];
  vi.spyOn(chatApi, 'getChat').mockImplementation(async () => currentChat);
  vi.spyOn(chatApi, 'listInputs').mockImplementation(async () => inputs);
  vi.spyOn(chatApi, 'getRecords').mockImplementation(async () => ({
    records,
    nextSequence: records.at(-1)?.sequence ?? 0,
    hasMore: false
  }));
  vi.spyOn(chatApi, 'getProjectContext').mockResolvedValue({ authorized: false });
  vi.spyOn(chatApi, 'getChatWorkspace').mockResolvedValue({
    chatId,
    status: 'ready',
    workspaceDirectory: '/tmp/work',
    directoryName: 'work',
    projectContextAuthorized: false,
    isGitRepo: false,
    git: null
  });
  vi.spyOn(chatApi, 'restartContext').mockImplementation(async (id, request) => {
    restartCalls.push({ chatId: id, request });
    return receipt();
  });
  vi.spyOn(chatApi, 'resume').mockResolvedValue({
    ...currentChat,
    queuePaused: false,
    revision: currentChat.revision + 1
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 })
    )
  );
});

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  clearContextRestartIntents();
  clearPendingSubmissions();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function Harness() {
  const [chat, setChat] = useState<ChatSummary>(currentChat);
  return (
    <ChatWorkspace
      chat={chat}
      role={role}
      roles={[role]}
      configs={[]}
      onChatChanged={setChat}
      onArchive={async () => undefined}
    />
  );
}

async function waitForAction(): Promise<HTMLButtonElement> {
  const action = await screen.findByRole('button', { name: '重新开始上下文…' });
  return action as HTMLButtonElement;
}

describe('context restart candidate', () => {
  it('uses the maximum queueOrder and requires every exact public fact', () => {
    const otherInputId = '66666666-6666-4666-8666-666666666666';
    const candidate = (
      chat: ChatSummary,
      rows: readonly ChatInput[],
      boundaryRows: readonly ChatRecord[] = [],
      options: { loaded: boolean; readError?: boolean } = { loaded: true }
    ) => findContextRestartCandidate(chat, rows, boundaryRows, options);

    expect(candidate(pausedChat(), [rejectedInput()]).status).toBe('available');
    expect(candidate(pausedChat(), [rejectedInput()], [], { loaded: false })).toMatchObject({
      status: 'unavailable',
      reason: 'loading'
    });
    expect(
      candidate(pausedChat(), [rejectedInput()], [], { loaded: true, readError: true })
    ).toMatchObject({ status: 'unavailable', reason: 'read_error' });
    expect(candidate(pausedChat({ status: 'archived' }), [rejectedInput()])).toMatchObject({
      status: 'unavailable',
      reason: 'archived'
    });
    expect(candidate(pausedChat({ queuePaused: false }), [rejectedInput()])).toMatchObject({
      status: 'unavailable',
      reason: 'not_paused'
    });
    expect(candidate(pausedChat({ currentInputId: inputId }), [rejectedInput()])).toMatchObject({
      status: 'unavailable',
      reason: 'current_work'
    });
    expect(
      candidate(pausedChat({ nativeSessionRef: undefined }), [rejectedInput()])
    ).toMatchObject({ status: 'unavailable', reason: 'no_native_session' });
    expect(candidate(pausedChat({ directory: undefined }), [rejectedInput()])).toMatchObject({
      status: 'unavailable',
      reason: 'missing_directory'
    });
    expect(
      candidate(pausedChat(), [{ ...rejectedInput(), status: 'pending' }])
    ).toMatchObject({ status: 'unavailable', reason: 'non_terminal_input' });
    expect(
      candidate(pausedChat(), [{ ...rejectedInput(), priority: true }])
    ).toMatchObject({ status: 'unavailable', reason: 'priority_control' });
    expect(
      candidate(pausedChat(), [
        { ...rejectedInput(), kind: 'directory_command', text: '/cd /tmp/work' }
      ])
    ).toMatchObject({ status: 'unavailable', reason: 'not_latest_message' });
    expect(
      candidate(pausedChat(), [
        rejectedInput(),
        {
          ...rejectedInput({ inputId: otherInputId, queueOrder: 2 }),
          status: 'succeeded',
          reasonCode: undefined
        }
      ])
    ).toMatchObject({ status: 'unavailable', reason: 'not_exact_missing' });
    const { operationId: _operationId, ...withoutOperation } = rejectedInput();
    expect(candidate(pausedChat(), [withoutOperation])).toMatchObject({
      status: 'unavailable',
      reason: 'missing_operation'
    });
    expect(
      candidate(pausedChat(), [
        {
          ...rejectedInput(),
          responsibleRole: undefined
        }
      ])
    ).toMatchObject({ status: 'unavailable', reason: 'missing_attribution' });
    expect(
      candidate(pausedChat(), [rejectedInput()], [boundaryRecord(12)])
    ).toMatchObject({ status: 'unavailable', reason: 'existing_boundary' });
  });
});

function restartExpectation(overrides: Record<string, unknown> = {}) {
  return {
    chatId,
    roleId,
    expectedRevision: 7,
    expectedNativeSessionRef: { runtimeId: 'runtime-1', sessionId: 'ses-old' },
    expectedDirectory: '/tmp/work',
    unavailableInputId: inputId,
    unavailableOperationId: operationId,
    operationId,
    ...overrides
  };
}

describe('context boundary settlement identity', () => {
  it('binds the boundary to the authoritative failed input and every known execution', () => {
    const expected = restartExpectation();
    const boundary = boundaryForIntent([boundaryRecord(12)], expected)!;
    expect(boundary).toBeDefined();
    expect(contextBoundarySettlement(boundary, expected, rejectedInput())).toBe(true);
    expect(
      contextBoundarySettlement(
        boundary,
        expected,
        rejectedInput({ executionId: '66666666-6666-4666-8666-666666666666' })
      )
    ).toBe(false);
    expect(
      contextBoundarySettlement(
        boundary,
        expected,
        rejectedInput({ operationId: '77777777-7777-4777-8777-777777777777' })
      )
    ).toBe(false);
    expect(
      contextBoundarySettlement(
        boundary,
        expected,
        { ...rejectedInput(), status: 'succeeded' }
      )
    ).toBe(false);
  });

  it('rejects a changed old reference, execution or receipt sequence instead of picking one row', () => {
    const expected = restartExpectation();
    expect(
      boundaryForIntent(
        [
          boundaryRecord(12, {
            fromNativeSessionRef: { runtimeId: 'runtime-1', sessionId: 'ses-other' }
          })
        ],
        expected
      )
    ).toBeUndefined();
    expect(
      boundaryForIntent(
        [boundaryRecord(12, { unavailableExecutionId: 'other-execution' })],
        restartExpectation({
          unavailableExecutionId: '66666666-6666-4666-8666-666666666666'
        })
      )
    ).toBeUndefined();
    expect(
      boundaryForIntent([boundaryRecord(12)], expected)
    ).toBeDefined();
    expect(
      boundaryForIntent([boundaryRecord(12)], restartExpectation({ boundarySequence: 13 }))
    ).toBeUndefined();
    expect(
      boundaryForIntent([], expected)
    ).toBeUndefined();
  });

  it('projects one proof per operation, rejects conflicting rows, and collapses identical duplicates', () => {
    const identical = [
      boundaryRecord(12, { operationId: 'operation-a' }),
      boundaryRecord(13, { operationId: 'operation-a' })
    ];
    expect(contextBoundaryEntries(identical, chatId).map((entry) => entry.sequence)).toEqual([
      12
    ]);
    const conflicting = [
      boundaryRecord(12, { operationId: 'operation-a' }),
      boundaryRecord(13, { operationId: 'operation-a', directory: '/tmp/other' })
    ];
    expect(contextBoundaryEntries(conflicting, chatId)).toEqual([]);
    const expected = restartExpectation({ operationId: 'operation-a' });
    expect(boundaryForIntent(conflicting, expected)).toBeUndefined();
  });

  it('requires the authoritative input execution identity before settlement', () => {
    const expected = restartExpectation();
    const boundary = boundaryForIntent([boundaryRecord(12)], expected)!;
    expect(
      contextBoundarySettlement(boundary, expected, rejectedInput(), receipt())
    ).toBe(true);
    expect(
      contextBoundarySettlement(
        boundary,
        expected,
        rejectedInput({ executionId: undefined }),
        receipt()
      )
    ).toBe(false);
    expect(
      contextBoundarySettlement(
        boundary,
        expected,
        rejectedInput({ executionId: undefined }),
        receipt({ boundarySequence: 13 })
      )
    ).toBe(false);
  });

  it('rejects a replay receipt whose sequence differs from the persisted receipt sequence', () => {
    const expected = restartExpectation({ boundarySequence: 12 });
    expect(validateContextRestartReceipt(receipt(), expected)).toBe(true);
    expect(
      validateContextRestartReceipt(receipt({ boundarySequence: 13 }), expected)
    ).toBe(false);
  });

  it('rejects a same-sequence valid boundary conflict merged from two observations', () => {
    const expected = restartExpectation({ boundarySequence: 12 });
    const conflictingObserved = boundaryRecord(12, {
      directory: '/tmp/other',
      unavailableExecutionId: '66666666-6666-4666-8666-666666666666',
      fromNativeSessionRef: { runtimeId: 'runtime-1', sessionId: 'ses-other' }
    });
    const matchingPage = boundaryRecord(12);
    const merged = mergeRecords([conflictingObserved], [matchingPage]);
    expect(boundaryForIntent(merged, expected)).toBeUndefined();
    expect(boundaryForIntent(mergeRecords(merged, [matchingPage]), expected)).toBeUndefined();
  });
});

describe('explicit context restart UI', () => {
  it('shows one paused-area action only for the exact failure and sends nothing until confirm', async () => {
    render(<Harness />);
    const action = await waitForAction();
    expect(getContextRestartIntent(chatId)).toBeNull();
    expect(chatApi.restartContext).not.toHaveBeenCalled();

    fireEvent.click(action);
    expect(
      await screen.findByRole('dialog', { name: '重新开始上下文？' })
    ).toBeVisible();
    expect(screen.getByText('/tmp/work')).toBeVisible();
    expect(screen.queryByText('ses-old')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '重新开始上下文？' })).not.toBeInTheDocument()
    );
    expect(chatApi.restartContext).not.toHaveBeenCalled();
  });

  it('persists the full request before one POST and settles only after matching boundary readback', async () => {
    const restart = vi
      .spyOn(chatApi, 'restartContext')
      .mockImplementation(async (id, request) => {
        restartCalls.push({ chatId: id, request });
        expect(getContextRestartIntent(chatId)).toMatchObject({
          operationId: request.operationId,
          phase: 'submitting',
          expectedRevision: 7,
          expectedNativeSessionRef: { runtimeId: 'runtime-1', sessionId: 'ses-old' },
          expectedDirectory: '/tmp/work',
          unavailableInputId: inputId
        });
        expect(JSON.parse(window.sessionStorage.getItem(storageKey)!)).toMatchObject({
          operationId: request.operationId,
          expectedRevision: 7,
          unavailableInputId: inputId
        });
        applyRestartedChat();
        records = [boundaryRecord(12, { operationId: request.operationId })];
        return receipt({ operationId: request.operationId });
      });

    render(<Harness />);
    const action = await waitForAction();
    fireEvent.click(action);
    await screen.findByRole('dialog', { name: '重新开始上下文？' });
    fireEvent.click(screen.getByRole('button', { name: '确认重新开始' }));
    await waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
    expect(restartCalls).toHaveLength(1);
    expect(restartCalls[0]!.request).toMatchObject({
      expectedRevision: 7,
      expectedNativeSessionRef: { runtimeId: 'runtime-1', sessionId: 'ses-old' },
      expectedDirectory: '/tmp/work',
      unavailableInputId: inputId
    });
    expect((restartCalls[0]!.request as { operationId: string }).operationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );
    await waitFor(() =>
      expect(screen.getByText(/上下文已重新开始；旧消息、附件和记录保留/)).toBeVisible()
    );
    expect(getContextRestartIntent(chatId)).toBeNull();
    expect(screen.getByText('上下文已重新开始')).toBeVisible();
    expect(screen.getAllByText(/旧消息、附件和记录保留/).length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain('ses-old');
    expect(screen.queryByRole('button', { name: '重新开始上下文…' })).not.toBeInTheDocument();
  });

  it('double activation during confirmation uses one operation and one POST', async () => {
    const restart = vi
      .spyOn(chatApi, 'restartContext')
      .mockImplementation(async (_id, request) => {
        applyRestartedChat();
        records = [boundaryRecord(12, { operationId: request.operationId })];
        return receipt({ operationId: request.operationId });
      });
    render(<Harness />);
    fireEvent.click(await waitForAction());
    const confirm = await screen.findByRole('button', { name: '确认重新开始' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
    expect(restart.mock.calls[0]![1].operationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );
  });

  it('does not send when the exact failure has no explicit directory', async () => {
    currentChat = pausedChat({ directory: undefined });
    render(<Harness />);
    await waitFor(() => expect(screen.getByText(/队列已暂停/)).toBeVisible());
    expect(screen.queryByRole('button', { name: '重新开始上下文…' })).not.toBeInTheDocument();
    expect(chatApi.restartContext).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '继续队列' })).toBeEnabled();
  });

  it('hides the action for incomplete attribution or current work', async () => {
    currentChat = pausedChat({ currentInputId: inputId });
    render(<Harness />);
    await waitFor(() => expect(screen.getByText(/队列已暂停/)).toBeVisible());
    expect(screen.queryByRole('button', { name: '重新开始上下文…' })).not.toBeInTheDocument();
    cleanup();

    currentChat = pausedChat({
      currentInputId: undefined,
      currentExecutionId: undefined,
      currentExecutionState: undefined
    });
    inputs = [
      rejectedInput({
        responsibleRole: { roleId: 'other-role', roleRevision: 1, runtimeId: 'runtime-1' }
      })
    ];
    render(<Harness />);
    await waitFor(() => expect(screen.getByText(/队列已暂停/)).toBeVisible());
    expect(screen.queryByRole('button', { name: '重新开始上下文…' })).not.toBeInTheDocument();
    expect(chatApi.restartContext).not.toHaveBeenCalled();
  });

  it('keeps an unconfirmed receipt as unknown readback and never retries automatically', async () => {
    vi.spyOn(chatApi, 'restartContext').mockResolvedValue(
      receipt({ operationId: '99999999-9999-4999-8999-999999999999' })
    );
    render(<Harness />);
    fireEvent.click(await waitForAction());
    fireEvent.click(await screen.findByRole('button', { name: '确认重新开始' }));
    await waitFor(() =>
      expect(screen.getByText(/重开回执与本地请求不一致；结果未确认/)).toBeVisible()
    );
    expect(chatApi.restartContext).toHaveBeenCalledTimes(1);
    expect(getContextRestartIntent(chatId)).toMatchObject({
      operationId: expect.any(String),
      phase: 'unknown'
    });
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: '核对原重开' }));
    await waitFor(() =>
      expect(screen.getByText(/尚未找到与原操作唯一匹配的上下文分界/)).toBeVisible()
    );
    expect(chatApi.restartContext).toHaveBeenCalledTimes(1);
    expect(getContextRestartIntent(chatId)?.phase).toBe('unknown');
  });

  it('reloads without a POST and replays only the persisted original request', async () => {
    seedReloadedIntent();
    render(<Harness />);
    await waitFor(() =>
      expect(screen.getByText(/重开结果未确认；原操作已保留/)).toBeVisible()
    );
    expect(screen.queryByRole('button', { name: '重新开始上下文…' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '继续队列' })).toBeDisabled();
    expect(chatApi.restartContext).not.toHaveBeenCalled();

    const restart = vi
      .spyOn(chatApi, 'restartContext')
      .mockImplementation(async (id, request) => {
        restartCalls.push({ chatId: id, request });
        applyRestartedChat();
        records = [boundaryRecord(12)];
        return receipt();
      });
    fireEvent.click(screen.getByRole('button', { name: '显式重放原重开' }));
    await waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
    expect(restartCalls[0]).toEqual({
      chatId,
      request: {
        operationId,
        expectedRevision: 7,
        expectedNativeSessionRef: { runtimeId: 'runtime-1', sessionId: 'ses-old' },
        expectedDirectory: '/tmp/work',
        unavailableInputId: inputId
      }
    });
    await waitFor(() => expect(getContextRestartIntent(chatId)).toBeNull());
  });

  it('clears only its own intent on a definitive 409 and preserves the draft', async () => {
    vi.spyOn(chatApi, 'restartContext').mockRejectedValue(
      new ApiError(409, 'control_pending', '仍有未完成的控制操作。')
    );
    render(<Harness />);
    const box = screen.getByRole('textbox', { name: '给 恢复角色 发消息' });
    fireEvent.change(box, { target: { value: '保留的草稿' } });
    fireEvent.click(await waitForAction());
    fireEvent.click(await screen.findByRole('button', { name: '确认重新开始' }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('仍有未完成的控制操作')
    );
    expect(getContextRestartIntent(chatId)).toBeNull();
    expect(screen.queryByText(/重开结果未确认/)).not.toBeInTheDocument();
    expect(box).toHaveValue('保留的草稿');
    expect(screen.getByRole('button', { name: '发送消息' })).toBeEnabled();
  });

  it('blocks empty resume after a proven boundary', async () => {
    applyRestartedChat();
    inputs = [];
    records = [boundaryRecord(12)];
    render(<Harness />);
    await waitFor(() => expect(screen.getByText(/队列已暂停/)).toBeVisible());
    expect(screen.getByRole('button', { name: '继续队列' })).toBeDisabled();
    expect(chatApi.resume).not.toHaveBeenCalled();
  });

  it('allows explicit resume when an ordinary pending input follows the boundary', async () => {
    applyRestartedChat();
    records = [boundaryRecord(12)];
    inputs = [
      {
        ...rejectedInput(),
        status: 'pending',
        revision: 5,
        reasonCode: undefined
      }
    ];
    render(<Harness />);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '继续队列' })).toBeEnabled()
    );
    fireEvent.click(screen.getByRole('button', { name: '继续队列' }));
    await waitFor(() => expect(chatApi.resume).toHaveBeenCalledTimes(1));
  });

  it('cancels without a POST when the failure evidence changes while the dialog is open', async () => {
    render(<Harness />);
    fireEvent.click(await waitForAction());
    await screen.findByRole('dialog', { name: '重新开始上下文？' });
    currentChat = pausedChat({ revision: 8 });
    fireEvent.click(screen.getByRole('button', { name: '确认重新开始' }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        '聊天或原失败证据在确认前已变化；未发送请求。'
      )
    );
    expect(chatApi.restartContext).not.toHaveBeenCalled();
    expect(getContextRestartIntent(chatId)).toBeNull();
  });

  it('keeps an execution-identity mismatch unconfirmed instead of synthesizing success', async () => {
    vi.spyOn(chatApi, 'restartContext').mockImplementation(async (_id, request) =>
      receipt({
        operationId: request.operationId,
        unavailableExecutionId: '66666666-6666-4666-8666-666666666666'
      })
    );
    render(<Harness />);
    fireEvent.click(await waitForAction());
    fireEvent.click(await screen.findByRole('button', { name: '确认重新开始' }));
    await waitFor(() =>
      expect(screen.getByText(/重开回执与本地请求不一致；结果未确认/)).toBeVisible()
    );
    expect(chatApi.restartContext).toHaveBeenCalledTimes(1);
    expect(getContextRestartIntent(chatId)?.phase).toBe('unknown');
    expect(screen.queryByText('上下文已重新开始')).not.toBeInTheDocument();
  });

  it('does not settle on a boundary with another operation or directory', async () => {
    vi.spyOn(chatApi, 'restartContext').mockImplementation(async (_id, request) => {
      records = [
        boundaryRecord(12, {
          operationId: '66666666-6666-4666-8666-666666666666',
          directory: '/tmp/other'
        })
      ];
      return receipt({ operationId: request.operationId });
    });
    render(<Harness />);
    fireEvent.click(await waitForAction());
    fireEvent.click(await screen.findByRole('button', { name: '确认重新开始' }));
    await waitFor(() =>
      expect(
        screen.getByText(/尚未找到与原操作唯一匹配的上下文分界/)
      ).toBeVisible()
    );
    expect(getContextRestartIntent(chatId)?.phase).toBe('awaiting_readback');
    expect(screen.queryByText('上下文已重新开始')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '核对原重开' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '核对原重开' })).toBeEnabled());
    expect(chatApi.restartContext).toHaveBeenCalledTimes(1);
  });

  it('settles the matching historical boundary when the Chat has already moved to a higher revision', async () => {
    vi.spyOn(chatApi, 'restartContext').mockImplementation(async (_id, request) => {
      applyRestartedChat({
        revision: 9,
        nativeSessionRef: { runtimeId: 'runtime-1', sessionId: 'ses-new' },
        queuePaused: false
      });
      records = [boundaryRecord(12, { operationId: request.operationId })];
      return receipt({ operationId: request.operationId });
    });
    render(<Harness />);
    fireEvent.click(await waitForAction());
    fireEvent.click(await screen.findByRole('button', { name: '确认重新开始' }));
    await waitFor(() =>
      expect(screen.getByText(/上下文已重新开始；旧消息、附件和记录保留/)).toBeVisible()
    );
    expect(getContextRestartIntent(chatId)).toBeNull();
    expect(screen.getByText('上下文已重新开始')).toBeVisible();
    expect(screen.queryByText('ses-new')).not.toBeInTheDocument();
  });

  it('hides and refuses a restart while this tab still owns a pending submission', async () => {
    const pendingId = '66666666-6666-4666-8666-666666666666';
    render(<Harness />);
    fireEvent.click(await waitForAction());
    await screen.findByRole('dialog', { name: '重新开始上下文？' });
    setPendingSubmission(chatId, {
      inputId: pendingId,
      snapshot: '本页已有未完成提交',
      phase: 'submitting',
      draftRevision: 0
    });
    fireEvent.click(screen.getByRole('button', { name: '确认重新开始' }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        '本页仍有未完成的提交或控制；未发送请求。'
      )
    );
    expect(chatApi.restartContext).not.toHaveBeenCalled();
    expect(getContextRestartIntent(chatId)).toBeNull();
    expect(
      screen.queryByRole('button', { name: '重新开始上下文…' })
    ).not.toBeInTheDocument();
  });

  it('rejects a confirmation readback that is behind already observed inputs and records', async () => {
    const pendingId = '77777777-7777-4777-8777-777777777777';
    const pendingText = '已观察到的排队消息';
    const pendingInput: ChatInput = {
      ...rejectedInput({ inputId: pendingId, queueOrder: 2, revision: 2 }),
      text: pendingText,
      status: 'pending',
      reasonCode: undefined,
      executionId: undefined
    };
    let inputCalls = 0;
    vi.spyOn(chatApi, 'listInputs').mockImplementation(async () => {
      inputCalls += 1;
      if (inputCalls === 3) return [rejectedInput(), pendingInput];
      return [rejectedInput()];
    });
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(next) {
        controller = next;
      }
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(stream, { status: 200 }))
    );
    render(<Harness />);
    await waitForAction();
    fireEvent.click(screen.getByRole('button', { name: '重新开始上下文…' }));
    await screen.findByRole('dialog', { name: '重新开始上下文？' });
    await act(async () => {
      controller.enqueue(
        encoder.encode(
          `id: 1\ndata: ${JSON.stringify({
            chatId,
            sequence: 1,
            kind: 'input.submitted',
            data: { inputId: pendingId },
            createdAt: at
          })}\n\n`
        )
      );
    });
    await waitFor(() => expect(inputCalls).toBeGreaterThanOrEqual(3));
    await screen.findByText(pendingText, undefined, { timeout: 5000 });
    fireEvent.click(screen.getByRole('button', { name: '确认重新开始' }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        '确认前读取聊天失败，未发送请求'
      )
    );
    expect(screen.getByRole('alert')).toHaveTextContent('回读落后');
    expect(
      screen.queryByRole('dialog', { name: '重新开始上下文？' })
    ).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('alert')).toHaveFocus());
    expect(chatApi.restartContext).not.toHaveBeenCalled();
    expect(getContextRestartIntent(chatId)).toBeNull();
  });

  it('refreshes the failed input when a context boundary arrives over SSE', async () => {
    let inputCalls = 0;
    vi.spyOn(chatApi, 'listInputs').mockImplementation(async () => {
      inputCalls += 1;
      if (inputCalls === 1) return [rejectedInput()];
      return [
        {
          ...rejectedInput(),
          text: '边界后的权威输入',
          revision: 5,
          executionId: '77777777-7777-4777-8777-777777777777'
        }
      ];
    });
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(next) {
        controller = next;
      }
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(stream, { status: 200 }))
    );
    render(<Harness />);
    await waitFor(() => expect(screen.getByText('原消息')).toBeVisible());
    await act(async () => {
      controller.enqueue(
        encoder.encode(
          `id: 1\ndata: ${JSON.stringify(boundaryRecord(1))}\n\n`
        )
      );
    });
    await waitFor(() => expect(inputCalls).toBeGreaterThanOrEqual(2));
    await waitFor(() =>
      expect(screen.getByText('边界后的权威输入')).toBeVisible()
    );
    expect(screen.queryByText('原消息')).not.toBeInTheDocument();
  });

  it('rejects a confirmation page whose records contain an input missing from its input page', async () => {
    const pendingId = '88888888-8888-4888-8888-888888888888';
    let recordCalls = 0;
    vi.spyOn(chatApi, 'getRecords').mockImplementation(async () => {
      recordCalls += 1;
      return {
        records:
          recordCalls >= 3
            ? [
                {
                  chatId,
                  sequence: 1,
                  kind: 'input.submitted',
                  data: { inputId: pendingId },
                  createdAt: at
                }
              ]
            : [],
        nextSequence: recordCalls >= 3 ? 1 : 0,
        hasMore: false
      };
    });
    render(<Harness />);
    fireEvent.click(await waitForAction());
    await screen.findByRole('dialog', { name: '重新开始上下文？' });
    fireEvent.click(screen.getByRole('button', { name: '确认重新开始' }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        '确认前读取聊天失败，未发送请求'
      )
    );
    expect(screen.getByRole('alert')).toHaveTextContent(
      '记录中的输入尚未出现在输入页'
    );
    expect(chatApi.restartContext).not.toHaveBeenCalled();
    expect(getContextRestartIntent(chatId)).toBeNull();
  });

  it('shows the disabled resume reason in the paused status', async () => {
    applyRestartedChat();
    records = [boundaryRecord(12)];
    inputs = [
      {
        ...rejectedInput({ queueOrder: 2, revision: 2 }),
        kind: 'directory_command',
        text: '/cd /tmp/next',
        status: 'pending',
        reasonCode: undefined
      }
    ];
    render(<Harness />);
    await waitFor(() => expect(screen.getByText(/队列已暂停/)).toBeVisible());
    expect(
      screen.getByText(/目录命令在最前；请先处理或撤回该命令/)
    ).toBeVisible();
    expect(screen.getByRole('button', { name: '继续队列' })).toBeDisabled();
  });

  it('returns focus to the trigger on Escape without sending', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const action = await waitForAction();
    action.focus();
    await user.click(action);
    expect(await screen.findByRole('dialog', { name: '重新开始上下文？' })).toBeVisible();
    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '重新开始上下文？' })).not.toBeInTheDocument()
    );
    await waitFor(() => expect(document.activeElement).toBe(action));
    expect(chatApi.restartContext).not.toHaveBeenCalled();
  });

  it('blocks settlement when SSE observed a conflicting valid boundary at the same sequence as the readback page', async () => {
    applyRestartedChat();
    inputs = [rejectedInput()];
    seedReloadedIntent({
      phase: 'awaiting_readback',
      boundarySequence: 12,
      unavailableExecutionId: executionId
    });
    const anchorRecord: ChatRecord = {
      chatId,
      sequence: 11,
      kind: 'input.submitted',
      data: { inputId },
      createdAt: at
    };
    const conflictingSseBoundary = boundaryRecord(12, {
      directory: '/tmp/other',
      unavailableExecutionId: '66666666-6666-4666-8666-666666666666',
      fromNativeSessionRef: { runtimeId: 'runtime-1', sessionId: 'ses-other' }
    });
    const matchingPageBoundary = boundaryRecord(12);
    let recordCalls = 0;
    vi.spyOn(chatApi, 'getRecords').mockImplementation(async () => {
      recordCalls += 1;
      if (recordCalls === 1) {
        return { records: [anchorRecord], nextSequence: 11, hasMore: false };
      }
      return {
        records: [anchorRecord, matchingPageBoundary],
        nextSequence: 12,
        hasMore: false
      };
    });
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(next) {
        controller = next;
      }
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(stream, { status: 200 }))
    );

    render(<Harness />);
    const checkButton = await screen.findByRole('button', { name: '核对原重开' });
    await act(async () => {
      controller.enqueue(
        encoder.encode(
          `id: 12\ndata: ${JSON.stringify(conflictingSseBoundary)}\n\n`
        )
      );
    });
    await screen.findByLabelText('上下文分界');

    fireEvent.click(checkButton);
    await waitFor(() => expect(recordCalls).toBeGreaterThanOrEqual(2));
    await waitFor(() =>
      expect(
        screen.getByText(/尚未找到与原操作唯一匹配的上下文分界/)
      ).toBeVisible()
    );
    expect(
      screen.queryByText(/上下文已重新开始；旧消息、附件和记录保留/)
    ).not.toBeInTheDocument();
    expect(getContextRestartIntent(chatId)).not.toBeNull();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '继续队列' })).toBeDisabled();
    expect(chatApi.restartContext).not.toHaveBeenCalled();
  });

  it('keeps a same-sequence boundary conflict sticky across consecutive settlement readbacks', async () => {
    applyRestartedChat();
    inputs = [rejectedInput()];
    seedReloadedIntent({
      phase: 'awaiting_readback',
      boundarySequence: 12,
      unavailableExecutionId: executionId
    });
    const anchorRecord: ChatRecord = {
      chatId,
      sequence: 11,
      kind: 'input.submitted',
      data: { inputId },
      createdAt: at
    };
    const matchingBoundary = boundaryRecord(12);
    const conflictingBoundary = boundaryRecord(12, {
      directory: '/tmp/other',
      unavailableExecutionId: '66666666-6666-4666-8666-666666666666'
    });
    let recordCalls = 0;
    vi.spyOn(chatApi, 'getRecords').mockImplementation(async () => {
      recordCalls += 1;
      if (recordCalls === 1) {
        return { records: [anchorRecord], nextSequence: 11, hasMore: false };
      }
      if (recordCalls === 2) {
        return {
          records: [anchorRecord, conflictingBoundary],
          nextSequence: 12,
          hasMore: false
        };
      }
      return {
        records: [anchorRecord, matchingBoundary],
        nextSequence: 12,
        hasMore: false
      };
    });
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(next) {
        controller = next;
      }
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(stream, { status: 200 }))
    );

    render(<Harness />);
    const checkButton = await screen.findByRole('button', { name: '核对原重开' });
    await act(async () => {
      controller.enqueue(
        encoder.encode(`id: 12\ndata: ${JSON.stringify(matchingBoundary)}\n\n`)
      );
    });
    await screen.findByLabelText('上下文分界');

    fireEvent.click(checkButton);
    await waitFor(() => expect(recordCalls).toBeGreaterThanOrEqual(2));
    await waitFor(() =>
      expect(
        screen.getByText(/尚未找到与原操作唯一匹配的上下文分界/)
      ).toBeVisible()
    );
    expect(getContextRestartIntent(chatId)).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '核对原重开' }));
    await waitFor(() => expect(recordCalls).toBeGreaterThanOrEqual(3));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '核对原重开' })).toBeEnabled()
    );
    expect(
      screen.queryByText(/上下文已重新开始；旧消息、附件和记录保留/)
    ).not.toBeInTheDocument();
    expect(getContextRestartIntent(chatId)).not.toBeNull();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
    expect(chatApi.restartContext).not.toHaveBeenCalled();
  });

  it('preserves an observed valid boundary when a subsequent settlement page repeats its sequence with malformed data', async () => {
    applyRestartedChat();
    inputs = [rejectedInput()];
    seedReloadedIntent({
      phase: 'awaiting_readback',
      boundarySequence: 12,
      unavailableExecutionId: executionId
    });
    const anchorRecord: ChatRecord = {
      chatId,
      sequence: 11,
      kind: 'input.submitted',
      data: { inputId },
      createdAt: at
    };
    const validBoundary = boundaryRecord(12);
    const malformedPageBoundary = boundaryRecord(12, { directory: '' });
    let recordCalls = 0;
    vi.spyOn(chatApi, 'getRecords').mockImplementation(async () => {
      recordCalls += 1;
      if (recordCalls === 1) {
        return { records: [anchorRecord], nextSequence: 11, hasMore: false };
      }
      return {
        records: [anchorRecord, malformedPageBoundary],
        nextSequence: 12,
        hasMore: false
      };
    });
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(next) {
        controller = next;
      }
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(stream, { status: 200 }))
    );

    render(<Harness />);
    const checkButton = await screen.findByRole('button', { name: '核对原重开' });
    await act(async () => {
      controller.enqueue(
        encoder.encode(`id: 12\ndata: ${JSON.stringify(validBoundary)}\n\n`)
      );
    });
    await screen.findByLabelText('上下文分界');

    fireEvent.click(checkButton);
    await waitFor(() => expect(getContextRestartIntent(chatId)).toBeNull());
    expect(
      screen.getByText(/上下文已重新开始；旧消息、附件和记录保留/)
    ).toBeVisible();
    expect(chatApi.restartContext).not.toHaveBeenCalled();
  });

  it('does not settle via read-only check until the authoritative failed input has its executionId', async () => {
    applyRestartedChat();
    inputs = [rejectedInput({ executionId: undefined })];
    records = [boundaryRecord(12)];
    seedReloadedIntent({ phase: 'unknown' });

    render(<Harness />);
    const checkButton = await screen.findByRole('button', { name: '核对原重开' });
    fireEvent.click(checkButton);
    await waitFor(() =>
      expect(
        screen.getByText(/尚未找到与原操作唯一匹配的上下文分界/)
      ).toBeVisible()
    );
    expect(getContextRestartIntent(chatId)).not.toBeNull();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '继续队列' })).toBeDisabled();
    expect(chatApi.restartContext).not.toHaveBeenCalled();

    inputs = [rejectedInput({ executionId })];
    fireEvent.click(screen.getByRole('button', { name: '核对原重开' }));
    await waitFor(() => expect(getContextRestartIntent(chatId)).toBeNull());
    expect(
      screen.getByText(/上下文已重新开始；旧消息、附件和记录保留/)
    ).toBeVisible();
    expect(chatApi.restartContext).not.toHaveBeenCalled();
  });

  it('rejects a replay receipt that changes the persisted boundary sequence and settles on the original sequence', async () => {
    applyRestartedChat();
    inputs = [rejectedInput()];
    records = [boundaryRecord(13)];
    seedReloadedIntent({
      phase: 'unknown',
      boundarySequence: 12,
      unavailableExecutionId: executionId
    });
    const restart = vi
      .spyOn(chatApi, 'restartContext')
      .mockResolvedValueOnce(receipt({ boundarySequence: 13 }))
      .mockImplementationOnce(async () => {
        records = [boundaryRecord(12)];
        return receipt({ boundarySequence: 12 });
      });

    render(<Harness />);
    const replayButton = await screen.findByRole('button', { name: '显式重放原重开' });
    fireEvent.click(replayButton);
    await waitFor(() =>
      expect(
        screen.getByText(/重开回执与本地请求不一致；结果未确认/)
      ).toBeVisible()
    );
    expect(restart).toHaveBeenCalledTimes(1);
    expect(getContextRestartIntent(chatId)).toMatchObject({
      operationId,
      boundarySequence: 12,
      phase: 'unknown'
    });
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '继续队列' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: '显式重放原重开' }));
    await waitFor(() => expect(getContextRestartIntent(chatId)).toBeNull());
    expect(restart).toHaveBeenCalledTimes(2);
    expect(
      screen.getByText(/上下文已重新开始；旧消息、附件和记录保留/)
    ).toBeVisible();
  });

  it('closes the dialog and focuses the readable alert after keyboard confirmation fails on a stale readback', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const action = await waitForAction();
    await user.click(action);
    await screen.findByRole('dialog', { name: '重新开始上下文？' });
    currentChat = pausedChat({ revision: 8 });
    const confirmButton = screen.getByRole('button', { name: '确认重新开始' });
    confirmButton.focus();
    await user.keyboard('{Enter}');
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        '聊天或原失败证据在确认前已变化；未发送请求。'
      )
    );
    expect(
      screen.queryByRole('dialog', { name: '重新开始上下文？' })
    ).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('alert')).toHaveFocus());
    expect(chatApi.restartContext).not.toHaveBeenCalled();
    expect(getContextRestartIntent(chatId)).toBeNull();
  });

  it('blocks settlement across another sequence when SSE and readback conflicted for the same operation without a known receipt sequence', async () => {
    applyRestartedChat();
    inputs = [rejectedInput()];
    seedReloadedIntent({ phase: 'unknown' });
    const anchorRecord: ChatRecord = {
      chatId,
      sequence: 11,
      kind: 'input.submitted',
      data: { inputId },
      createdAt: at
    };
    const sseConflictingAt12 = boundaryRecord(12, {
      unavailableExecutionId: '66666666-6666-4666-8666-666666666666'
    });
    const pageMatchingAt12 = boundaryRecord(12);
    const pageMatchingAt13 = boundaryRecord(13);
    let recordCalls = 0;
    vi.spyOn(chatApi, 'getRecords').mockImplementation(async () => {
      recordCalls += 1;
      if (recordCalls === 1) {
        return { records: [anchorRecord], nextSequence: 11, hasMore: false };
      }
      return {
        records: [anchorRecord, pageMatchingAt12, pageMatchingAt13],
        nextSequence: 13,
        hasMore: false
      };
    });
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(next) {
        controller = next;
      }
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(stream, { status: 200 }))
    );

    render(<Harness />);
    const checkButton = await screen.findByRole('button', { name: '核对原重开' });
    await act(async () => {
      controller.enqueue(
        encoder.encode(`id: 12\ndata: ${JSON.stringify(sseConflictingAt12)}\n\n`)
      );
    });
    await screen.findByLabelText('上下文分界');

    fireEvent.click(checkButton);
    await waitFor(() => expect(recordCalls).toBeGreaterThanOrEqual(2));
    await waitFor(() =>
      expect(
        screen.getByText(/尚未找到与原操作唯一匹配的上下文分界/)
      ).toBeVisible()
    );
    expect(
      screen.queryByText(/上下文已重新开始；旧消息、附件和记录保留/)
    ).not.toBeInTheDocument();
    expect(getContextRestartIntent(chatId)).not.toBeNull();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '继续队列' })).toBeDisabled();
    expect(chatApi.restartContext).not.toHaveBeenCalled();
  });

  it('preserves an observed valid boundary when a readback page returns an external literal data.conflict payload', async () => {
    applyRestartedChat();
    inputs = [rejectedInput()];
    seedReloadedIntent({
      phase: 'awaiting_readback',
      boundarySequence: 12,
      unavailableExecutionId: executionId
    });
    const anchorRecord: ChatRecord = {
      chatId,
      sequence: 11,
      kind: 'input.submitted',
      data: { inputId },
      createdAt: at
    };
    const validBoundary = boundaryRecord(12);
    const spoofedConflictPage: ChatRecord = {
      chatId,
      sequence: 12,
      kind: 'chat.context_boundary',
      data: { conflict: true },
      createdAt: at
    };
    let recordCalls = 0;
    vi.spyOn(chatApi, 'getRecords').mockImplementation(async () => {
      recordCalls += 1;
      if (recordCalls === 1) {
        return { records: [anchorRecord], nextSequence: 11, hasMore: false };
      }
      return {
        records: [anchorRecord, spoofedConflictPage],
        nextSequence: 12,
        hasMore: false
      };
    });
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(next) {
        controller = next;
      }
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(stream, { status: 200 }))
    );

    render(<Harness />);
    const checkButton = await screen.findByRole('button', { name: '核对原重开' });
    await act(async () => {
      controller.enqueue(
        encoder.encode(`id: 12\ndata: ${JSON.stringify(validBoundary)}\n\n`)
      );
    });
    await screen.findByLabelText('上下文分界');

    fireEvent.click(checkButton);
    await waitFor(() => expect(getContextRestartIntent(chatId)).toBeNull());
    expect(
      screen.getByText(/上下文已重新开始；旧消息、附件和记录保留/)
    ).toBeVisible();
    expect(screen.getByLabelText('上下文分界')).toBeVisible();
    expect(chatApi.restartContext).not.toHaveBeenCalled();
  });
});
