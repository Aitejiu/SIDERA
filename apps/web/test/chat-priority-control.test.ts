// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clearPriorityControl,
  clearPriorityControls,
  getPriorityControl,
  setPriorityControl,
  subscribePriorityControl,
  updatePriorityControl
} from '../src/features/chat/priorityControl.js';

const CHAT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CHAT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const INPUT = '11111111-1111-4111-8111-111111111111';
const EXPECTED = '22222222-2222-4222-8222-222222222222';
const OPERATION = '33333333-3333-4333-8333-333333333333';
const OTHER = '44444444-4444-4444-8444-444444444444';
const KEY = (chatId: string) => `workbench.chat-priority.v1:${chatId}`;

beforeEach(() => {
  window.sessionStorage.clear();
  clearPriorityControls();
});

afterEach(() => {
  clearPriorityControls();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
});

describe('W11 C2 priority control intent', () => {
  it('persists one original operation per chat and isolates chats', () => {
    const listener = vi.fn();
    const unsubscribe = subscribePriorityControl(listener);
    expect(
      setPriorityControl({
        chatId: CHAT_A,
        inputId: INPUT,
        expectedCurrentInputId: EXPECTED,
        operationId: OPERATION,
        phase: 'submitting'
      })
    ).toBe(true);
    expect(getPriorityControl(CHAT_A)).toMatchObject({
      operationId: OPERATION,
      phase: 'submitting'
    });
    expect(getPriorityControl(CHAT_B)).toBeNull();
    expect(listener).toHaveBeenCalledTimes(1);

    expect(
      setPriorityControl({
        chatId: CHAT_A,
        inputId: INPUT,
        expectedCurrentInputId: EXPECTED,
        operationId: OTHER,
        phase: 'admitted'
      })
    ).toBe(false);
    expect(getPriorityControl(CHAT_A)?.operationId).toBe(OPERATION);
    unsubscribe();
  });

  it('normalizes an in-flight phase after reload and never auto-sends', async () => {
    window.sessionStorage.setItem(
      KEY(CHAT_A),
      JSON.stringify({
        chatId: CHAT_A,
        inputId: INPUT,
        expectedCurrentInputId: EXPECTED,
        operationId: OPERATION,
        phase: 'control_pending'
      })
    );
    window.sessionStorage.setItem(
      KEY(CHAT_B),
      JSON.stringify({
        chatId: CHAT_B,
        inputId: OTHER,
        expectedCurrentInputId: EXPECTED,
        operationId: OTHER,
        phase: 'submitting'
      })
    );
    vi.resetModules();
    const reloaded = await import('../src/features/chat/priorityControl.js');
    expect(reloaded.getPriorityControl(CHAT_A)?.phase).toBe('control_unknown');
    expect(reloaded.getPriorityControl(CHAT_B)?.phase).toBe('submit_unknown');
    reloaded.clearPriorityControls();
  });

  it('updates and clears only the matching original operation', () => {
    setPriorityControl({
      chatId: CHAT_A,
      inputId: INPUT,
      expectedCurrentInputId: EXPECTED,
      operationId: OPERATION,
      phase: 'admitted'
    });
    expect(updatePriorityControl(CHAT_A, OTHER, 'control_pending')).toBe(false);
    expect(updatePriorityControl(CHAT_A, OPERATION, 'control_unknown')).toBe(true);
    expect(getPriorityControl(CHAT_A)?.phase).toBe('control_unknown');
    expect(clearPriorityControl(CHAT_A, OTHER)).toBe(false);
    expect(clearPriorityControl(CHAT_A, OPERATION)).toBe(true);
    expect(getPriorityControl(CHAT_A)).toBeNull();
    expect(window.sessionStorage.getItem(KEY(CHAT_A))).toBeNull();
  });

  it('refuses to allocate when the intent cannot be persisted', () => {
    vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
      throw new DOMException('storage denied', 'SecurityError');
    });
    expect(
      setPriorityControl({
        chatId: CHAT_A,
        inputId: INPUT,
        expectedCurrentInputId: EXPECTED,
        operationId: OPERATION,
        phase: 'submitting'
      })
    ).toBe(false);
    expect(getPriorityControl(CHAT_A)).toBeNull();
  });

  it('rejects malformed original identities instead of allocating a partial operation', () => {
    expect(
      setPriorityControl({
        chatId: CHAT_A,
        inputId: 'not-a-uuid',
        expectedCurrentInputId: EXPECTED,
        operationId: OPERATION,
        phase: 'submitting'
      })
    ).toBe(false);
    window.sessionStorage.setItem(KEY(CHAT_A), '{"chatId":"broken"}');
    vi.resetModules();
    // A malformed stored value is discarded rather than reused as an operation.
    return import('../src/features/chat/priorityControl.js').then((mod) => {
      expect(mod.getPriorityControl(CHAT_A)).toBeNull();
      mod.clearPriorityControls();
    });
  });
});
