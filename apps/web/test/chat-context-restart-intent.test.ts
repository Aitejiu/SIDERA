// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clearContextRestartIntent,
  clearContextRestartIntents,
  getContextRestartIntent,
  setContextRestartIntent,
  updateContextRestartIntent,
  type ContextRestartIntent
} from '../src/features/chat/contextRestartIntent.js';

const chatId = '11111111-1111-4111-8111-111111111111';
const operationId = '22222222-2222-4222-8222-222222222222';
const inputId = '33333333-3333-4333-8333-333333333333';
const failedOperationId = '55555555-5555-4555-8555-555555555555';
const roleId = '44444444-4444-4444-8444-444444444444';
const storageKey = `workbench.chat-context-restart.v1:${chatId}`;

function intent(overrides: Partial<ContextRestartIntent> = {}): ContextRestartIntent {
  return {
    chatId,
    operationId,
    expectedRevision: 7,
    expectedNativeSessionRef: {
      runtimeId: 'runtime-1',
      sessionId: 'ses-private-native-id'
    },
    expectedDirectory: '/tmp/work',
    unavailableInputId: inputId,
    unavailableOperationId: failedOperationId,
    roleId,
    phase: 'submitting',
    ...overrides
  };
}

beforeEach(() => {
  window.sessionStorage.clear();
  clearContextRestartIntents();
});

afterEach(() => {
  clearContextRestartIntents();
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});

describe('tab-scoped context restart intent', () => {
  it('persists the complete request before the one POST and treats a reloaded submitting phase as unknown', () => {
    const first = intent();
    expect(setContextRestartIntent(first)).toBe(true);
    expect(JSON.parse(window.sessionStorage.getItem(storageKey)!)).toMatchObject({
      operationId,
      expectedRevision: 7,
      expectedNativeSessionRef: {
        runtimeId: 'runtime-1',
        sessionId: 'ses-private-native-id'
      },
      expectedDirectory: '/tmp/work',
      unavailableInputId: inputId,
      unavailableOperationId: failedOperationId,
      phase: 'submitting'
    });
    expect(getContextRestartIntent(chatId)).toEqual(first);

    // Simulate a fresh tab document: memory is dropped, storage survives.
    clearContextRestartIntents();
    window.sessionStorage.setItem(storageKey, JSON.stringify(first));
    expect(getContextRestartIntent(chatId)).toEqual({
      ...first,
      phase: 'unknown'
    });
  });

  it('never allocates a second operation for the same chat and keeps the original tuple', () => {
    const first = intent();
    expect(setContextRestartIntent(first)).toBe(true);
    expect(
      setContextRestartIntent({
        ...first,
        operationId: '55555555-5555-4555-8555-555555555555'
      })
    ).toBe(false);
    expect(getContextRestartIntent(chatId)).toEqual(first);
  });

  it('updates and clears only the matching original operation', () => {
    const first = intent();
    expect(setContextRestartIntent(first)).toBe(true);
    expect(
      updateContextRestartIntent(chatId, operationId, 'awaiting_readback', {
        unavailableExecutionId: '66666666-6666-4666-8666-666666666666',
        boundarySequence: 9
      })
    ).toBe(true);
    expect(getContextRestartIntent(chatId)).toMatchObject({
      phase: 'awaiting_readback',
      unavailableExecutionId: '66666666-6666-4666-8666-666666666666',
      boundarySequence: 9
    });
    expect(
      updateContextRestartIntent(
        chatId,
        '55555555-5555-4555-8555-555555555555',
        'unknown'
      )
    ).toBe(false);
    expect(clearContextRestartIntent(chatId, '55555555-5555-4555-8555-555555555555')).toBe(
      false
    );
    expect(getContextRestartIntent(chatId)).toMatchObject({ phase: 'awaiting_readback' });
    expect(clearContextRestartIntent(chatId, operationId)).toBe(true);
    expect(getContextRestartIntent(chatId)).toBeNull();
    expect(window.sessionStorage.getItem(storageKey)).toBeNull();
  });

  it('skips malformed keys without skipping a later valid chat intent', () => {
    const otherChatId = '77777777-7777-4777-8777-777777777777';
    const otherKey = `workbench.chat-context-restart.v1:${otherChatId}`;
    window.sessionStorage.setItem(storageKey, '{bad');
    window.sessionStorage.setItem(
      otherKey,
      JSON.stringify({
        ...intent(),
        chatId: otherChatId,
        operationId: '88888888-8888-4888-8888-888888888888'
      })
    );
    expect(getContextRestartIntent(chatId)).toBeNull();
    expect(window.sessionStorage.getItem(storageKey)).toBeNull();
    expect(getContextRestartIntent(otherChatId)).toMatchObject({
      chatId: otherChatId,
      operationId: '88888888-8888-4888-8888-888888888888',
      phase: 'unknown'
    });
  });

  it('rejects malformed or incomplete storage instead of hydrating a partial request', () => {
    window.sessionStorage.setItem(
      storageKey,
      JSON.stringify({
        chatId,
        operationId,
        expectedRevision: 7,
        expectedNativeSessionRef: null,
        expectedDirectory: '/tmp/work',
        unavailableInputId: inputId,
        unavailableOperationId: failedOperationId,
        roleId,
        phase: 'unknown'
      })
    );
    expect(getContextRestartIntent(chatId)).toBeNull();
    expect(window.sessionStorage.getItem(storageKey)).toBeNull();

    window.sessionStorage.setItem(storageKey, '{not-json');
    expect(getContextRestartIntent(chatId)).toBeNull();
  });

  it('blocks persistence when the tab storage write fails', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    expect(setContextRestartIntent(intent())).toBe(false);
    expect(getContextRestartIntent(chatId)).toBeNull();
  });
});
