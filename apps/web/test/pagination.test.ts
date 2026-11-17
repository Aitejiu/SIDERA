import { afterEach, describe, expect, it, vi } from 'vitest';

import { listAllInputs, listAllRecords } from '../src/shared/api/client.js';
import type { ChatInput, ChatRecord } from '../src/features/chat/types.js';

function input(order: number): ChatInput {
  return {
    inputId: `input-${order}`,
    chatId: 'chat-1',
    kind: 'message',
    text: `text ${order}`,
    status: 'succeeded',
    queueOrder: order,
    revision: 1,
    createdAt: '2026-11-18T00:00:00.000Z',
    updatedAt: '2026-11-18T00:00:00.000Z'
  };
}

function record(sequence: number): ChatRecord {
  return {
    chatId: 'chat-1',
    sequence,
    kind: 'status',
    data: {},
    createdAt: '2026-11-18T00:00:00.000Z'
  };
}

afterEach(() => vi.restoreAllMocks());

describe('unbounded legal history pagination', () => {
  it('walks past 100 input pages without a product total cap', async () => {
    const listInputs = vi.spyOn(
      (await import('../src/shared/api/client.js')).chatApi,
      'listInputs'
    );
    listInputs.mockImplementation(async (_chatId, afterOrder = 0, limit = 200) => {
      const start = afterOrder + 1;
      const count = start <= 20_000 ? limit : 1;
      return Array.from({ length: count }, (_, index) => input(start + index));
    });
    const all = await listAllInputs('chat-1');
    expect(all).toHaveLength(20_001);
    expect(listInputs).toHaveBeenCalledTimes(101);
  });

  it('walks past 200 record pages without a product total cap', async () => {
    const getRecords = vi.spyOn(
      (await import('../src/shared/api/client.js')).chatApi,
      'getRecords'
    );
    getRecords.mockImplementation(async (_chatId, afterSequence = 0, limit = 200) => {
      const start = afterSequence + 1;
      const count = start <= 40_000 ? limit : 1;
      const records = Array.from({ length: count }, (_, index) => record(start + index));
      return {
        records,
        nextSequence: start + count - 1,
        hasMore: start + count - 1 < 40_001
      };
    });
    const all = await listAllRecords('chat-1');
    expect(all).toHaveLength(40_001);
    expect(getRecords).toHaveBeenCalledTimes(201);
  });
});
