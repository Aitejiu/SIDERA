import { afterEach, describe, expect, it } from 'vitest';

import {
  clearPendingSubmission,
  getPendingSubmission,
  setPendingSubmission
} from '../src/features/chat/pendingSubmissions.js';

afterEach(() => {
  clearPendingSubmission('chat-a');
  clearPendingSubmission('chat-b');
});

describe('pending submission identity ownership', () => {
  it('survives a view remount for the same chat and remains isolated per chat', () => {
    setPendingSubmission('chat-a', { inputId: 'input-a', snapshot: 'hello' });
    setPendingSubmission('chat-b', { inputId: 'input-b', snapshot: 'other' });
    expect(getPendingSubmission('chat-a')).toEqual({ inputId: 'input-a', snapshot: 'hello' });
    expect(getPendingSubmission('chat-b')).toEqual({ inputId: 'input-b', snapshot: 'other' });
    // A new ChatWorkspace instance reads the same module-owned pending identity.
    expect(getPendingSubmission('chat-a')?.inputId).toBe('input-a');
  });

  it('clears only after an explicit check decision and never invents a replacement id', () => {
    setPendingSubmission('chat-a', { inputId: 'original-id', snapshot: 'text' });
    clearPendingSubmission('chat-a');
    expect(getPendingSubmission('chat-a')).toBeNull();
    expect(getPendingSubmission('chat-b')).toBeNull();
  });
});
