import { describe, expect, it } from 'vitest';

import {
  buildChatTimeline,
  mergeRecords,
  parseSseFrames
} from '../src/features/chat/chatRecords.js';
import type { ChatInput, ChatRecord } from '../src/features/chat/types.js';

const input = (inputId: string, queueOrder: number, executionId: string, status: ChatInput['status'] = 'succeeded'): ChatInput => ({
  inputId,
  chatId: 'chat-1',
  kind: 'message',
  text: `message ${queueOrder}`,
  status,
  queueOrder,
  revision: 1,
  operationId: `op-${queueOrder}`,
  executionId,
  createdAt: '2026-11-17T00:00:00.000Z',
  updatedAt: '2026-11-17T00:00:01.000Z'
});

const record = (
  sequence: number,
  kind: string,
  data: Record<string, unknown>,
  executionId?: string
): ChatRecord => ({
  chatId: 'chat-1',
  sequence,
  kind,
  data,
  ...(executionId ? { executionId } : {}),
  ...(executionId ? { runtimeSequence: sequence } : {}),
  createdAt: '2026-11-17T00:00:00.000Z'
});

describe('chat timeline projection', () => {
  it('uses the stream-gap finalText once when the original exchange had no reply deltas', () => {
    const timeline = buildChatTimeline(
      [input('first', 1, 'exec-1')],
      [
        record(1, 'status', { phase: 'connected' }, 'exec-1'),
        record(2, 'status', { gap: 'stream_gap', finalText: '恢复的完整回复', reconciled: true, assistantMessageId: 'msg-1' }, 'exec-1'),
        record(3, 'terminal', { outcome: 'succeeded' }, 'exec-1')
      ]
    );
    expect(timeline.turns).toHaveLength(1);
    expect(timeline.turns[0]?.assistant?.text).toBe('恢复的完整回复');
    expect(timeline.turns[0]?.assistant?.fromStreamGap).toBe(true);
    expect(timeline.turns[0]?.assistant?.terminalOutcome).toBe('succeeded');
  });

  it('joins normal reply deltas and keeps reasoning separate from the answer', () => {
    const timeline = buildChatTimeline(
      [input('second', 1, 'exec-2')],
      [
        record(1, 'reasoning.delta', { delta: '先想' }, 'exec-2'),
        record(2, 'reasoning.delta', { delta: '一下' }, 'exec-2'),
        record(3, 'reply.delta', { delta: '答案' }, 'exec-2'),
        record(4, 'reply.delta', { delta: '正文' }, 'exec-2'),
        record(5, 'terminal', { outcome: 'succeeded' }, 'exec-2')
      ]
    );
    expect(timeline.turns[0]?.assistant?.text).toBe('答案正文');
    expect(timeline.turns[0]?.assistant?.reasoning).toBe('先想一下');
    expect(timeline.turns[0]?.assistant?.fromStreamGap).toBe(false);
  });

  it('shows pending inputs without inventing an assistant turn and detects paused/unknown state', () => {
    const timeline = buildChatTimeline(
      [input('pending', 1, 'exec-3', 'pending'), input('unknown', 2, 'exec-4', 'unknown')],
      [record(1, 'queue.paused', { reasonCode: 'user_stop' })]
    );
    expect(timeline.turns[0]?.assistant).toBeNull();
    expect(timeline.pausedReason).toBe('user_stop');
    expect(timeline.hasUnknown).toBe(true);
  });

  it('deduplicates and orders records by sequence', () => {
    const merged = mergeRecords(
      [record(2, 'status', { phase: 'running' })],
      [record(1, 'status', { phase: 'connected' }), record(2, 'status', { phase: 'running' }), record(2, 'status', { phase: 'running' })]
    );
    expect(merged.map((item) => item.sequence)).toEqual([1, 2]);
  });

  it('parses SSE id/data frames and leaves an incomplete tail buffered', () => {
    const parsed = parseSseFrames(
      'id: 4\ndata: {"chatId":"chat-1","sequence":4,"kind":"terminal","data":{},"createdAt":"x"}\n\n' +
      'id: 5\ndata: {"chatId":"chat-1","sequence":5,"k'
    );
    expect(parsed.frames).toHaveLength(1);
    expect(parsed.frames[0]?.id).toBe(4);
    expect(parsed.frames[0]?.data?.sequence).toBe(4);
    expect(parsed.rest).toContain('id: 5');
  });
});
