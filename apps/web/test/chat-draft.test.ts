// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { draftAfterAck, isDirectoryCommand } from '../src/features/chat/draft.js';

beforeEach(() => {
  window.sessionStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  window.sessionStorage.clear();
});

describe('chat draft acknowledgement', () => {
  it('clears only the exact submitted snapshot and edit revision', () => {
    expect(draftAfterAck('hello', 'hello', 1, 1)).toBe('');
    expect(draftAfterAck('hello, new edit', 'hello', 2, 1)).toBe('hello, new edit');
    expect(draftAfterAck('hello', 'hello', 2, 1)).toBe('hello');
    expect(draftAfterAck('', 'hello')).toBe('');
  });

  it('keeps /cd input out of ordinary chat submission', () => {
    expect(isDirectoryCommand('/cd /tmp/project')).toBe(true);
    expect(isDirectoryCommand('  /cd ../project')).toBe(true);
    expect(isDirectoryCommand('/cd')).toBe(true);
    expect(isDirectoryCommand('please /cd later')).toBe(false);
  });
});

describe('browser-local chat draft storage', () => {
  it('preserves an empty draft revision through a simulated full refresh', async () => {
    vi.resetModules();
    const first = await import('../src/features/chat/draft.js');
    expect(first.loadChatDraft('draft-chat')).toEqual({ text: '', revision: 0, projectRefs: [] });
    first.updateChatDraft('draft-chat', 'A');
    first.updateChatDraft('draft-chat', '');
    expect(first.loadChatDraft('draft-chat')).toEqual({ text: '', revision: 2, projectRefs: [] });

    vi.resetModules();
    const refreshed = await import('../src/features/chat/draft.js');
    expect(refreshed.loadChatDraft('draft-chat')).toEqual({ text: '', revision: 2, projectRefs: [] });
    refreshed.updateChatDraft('draft-chat', 'A');
    expect(refreshed.loadChatDraft('draft-chat')).toEqual({ text: 'A', revision: 3, projectRefs: [] });
    expect(refreshed.draftAfterAck('A', 'A', 3, 1)).toBe('A');
  });

  it('keeps ordered project references in the same draft generation', async () => {
    vi.resetModules();
    const mod = await import('../src/features/chat/draft.js');
    const refs = [{ relativePath: 'src/app.ts', lineStart: 2, lineEnd: 4 }];
    mod.updateChatDraft('refs-chat', 'with refs', refs);
    expect(mod.loadChatDraft('refs-chat')).toEqual({
      text: 'with refs',
      revision: 1,
      projectRefs: refs
    });
    const kept = mod.updateChatDraft('refs-chat', 'text edited only');
    expect(kept.projectRefs).toEqual(refs);
    expect(kept.revision).toBe(2);
    const removed = mod.updateChatDraft('refs-chat', 'text edited only', []);
    expect(removed.projectRefs).toEqual([]);
    expect(removed.revision).toBe(3);

    vi.resetModules();
    const refreshed = await import('../src/features/chat/draft.js');
    expect(refreshed.loadChatDraft('refs-chat')).toEqual({
      text: 'text edited only',
      revision: 3,
      projectRefs: []
    });
  });

  it('keeps drafts isolated by chat id', async () => {
    vi.resetModules();
    const mod = await import('../src/features/chat/draft.js');
    mod.updateChatDraft('chat-a', 'A text');
    mod.updateChatDraft('chat-b', 'B text');
    expect(mod.loadChatDraft('chat-a').text).toBe('A text');
    expect(mod.loadChatDraft('chat-b').text).toBe('B text');
  });

  it('keeps the visible draft when browser storage rejects the write', async () => {
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key.startsWith('workbench.chat-draft.v1:')) {
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      }
      return original.call(this, key, value);
    });
    vi.resetModules();
    const mod = await import('../src/features/chat/draft.js');
    expect(() => mod.updateChatDraft('quota-chat', 'visible text')).not.toThrow();
    expect(mod.loadChatDraft('quota-chat').text).toBe('visible text');
  });
});
