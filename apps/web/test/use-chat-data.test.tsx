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
