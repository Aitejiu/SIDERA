// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  getPendingSubmission,
  markPendingSubmissionUnknown,
  setPendingSubmission,
  settlePendingSubmission,
  subscribePendingSubmissions
} from '../src/features/chat/pendingSubmissions.js';

const chatIds = ['chat-a', 'chat-b', 'quota-chat', 'refresh-chat'];

beforeEach(() => {
  window.sessionStorage.clear();
});

afterEach(() => {
  for (const chatId of chatIds) {
    const pending = getPendingSubmission(chatId);
    if (pending) settlePendingSubmission(chatId, pending.inputId);
  }
  vi.restoreAllMocks();
  window.sessionStorage.clear();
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

  it('converts a persisted in-flight id into reconcile-only unknown after refresh', async () => {
    window.sessionStorage.setItem(
      'workbench.chat-pending.v1:refresh-chat',
      JSON.stringify({
        inputId: 'refresh-input',
        snapshot: 'submitted text',
        phase: 'submitting',
        draftRevision: 7
      })
    );
    vi.resetModules();
    const refreshed = await import('../src/features/chat/pendingSubmissions.js');
    expect(refreshed.getPendingSubmission('refresh-chat')).toEqual({
      inputId: 'refresh-input',
      snapshot: 'submitted text',
      phase: 'unknown',
      draftRevision: 7
    });
    refreshed.clearPendingSubmissions();
  });

  it('rejects a send when the browser denies access to sessionStorage', () => {
    vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
      throw new DOMException('storage denied', 'SecurityError');
    });
    expect(
      setPendingSubmission('quota-chat', {
        inputId: 'security-input',
        snapshot: 'must not send',
        phase: 'submitting'
      })
    ).toBe(false);
    expect(getPendingSubmission('quota-chat')).toBeNull();
  });

  it('rejects a send when the original input identity cannot be persisted', () => {
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key.startsWith('workbench.chat-pending.v1:')) {
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      }
      return original.call(this, key, value);
    });
    expect(
      setPendingSubmission('quota-chat', {
        inputId: 'quota-input',
        snapshot: 'must not send',
        phase: 'submitting'
      })
    ).toBe(false);
    expect(getPendingSubmission('quota-chat')).toBeNull();
  });
});
