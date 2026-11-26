// @vitest-environment jsdom
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useChatData } from '../src/features/chat/useChatData.js';
import { chatApi } from '../src/shared/api/client.js';
import type { ChatInput, ChatRecord, ChatSummary } from '../src/features/chat/types.js';

const chat: ChatSummary = {
  chatId: 'chat-1',
  roleId: 'role-1',
  title: '测试聊天',
  status: 'active',
  queuePaused: false,
  settings: {},
  revision: 1,
  createdAt: '2026-11-18T00:00:00.000Z',
  updatedAt: '2026-11-18T00:00:00.000Z'
};

function record(sequence: number): ChatRecord {
  return {
    chatId: 'chat-1',
    sequence,
    kind: 'terminal',
    data: { outcome: 'succeeded' },
    createdAt: '2026-11-18T00:00:00.000Z'
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function directoryRecord(sequence: number, toDirectory: string): ChatRecord {
  return {
    chatId: 'chat-1',
    sequence,
    kind: 'directory.reconciled',
    data: { toDirectory },
    createdAt: '2026-11-18T00:00:00.000Z'
  };
}

function roleSwitchedRecord(sequence: number): ChatRecord {
  return {
    chatId: 'chat-1',
    sequence,
    kind: 'chat.role_switched',
    data: {
      operationId: 'operation-1',
      fromRoleId: 'role-1',
      toRoleId: 'role-2',
      fromRevision: 1,
      revision: 2
    },
    createdAt: '2026-11-18T00:00:02.000Z'
  };
}

function inputSucceededRecord(sequence: number): ChatRecord {
  return {
    chatId: 'chat-1',
    sequence,
    kind: 'input.succeeded',
    executionId: 'exec-1',
    data: { inputId: 'input-1', status: 'succeeded' },
    createdAt: '2026-11-18T00:00:01.000Z'
  };
}

function directoryInput(inputId: string): ChatInput {
  return {
    chatId: 'chat-1',
    inputId,
    kind: 'directory_command',
    text: '/cd ../next',
    status: 'pending',
    queueOrder: 1,
    revision: 1,
    createdAt: '2026-11-18T00:00:00.000Z',
    updatedAt: '2026-11-18T00:00:00.000Z'
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('authoritative chat readback', () => {
  it('refreshes chat after a directory.reconciled record arrives', async () => {
    const nextChat: ChatSummary = {
      ...chat,
      directory: '/authorized/next',
      updatedAt: '2026-11-18T00:00:02.000Z'
    };
    let chatCalls = 0;
    vi.spyOn(chatApi, 'getChat').mockImplementation(async () => {
      chatCalls += 1;
      return chatCalls === 1 ? chat : nextChat;
    });
    vi.spyOn(chatApi, 'listInputs').mockResolvedValue([]);
    vi.spyOn(chatApi, 'getRecords').mockResolvedValue({
      records: [],
      nextSequence: 0,
      hasMore: false
    });
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `id: 1\ndata: ${JSON.stringify(directoryRecord(1, '/authorized/next'))}\n\n`
          )
        );
      }
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, { status: 200 })));

    const hook = renderHook(() => useChatData('chat-1', chat, vi.fn()));
    await waitFor(() => expect(chatCalls).toBeGreaterThanOrEqual(2));
    await waitFor(() =>
      expect(hook.result.current.chat.directory).toBe('/authorized/next')
    );
    hook.unmount();
  });

  it('refreshes the authoritative chat when a chat.role_switched record arrives', async () => {
    const nextChat: ChatSummary = {
      ...chat,
      roleId: 'role-2',
      revision: 2,
      updatedAt: '2026-11-18T00:00:02.000Z'
    };
    let chatCalls = 0;
    let inputCalls = 0;
    const onChatChanged = vi.fn();
    vi.spyOn(chatApi, 'getChat').mockImplementation(async () => {
      chatCalls += 1;
      return chatCalls === 1 ? chat : nextChat;
    });
    vi.spyOn(chatApi, 'listInputs').mockImplementation(async () => {
      inputCalls += 1;
      return [];
    });
    vi.spyOn(chatApi, 'getRecords').mockResolvedValue({
      records: [],
      nextSequence: 0,
      hasMore: false
    });
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `id: 1\ndata: ${JSON.stringify(roleSwitchedRecord(1))}\n\n`
          )
        );
      }
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, { status: 200 })));

    const hook = renderHook(() => useChatData('chat-1', chat, onChatChanged));
    await waitFor(() => expect(chatCalls).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(hook.result.current.chat.roleId).toBe('role-2'));
    expect(inputCalls).toBe(1);
    hook.unmount();
  });

  it('refreshes the authoritative chat when the initial record page contains chat.role_switched', async () => {
    const nextChat: ChatSummary = {
      ...chat,
      roleId: 'role-2',
      revision: 2,
      updatedAt: '2026-11-18T00:00:02.000Z'
    };
    let chatCalls = 0;
    let inputCalls = 0;
    const onChatChanged = vi.fn();
    vi.spyOn(chatApi, 'getChat').mockImplementation(async () => {
      chatCalls += 1;
      return chatCalls === 1 ? chat : nextChat;
    });
    vi.spyOn(chatApi, 'listInputs').mockImplementation(async () => {
      inputCalls += 1;
      return [];
    });
    vi.spyOn(chatApi, 'getRecords').mockResolvedValue({
      records: [roleSwitchedRecord(1)],
      nextSequence: 1,
      hasMore: false
    });
    const hook = renderHook(() => useChatData('chat-1', chat, onChatChanged));
    await waitFor(() => expect(chatCalls).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(hook.result.current.chat.roleId).toBe('role-2'));
    expect(inputCalls).toBe(1);
    hook.unmount();
  });

  it('keeps an input refresh when a role event shares the same batch', async () => {
    const nextChat: ChatSummary = {
      ...chat,
      roleId: 'role-2',
      revision: 2,
      updatedAt: '2026-11-18T00:00:02.000Z'
    };
    let chatCalls = 0;
    let inputCalls = 0;
    const onChatChanged = vi.fn();
    vi.spyOn(chatApi, 'getChat').mockImplementation(async () => {
      chatCalls += 1;
      return nextChat;
    });
    vi.spyOn(chatApi, 'listInputs').mockImplementation(async () => {
      inputCalls += 1;
      return [];
    });
    vi.spyOn(chatApi, 'getRecords').mockResolvedValue({
      records: [],
      nextSequence: 0,
      hasMore: false
    });
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `id: 1\ndata: ${JSON.stringify(inputSucceededRecord(1))}\n\n` +
              `id: 2\ndata: ${JSON.stringify(roleSwitchedRecord(2))}\n\n`
          )
        );
      }
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, { status: 200 })));

    const hook = renderHook(() => useChatData('chat-1', chat, onChatChanged));
    await waitFor(() => expect(inputCalls).toBe(2));
    await waitFor(() => expect(chatCalls).toBeGreaterThanOrEqual(2));
    hook.unmount();
  });

  it('does not apply an older authoritative Chat over the current revision', async () => {
    const current: ChatSummary = {
      ...chat,
      roleId: 'role-2',
      revision: 3,
      updatedAt: '2026-11-18T00:00:03.000Z'
    };
    vi.spyOn(chatApi, 'getChat').mockResolvedValue(current);
    vi.spyOn(chatApi, 'listInputs').mockResolvedValue([]);
    vi.spyOn(chatApi, 'getRecords').mockResolvedValue({
      records: [],
      nextSequence: 0,
      hasMore: false
    });
    const hook = renderHook(() => useChatData('chat-1', current, vi.fn()));
    await waitFor(() => expect(hook.result.current.chat.revision).toBe(3));
    const applied = hook.result.current.applyAuthoritativeChat({
      ...chat,
      roleId: 'role-1',
      revision: 2,
      updatedAt: '2026-11-18T00:00:02.000Z'
    });
    expect(applied).toEqual({ applied: false, chat: current });
    expect(hook.result.current.chat.roleId).toBe('role-2');
    hook.unmount();
  });

  it('refreshes chat when initial record pagination finds a directory event', async () => {
    const nextChat: ChatSummary = {
      ...chat,
      directory: '/authorized/from-initial-page',
      updatedAt: '2026-11-18T00:00:02.000Z'
    };
    let chatCalls = 0;
    vi.spyOn(chatApi, 'getChat').mockImplementation(async () => {
      chatCalls += 1;
      return chatCalls === 1 ? chat : nextChat;
    });
    const queuedCommand: ChatInput = {
      chatId: 'chat-1',
      inputId: 'paged-directory-command',
      kind: 'directory_command',
      text: '/cd ../next',
      status: 'pending',
      queueOrder: 1,
      revision: 1,
      createdAt: '2026-11-18T00:00:00.000Z',
      updatedAt: '2026-11-18T00:00:00.000Z'
    };
    vi.spyOn(chatApi, 'listInputs').mockResolvedValue([queuedCommand]);
    vi.spyOn(chatApi, 'getRecords').mockResolvedValue({
      records: [directoryRecord(1, '/authorized/from-initial-page')],
      nextSequence: 1,
      hasMore: false
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 }))
    );

    const hook = renderHook(() => useChatData('chat-1', chat, vi.fn()));
    await waitFor(() => expect(chatCalls).toBeGreaterThanOrEqual(2));
    await waitFor(() =>
      expect(hook.result.current.chat.directory).toBe(
        '/authorized/from-initial-page'
      )
    );
    expect(hook.result.current.inputs[0]).toMatchObject({
      inputId: 'paged-directory-command',
      kind: 'directory_command',
      status: 'pending'
    });
    hook.unmount();
  });

  it('refreshes chat when an active refresh page finds a directory event', async () => {
    const nextChat: ChatSummary = {
      ...chat,
      directory: '/authorized/from-refresh-page',
      updatedAt: '2026-11-18T00:00:02.000Z'
    };
    let chatCalls = 0;
    let recordCalls = 0;
    vi.spyOn(chatApi, 'getChat').mockImplementation(async () => {
      chatCalls += 1;
      return chatCalls <= 2 ? chat : nextChat;
    });
    vi.spyOn(chatApi, 'listInputs').mockResolvedValue([]);
    vi.spyOn(chatApi, 'getRecords').mockImplementation(async () => {
      recordCalls += 1;
      return recordCalls === 1
        ? { records: [], nextSequence: 0, hasMore: false }
        : {
            records: [directoryRecord(1, '/authorized/from-refresh-page')],
            nextSequence: 1,
            hasMore: false
          };
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 }))
    );

    const onChatChanged = vi.fn();
    const hook = renderHook(() => useChatData('chat-1', chat, onChatChanged));
    await waitFor(() => expect(chatCalls).toBe(1));
    await hook.result.current.refresh();
    await waitFor(() =>
      expect(hook.result.current.chat.directory).toBe(
        '/authorized/from-refresh-page'
      )
    );
    expect(chatCalls).toBeGreaterThanOrEqual(3);
    hook.unmount();
  });

  it('applies newer data from an earlier request after a later request applied an older read', async () => {
    const earlier = deferred<ChatSummary>();
    const later = deferred<ChatSummary>();
    let chatCalls = 0;
    vi.spyOn(chatApi, 'getChat').mockImplementation(async () => {
      chatCalls += 1;
      if (chatCalls === 1) return chat;
      if (chatCalls === 2) return earlier.promise;
      return later.promise;
    });
    vi.spyOn(chatApi, 'listInputs').mockResolvedValue([]);
    vi.spyOn(chatApi, 'getRecords').mockResolvedValue({
      records: [],
      nextSequence: 0,
      hasMore: false
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 }))
    );

    const onChatChanged = vi.fn();
    const hook = renderHook(() => useChatData('chat-1', chat, onChatChanged));
    await waitFor(() => expect(chatCalls).toBe(1));
    const earlierRefresh = hook.result.current.refresh();
    const laterRefresh = hook.result.current.refresh();
    later.resolve({
      ...chat,
      directory: '/authorized/older-by-time',
      updatedAt: '2026-11-18T00:00:01.000Z'
    });
    await waitFor(() =>
      expect(hook.result.current.chat.directory).toBe('/authorized/older-by-time')
    );
    earlier.resolve({
      ...chat,
      directory: '/authorized/newer-by-time',
      updatedAt: '2026-11-18T00:00:02.000Z'
    });
    await Promise.all([earlierRefresh, laterRefresh]);
    await waitFor(() =>
      expect(hook.result.current.chat.directory).toBe('/authorized/newer-by-time')
    );
    hook.unmount();
  });

  it('does not let a later failed read block an earlier successful read', async () => {
    const earlier = deferred<ChatSummary>();
    let chatCalls = 0;
    vi.spyOn(chatApi, 'getChat').mockImplementation(async () => {
      chatCalls += 1;
      if (chatCalls === 1) return chat;
      if (chatCalls === 2) return earlier.promise;
      throw new Error('later read failed');
    });
    vi.spyOn(chatApi, 'listInputs').mockResolvedValue([]);
    vi.spyOn(chatApi, 'getRecords').mockResolvedValue({
      records: [],
      nextSequence: 0,
      hasMore: false
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 }))
    );

    const onChatChanged = vi.fn();
    const hook = renderHook(() => useChatData('chat-1', chat, onChatChanged));
    await waitFor(() => expect(chatCalls).toBe(1));
    const earlierRefresh = hook.result.current.refresh();
    const laterRefresh = hook.result.current.refresh();
    await waitFor(() => expect(chatCalls).toBe(3));
    earlier.resolve({
      ...chat,
      directory: '/authorized/earlier-ok',
      updatedAt: '2026-11-18T00:00:02.000Z'
    });
    await Promise.all([earlierRefresh, laterRefresh]);
    await waitFor(() =>
      expect(hook.result.current.chat.directory).toBe('/authorized/earlier-ok')
    );
    hook.unmount();
  });

  it('does not schedule or publish a directory readback after the page is retired', async () => {
    const pendingPage = deferred<{
      records: readonly ChatRecord[];
      nextSequence: number;
      hasMore: boolean;
    }>();
    let recordCalls = 0;
    vi.spyOn(chatApi, 'getChat').mockResolvedValue(chat);
    vi.spyOn(chatApi, 'listInputs').mockResolvedValue([]);
    vi.spyOn(chatApi, 'getRecords').mockImplementation(async () => {
      recordCalls += 1;
      if (recordCalls === 1) {
        return { records: [], nextSequence: 0, hasMore: false };
      }
      return pendingPage.promise;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 }))
    );

    const onChatChanged = vi.fn();
    const hook = renderHook(() => useChatData('chat-1', chat, onChatChanged));
    await waitFor(() => expect(hook.result.current.loading).toBe(false));
    const refresh = hook.result.current.refresh();
    await waitFor(() => expect(recordCalls).toBe(2));
    hook.unmount();
    const getChatCalls = vi.mocked(chatApi.getChat).mock.calls.length;
    const inputCalls = vi.mocked(chatApi.listInputs).mock.calls.length;
    const parentCalls = onChatChanged.mock.calls.length;

    pendingPage.resolve({
      records: [directoryRecord(1, '/authorized/late-page')],
      nextSequence: 1,
      hasMore: false
    });
    await refresh;
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(vi.mocked(chatApi.getChat).mock.calls.length).toBe(getChatCalls);
    expect(vi.mocked(chatApi.listInputs).mock.calls.length).toBe(inputCalls);
    expect(onChatChanged.mock.calls.length).toBe(parentCalls);
    expect(onChatChanged.mock.calls.some(([next]) => next.directory === '/authorized/late-page')).toBe(false);
  });

  it('is inert when a captured refresh is first called after teardown', async () => {
    vi.spyOn(chatApi, 'getChat').mockResolvedValue(chat);
    vi.spyOn(chatApi, 'listInputs').mockResolvedValue([]);
    vi.spyOn(chatApi, 'getRecords').mockResolvedValue({
      records: [],
      nextSequence: 0,
      hasMore: false
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 }))
    );
    const onChatChanged = vi.fn();
    const hook = renderHook(() => useChatData('chat-1', chat, onChatChanged));
    await waitFor(() => expect(hook.result.current.loading).toBe(false));
    const lateRefresh = hook.result.current.refresh;
    hook.unmount();
    const getChatCalls = vi.mocked(chatApi.getChat).mock.calls.length;
    const inputCalls = vi.mocked(chatApi.listInputs).mock.calls.length;
    const recordCalls = vi.mocked(chatApi.getRecords).mock.calls.length;
    const parentCalls = onChatChanged.mock.calls.length;

    await lateRefresh();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(vi.mocked(chatApi.getChat).mock.calls.length).toBe(getChatCalls);
    expect(vi.mocked(chatApi.listInputs).mock.calls.length).toBe(inputCalls);
    expect(vi.mocked(chatApi.getRecords).mock.calls.length).toBe(recordCalls);
    expect(onChatChanged.mock.calls.length).toBe(parentCalls);
  });

  it('does not let a captured late refresh publish over a reopened chat', async () => {
    const oldReadback = deferred<ChatSummary>();
    let chatCalls = 0;
    let lateMode = true;
    vi.spyOn(chatApi, 'getChat').mockImplementation(async () => {
      chatCalls += 1;
      if (chatCalls === 1) return chat;
      if (chatCalls === 2 && lateMode) return oldReadback.promise;
      return {
        ...chat,
        directory: '/authorized/reopened',
        updatedAt: '2026-11-18T00:00:03.000Z'
      };
    });
    vi.spyOn(chatApi, 'listInputs').mockResolvedValue([]);
    vi.spyOn(chatApi, 'getRecords').mockResolvedValue({
      records: [],
      nextSequence: 0,
      hasMore: false
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 }))
    );

    let parentDirectory: string | undefined;
    const onChatChanged = vi.fn((next: ChatSummary) => {
      parentDirectory = next.directory;
    });
    const first = renderHook(() => useChatData('chat-1', chat, onChatChanged));
    await waitFor(() => expect(first.result.current.loading).toBe(false));
    const lateRefresh = first.result.current.refresh;
    first.unmount();
    const initialChatCalls = chatCalls;
    const lateRefreshPromise = lateRefresh();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const lateStarted = chatCalls > initialChatCalls;

    lateMode = false;
    const reopenedChat: ChatSummary = {
      ...chat,
      directory: '/authorized/reopened',
      updatedAt: '2026-11-18T00:00:03.000Z'
    };
    const second = renderHook(() =>
      useChatData('chat-1', reopenedChat, onChatChanged)
    );
    await waitFor(() =>
      expect(second.result.current.chat.directory).toBe('/authorized/reopened')
    );
    expect(parentDirectory).toBe('/authorized/reopened');

    if (lateStarted) {
      oldReadback.resolve({
        ...chat,
        directory: '/authorized/late-entry',
        updatedAt: '2026-11-18T00:00:02.000Z'
      });
    }
    await lateRefreshPromise;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(second.result.current.chat.directory).toBe('/authorized/reopened');
    expect(parentDirectory).toBe('/authorized/reopened');
    expect(onChatChanged.mock.calls.some(([next]) => next.directory === '/authorized/late-entry')).toBe(false);
    second.unmount();
  });

  it('does not issue live page-two transport reads after teardown', async () => {
    const firstInputPage = deferred<readonly ChatInput[]>();
    const firstRecordPage = deferred<{
      records: readonly ChatRecord[];
      nextSequence: number;
      hasMore: boolean;
    }>();
    const liveRequests: Array<[string, number]> = [];
    const abortedRequests: Array<[string, number]> = [];
    let inputCalls = 0;
    let recordCalls = 0;
    vi.spyOn(chatApi, 'getChat').mockResolvedValue(chat);
    vi.spyOn(chatApi, 'listInputs').mockImplementation(async (_chatId, afterOrder, _limit, signal) => {
      if (signal?.aborted) {
        abortedRequests.push(['inputs', afterOrder]);
        return [];
      }
      liveRequests.push(['inputs', afterOrder]);
      inputCalls += 1;
      if (inputCalls === 1) return [];
      if (inputCalls === 2) return firstInputPage.promise;
      return [];
    });
    vi.spyOn(chatApi, 'getRecords').mockImplementation(async (_chatId, after, _limit, signal) => {
      if (signal?.aborted) {
        abortedRequests.push(['records', after]);
        return { records: [], nextSequence: after, hasMore: false };
      }
      liveRequests.push(['records', after]);
      recordCalls += 1;
      if (recordCalls === 1) {
        return { records: [], nextSequence: 0, hasMore: false };
      }
      if (recordCalls === 2) return firstRecordPage.promise;
      return { records: [], nextSequence: after, hasMore: false };
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 }))
    );

    const onChatChanged = vi.fn();
    const hook = renderHook(() => useChatData('chat-1', chat, onChatChanged));
    await waitFor(() => expect(hook.result.current.loading).toBe(false));
    const refresh = hook.result.current.refresh();
    await waitFor(() =>
      expect(liveRequests.filter(([kind]) => kind === 'inputs')).toHaveLength(2)
    );
    await waitFor(() =>
      expect(liveRequests.filter(([kind]) => kind === 'records')).toHaveLength(2)
    );
    hook.unmount();
    const parentCalls = onChatChanged.mock.calls.length;
    const manyInputs: ChatInput[] = Array.from({ length: 200 }, (_, index) => ({
      ...directoryInput('page-input'),
      inputId: `page-input-${index}`,
      queueOrder: index + 1
    }));
    firstInputPage.resolve(manyInputs);
    firstRecordPage.resolve({ records: [], nextSequence: 1, hasMore: true });
    await refresh;
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(liveRequests).not.toContainEqual(['inputs', 200]);
    expect(liveRequests).not.toContainEqual(['records', 1]);
    expect(abortedRequests).toContainEqual(['inputs', 200]);
    expect(abortedRequests).toContainEqual(['records', 1]);
    expect(onChatChanged.mock.calls.length).toBe(parentCalls);
  });

  it('keeps active multipage reads working', async () => {
    let inputCalls = 0;
    let recordCalls = 0;
    const liveRequests: Array<[string, number]> = [];
    vi.spyOn(chatApi, 'getChat').mockResolvedValue(chat);
    vi.spyOn(chatApi, 'listInputs').mockImplementation(async (_chatId, afterOrder, _limit, signal) => {
      if (signal?.aborted) return [];
      liveRequests.push(['inputs', afterOrder]);
      inputCalls += 1;
      if (inputCalls === 1) return [];
      if (inputCalls === 2) {
        return Array.from({ length: 200 }, (_, index) => ({
          ...directoryInput('active-page-input'),
          inputId: `active-page-input-${index}`,
          queueOrder: index + 1
        }));
      }
      return [];
    });
    vi.spyOn(chatApi, 'getRecords').mockImplementation(async (_chatId, after, _limit, signal) => {
      if (signal?.aborted) return { records: [], nextSequence: after, hasMore: false };
      liveRequests.push(['records', after]);
      recordCalls += 1;
      if (recordCalls === 1) {
        return { records: [], nextSequence: 0, hasMore: false };
      }
      if (recordCalls === 2) {
        return { records: [], nextSequence: 1, hasMore: true };
      }
      return { records: [], nextSequence: after, hasMore: false };
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 }))
    );

    const hook = renderHook(() => useChatData('chat-1', chat, vi.fn()));
    await waitFor(() => expect(hook.result.current.loading).toBe(false));
    await hook.result.current.refresh();
    expect(liveRequests).toContainEqual(['inputs', 200]);
    expect(liveRequests).toContainEqual(['records', 1]);
    expect(hook.result.current.inputs).toHaveLength(200);
    hook.unmount();
  });

  it('cancels a pending directory readback timer when the page retires', async () => {
    vi.spyOn(chatApi, 'getChat').mockResolvedValue(chat);
    vi.spyOn(chatApi, 'listInputs').mockResolvedValue([]);
    vi.spyOn(chatApi, 'getRecords').mockResolvedValue({
      records: [],
      nextSequence: 0,
      hasMore: false
    });
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `id: 1\ndata: ${JSON.stringify(directoryRecord(1, '/authorized/timer-page'))}\n\n`
          )
        );
      }
    });
    const fetchMock = vi.fn(async () => new Response(stream, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const hook = renderHook(() => useChatData('chat-1', chat, vi.fn()));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    hook.unmount();
    const getChatCalls = vi.mocked(chatApi.getChat).mock.calls.length;
    const inputCalls = vi.mocked(chatApi.listInputs).mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(vi.mocked(chatApi.getChat).mock.calls.length).toBe(getChatCalls);
    expect(vi.mocked(chatApi.listInputs).mock.calls.length).toBe(inputCalls);
  });

  it('does not publish a late read started before teardown over a newer reopened page', async () => {
    const oldReadback = deferred<ChatSummary>();
    let chatCalls = 0;
    vi.spyOn(chatApi, 'getChat').mockImplementation(async () => {
      chatCalls += 1;
      if (chatCalls === 1) return chat;
      if (chatCalls === 2) return oldReadback.promise;
      return { ...chat, directory: '/authorized/newer-page', updatedAt: '2026-11-18T00:00:03.000Z' };
    });
    vi.spyOn(chatApi, 'listInputs').mockResolvedValue([]);
    vi.spyOn(chatApi, 'getRecords').mockResolvedValue({
      records: [],
      nextSequence: 0,
      hasMore: false
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 }))
    );

    let parentDirectory: string | undefined;
    const onChatChanged = vi.fn((next: ChatSummary) => {
      parentDirectory = next.directory;
    });
    const first = renderHook(() => useChatData('chat-1', chat, onChatChanged));
    await waitFor(() => expect(first.result.current.loading).toBe(false));
    const readback = first.result.current.refresh();
    await waitFor(() => expect(chatCalls).toBe(2));
    first.unmount();

    const nextChat: ChatSummary = {
      ...chat,
      directory: '/authorized/newer-page',
      updatedAt: '2026-11-18T00:00:03.000Z'
    };
    const second = renderHook(() =>
      useChatData('chat-1', nextChat, onChatChanged)
    );
    await waitFor(() =>
      expect(second.result.current.chat.directory).toBe('/authorized/newer-page')
    );
    expect(parentDirectory).toBe('/authorized/newer-page');

    oldReadback.resolve({
      ...chat,
      directory: '/authorized/retired-page',
      updatedAt: '2026-11-18T00:00:02.000Z'
    });
    await readback;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(second.result.current.chat.directory).toBe('/authorized/newer-page');
    expect(parentDirectory).toBe('/authorized/newer-page');
    expect(onChatChanged.mock.calls.some(([next]) => next.directory === '/authorized/retired-page')).toBe(false);
    second.unmount();
  });

  it('uses request order only for two responses with identical revision and updatedAt', async () => {
    const earlier = deferred<ChatSummary>();
    const later = deferred<ChatSummary>();
    let chatCalls = 0;
    vi.spyOn(chatApi, 'getChat').mockImplementation(async () => {
      chatCalls += 1;
      if (chatCalls === 1) return chat;
      if (chatCalls === 2) return earlier.promise;
      return later.promise;
    });
    vi.spyOn(chatApi, 'listInputs').mockResolvedValue([]);
    vi.spyOn(chatApi, 'getRecords').mockResolvedValue({
      records: [],
      nextSequence: 0,
      hasMore: false
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 }))
    );

    const onChatChanged = vi.fn();
    const hook = renderHook(() => useChatData('chat-1', chat, onChatChanged));
    await waitFor(() => expect(chatCalls).toBe(1));
    const earlierRefresh = hook.result.current.refresh();
    const laterRefresh = hook.result.current.refresh();
    later.resolve({ ...chat, directory: '/authorized/token-newer' });
    await waitFor(() =>
      expect(hook.result.current.chat.directory).toBe('/authorized/token-newer')
    );
    earlier.resolve({ ...chat, directory: '/authorized/token-older' });
    await Promise.all([earlierRefresh, laterRefresh]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(hook.result.current.chat.directory).toBe('/authorized/token-newer');
    expect(onChatChanged.mock.calls.at(-1)?.[0].directory).toBe('/authorized/token-newer');
    hook.unmount();
  });

  it('does not let an earlier refresh overwrite a later directory readback', async () => {
    const earlier = deferred<ChatSummary>();
    const later = deferred<ChatSummary>();
    let chatCalls = 0;
    vi.spyOn(chatApi, 'getChat').mockImplementation(async () => {
      chatCalls += 1;
      if (chatCalls === 1) return chat;
      if (chatCalls === 2) return earlier.promise;
      return later.promise;
    });
    vi.spyOn(chatApi, 'listInputs').mockResolvedValue([]);
    vi.spyOn(chatApi, 'getRecords').mockResolvedValue({
      records: [],
      nextSequence: 0,
      hasMore: false
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 }))
    );

    const onChatChanged = vi.fn();
    const hook = renderHook(() => useChatData('chat-1', chat, onChatChanged));
    await waitFor(() => expect(chatCalls).toBe(1));

    const earlierRefresh = hook.result.current.refresh();
    const laterRefresh = hook.result.current.refresh();
    later.resolve({
      ...chat,
      directory: '/authorized/newer',
      updatedAt: '2026-11-18T00:00:02.000Z'
    });
    await waitFor(() =>
      expect(hook.result.current.chat.directory).toBe('/authorized/newer')
    );
    earlier.resolve({
      ...chat,
      directory: '/authorized/older',
      updatedAt: '2026-11-18T00:00:00.000Z'
    });
    await Promise.all([earlierRefresh, laterRefresh]);
    expect(hook.result.current.chat.directory).toBe('/authorized/newer');
    hook.unmount();
  });
});

describe('SSE gap fill lifecycle', () => {
  it('aborts an in-flight fill and does not append or request another page after unmount', async () => {
    const fill = deferred<{
      records: readonly ChatRecord[];
      nextSequence: number;
      hasMore: boolean;
    }>();
    let fillSignal: AbortSignal | undefined;
    let recordCalls = 0;
    vi.spyOn(chatApi, 'getChat').mockResolvedValue(chat);
    vi.spyOn(chatApi, 'listInputs').mockResolvedValue([]);
    vi.spyOn(chatApi, 'getRecords').mockImplementation(
      async (_chatId, _after, _limit, signal) => {
        recordCalls += 1;
        if (recordCalls === 1) {
          return { records: [], nextSequence: 0, hasMore: false };
        }
        fillSignal = signal;
        return fill.promise;
      }
    );
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `id: 3\ndata: ${JSON.stringify(record(3))}\n\n`
          )
        );
      }
    });
    const fetchMock = vi.fn(async () => new Response(stream, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const onChatChanged = vi.fn();
    const hook = renderHook(() => useChatData('chat-1', chat, onChatChanged));
    await waitFor(() => expect(recordCalls).toBe(2));
    expect(fillSignal?.aborted).toBe(false);

    hook.unmount();
    expect(fillSignal?.aborted).toBe(true);

    fill.resolve({ records: [record(3)], nextSequence: 3, hasMore: true });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(recordCalls).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
