// @vitest-environment jsdom
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useChatData } from '../src/features/chat/useChatData.js';
import { chatApi } from '../src/shared/api/client.js';
import type { ChatRecord, ChatSummary } from '../src/features/chat/types.js';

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

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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
