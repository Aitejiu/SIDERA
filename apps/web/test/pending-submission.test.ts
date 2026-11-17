import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  getPendingSubmission,
  markPendingSubmissionUnknown,
  setPendingSubmission,
  settlePendingSubmission,
  subscribePendingSubmissions
} from '../src/features/chat/pendingSubmissions.js';

const chatIds = ['chat-a', 'chat-b'];

afterEach(() => {
  for (const chatId of chatIds) {
    const pending = getPendingSubmission(chatId);
    if (pending) settlePendingSubmission(chatId, pending.inputId);
  }
});

describe('pending submission identity ownership', () => {
  it('survives a view remount for the same chat and remains isolated per chat', () => {
    setPendingSubmission('chat-a', {
      inputId: 'input-a',
      snapshot: 'hello',
      phase: 'submitting'
    });
    setPendingSubmission('chat-b', {
      inputId: 'input-b',
      snapshot: 'other',
      phase: 'unknown'
    });
    expect(getPendingSubmission('chat-a')).toMatchObject({
      inputId: 'input-a',
      phase: 'submitting'
    });
    expect(getPendingSubmission('chat-b')).toMatchObject({
      inputId: 'input-b',
      phase: 'unknown'
    });
  });

  it('notifies the mounted view and settles only the matching original identity', () => {
    const listener = vi.fn();
    const unsubscribe = subscribePendingSubmissions(listener);
    setPendingSubmission('chat-a', {
      inputId: 'original-id',
      snapshot: 'text',
      phase: 'submitting'
    });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(markPendingSubmissionUnknown('chat-a', 'other-id')).toBe(false);
    expect(getPendingSubmission('chat-a')?.phase).toBe('submitting');
    expect(markPendingSubmissionUnknown('chat-a', 'original-id')).toBe(true);
    expect(getPendingSubmission('chat-a')?.phase).toBe('unknown');
    expect(settlePendingSubmission('chat-a', 'other-id')).toBe(false);
    expect(settlePendingSubmission('chat-a', 'original-id')).toBe(true);
    expect(getPendingSubmission('chat-a')).toBeNull();
    expect(listener).toHaveBeenCalledTimes(3);
    unsubscribe();
  });
});
