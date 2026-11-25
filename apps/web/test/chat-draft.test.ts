// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  draftIsSubmittedSnapshot,
  parseDirectoryCommandInput,
  parseLocalCommandInput
} from '../src/features/chat/draft.js';

beforeEach(() => {
  window.sessionStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  window.sessionStorage.clear();
});

describe('chat draft acknowledgement', () => {
  it('clears only the exact submitted snapshot and edit revision', () => {
    expect(draftIsSubmittedSnapshot('hello', 'hello', 1, 1)).toBe(true);
    expect(draftIsSubmittedSnapshot('hello, new edit', 'hello', 2, 1)).toBe(false);
    expect(draftIsSubmittedSnapshot('hello', 'hello', 2, 1)).toBe(false);
    expect(draftIsSubmittedSnapshot('', 'hello')).toBe(false);
  });

  it('classifies /cd intent with backend token boundaries', () => {
    expect(parseDirectoryCommandInput('/cd /tmp/project')).toEqual({ kind: 'valid' });
    expect(parseDirectoryCommandInput('  /cd ../project')).toEqual({ kind: 'valid' });
    expect(parseDirectoryCommandInput('/cd "../with space"')).toEqual({ kind: 'valid' });
    expect(parseDirectoryCommandInput('/cd')).toEqual({
      kind: 'invalid',
      message: '请填写一个目录路径，再发送 /cd。'
    });
    expect(parseDirectoryCommandInput('/cd two words').kind).toBe('invalid');
    expect(parseDirectoryCommandInput('/cdx later').kind).toBe('none');
    expect(parseDirectoryCommandInput('please /cd later').kind).toBe('none');
    expect(parseDirectoryCommandInput('```\n/cd /tmp\n```').kind).toBe('none');
  });

  it('classifies only standalone /help and /status as local commands', () => {
    expect(parseLocalCommandInput('/help')).toEqual({ kind: 'local', command: 'help' });
    expect(parseLocalCommandInput('  /status\t')).toEqual({
      kind: 'local',
      command: 'status'
    });
    expect(parseLocalCommandInput('/HELP')).toEqual({
      kind: 'unknown',
      reason: 'unknown'
    });
    expect(parseLocalCommandInput('/help now')).toEqual({
      kind: 'unknown',
      reason: 'invalid'
    });
    expect(parseLocalCommandInput('/status\targuments')).toEqual({
      kind: 'unknown',
      reason: 'invalid'
    });
    expect(parseLocalCommandInput('/helpx')).toEqual({
      kind: 'unknown',
      reason: 'unknown'
    });
  });

  it('leaves /cd, /cdx, absolute paths, prose, inline code and multiline text ordinary', () => {
    expect(parseLocalCommandInput('/cd /tmp/project')).toEqual({ kind: 'none' });
    expect(parseLocalCommandInput('/cdx later')).toEqual({ kind: 'none' });
    expect(parseLocalCommandInput('/usr/bin/env node')).toEqual({ kind: 'none' });
    expect(parseLocalCommandInput('/help/')).toEqual({ kind: 'none' });
    expect(parseLocalCommandInput('please /help later')).toEqual({ kind: 'none' });
    expect(parseLocalCommandInput('`/help`')).toEqual({ kind: 'none' });
    expect(parseLocalCommandInput('/help\nmore')).toEqual({ kind: 'none' });
    expect(parseLocalCommandInput('/status\r\nmore')).toEqual({ kind: 'none' });
    expect(parseLocalCommandInput('')).toEqual({ kind: 'none' });
    expect(parseLocalCommandInput('/')).toEqual({ kind: 'none' });
    expect(parseLocalCommandInput('/1 status')).toEqual({ kind: 'none' });
  });

  it('keeps single-line NUL command-like text behind the explicit opt-in', () => {
    expect(parseLocalCommandInput('/help \0')).toEqual({
      kind: 'unknown',
      reason: 'invalid'
    });
    expect(parseLocalCommandInput('/help\0')).toEqual({
      kind: 'unknown',
      reason: 'invalid'
    });
    expect(parseLocalCommandInput('/tmp\0')).toEqual({
      kind: 'unknown',
      reason: 'invalid'
    });
    expect(parseLocalCommandInput('/help\u00A0\0')).toEqual({
      kind: 'unknown',
      reason: 'invalid'
    });
    expect(parseLocalCommandInput('/help\u00A0more\0')).toEqual({
      kind: 'unknown',
      reason: 'invalid'
    });
    expect(parseLocalCommandInput('/usr/bin\0')).toEqual({ kind: 'none' });
    expect(parseLocalCommandInput('/cd /tmp\0')).toEqual({ kind: 'none' });
    expect(parseLocalCommandInput('/help\n\0')).toEqual({ kind: 'none' });
  });

  it('treats a /cd followed by a line break as invalid intent, not prose', () => {
    expect(parseDirectoryCommandInput('/cd\n../next')).toEqual({
      kind: 'invalid',
      message: '目录命令必须写在一行内。'
    });
    expect(parseDirectoryCommandInput('/cd \n../next').kind).toBe('invalid');
    expect(parseDirectoryCommandInput('/cd\r\n../next').kind).toBe('invalid');
    expect(parseDirectoryCommandInput('/cdx\n../next').kind).toBe('none');
  });
});

describe('browser-local chat draft storage', () => {
  it('preserves an empty draft revision through a simulated full refresh', async () => {
    vi.resetModules();
    const first = await import('../src/features/chat/draft.js');
    expect(first.loadChatDraft('draft-chat')).toEqual({
      text: '',
      revision: 0,
      projectRefs: [],
      attachments: []
    });
    first.updateChatDraft('draft-chat', 'A');
    first.updateChatDraft('draft-chat', '');
    expect(first.loadChatDraft('draft-chat')).toEqual({
      text: '',
      revision: 2,
      projectRefs: [],
      attachments: [],
      editId: expect.any(String)
    });

    vi.resetModules();
    const refreshed = await import('../src/features/chat/draft.js');
    expect(refreshed.loadChatDraft('draft-chat')).toEqual({
      text: '',
      revision: 2,
      projectRefs: [],
      attachments: [],
      editId: expect.any(String)
    });
    refreshed.updateChatDraft('draft-chat', 'A');
    expect(refreshed.loadChatDraft('draft-chat')).toEqual({
      text: 'A',
      revision: 3,
      projectRefs: [],
      attachments: [],
      editId: expect.any(String)
    });
    expect(refreshed.draftIsSubmittedSnapshot('A', 'A', 3, 1)).toBe(false);
  });

  it('keeps ordered project references in the same draft generation', async () => {
    vi.resetModules();
    const mod = await import('../src/features/chat/draft.js');
    const refs = [{ relativePath: 'src/app.ts', lineStart: 2, lineEnd: 4 }];
    mod.updateChatDraft('refs-chat', 'with refs', refs);
    expect(mod.loadChatDraft('refs-chat')).toEqual({
      text: 'with refs',
      revision: 1,
      projectRefs: refs,
      attachments: [],
      editId: expect.any(String)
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
      projectRefs: [],
      attachments: [],
      editId: expect.any(String)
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

  it('persists the exact visible draft generation after storage recovers', async () => {
    vi.resetModules();
    const mod = await import('../src/features/chat/draft.js');
    const refs = [{ relativePath: 'src/app.ts', lineStart: 1, lineEnd: 1 }];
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
    expect(mod.updateChatDraft('recover-chat', 'visible text', refs).text).toBe('visible text');
    expect(mod.persistChatDraft('recover-chat')).toBe(false);
    vi.restoreAllMocks();
    expect(mod.persistChatDraft('recover-chat')).toBe(true);

    vi.resetModules();
    const refreshed = await import('../src/features/chat/draft.js');
    expect(refreshed.loadChatDraft('recover-chat')).toEqual({
      text: 'visible text',
      revision: 1,
      projectRefs: refs,
      attachments: [],
      editId: expect.any(String)
    });
  });

  it('does not clear the visible draft when the clear cannot be persisted', async () => {
    vi.resetModules();
    const mod = await import('../src/features/chat/draft.js');
    mod.updateChatDraft('clear-chat', 'must survive');
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key.startsWith('workbench.chat-draft.v1:')) {
        throw new DOMException('denied', 'SecurityError');
      }
      return original.call(this, key, value);
    });
    expect(mod.clearChatDraft('clear-chat')).toBe(false);
    expect(mod.loadChatDraft('clear-chat').text).toBe('must survive');
    vi.restoreAllMocks();
    expect(mod.clearChatDraft('clear-chat')).toBe(true);
    expect(mod.loadChatDraft('clear-chat')).toMatchObject({
      text: '',
      revision: 2,
      projectRefs: [],
      attachments: []
    });
  });

  it('does not cache a denied getter read as an empty draft', async () => {
    window.sessionStorage.setItem(
      'workbench.chat-draft.v1:read-chat',
      JSON.stringify({
        text: 'stored text',
        revision: 4,
        projectRefs: [{ relativePath: 'src/app.ts', lineStart: 1, lineEnd: 2 }]
      })
    );
    const getter = vi
      .spyOn(window, 'sessionStorage', 'get')
      .mockImplementation(() => {
        throw new DOMException('denied', 'SecurityError');
      });
    vi.resetModules();
    const denied = await import('../src/features/chat/draft.js');
    expect(denied.loadChatDraft('read-chat')).toEqual({
      text: '',
      revision: 0,
      projectRefs: [],
      attachments: []
    });
    expect(denied.isChatDraftPersisted('read-chat')).toBe(false);
    getter.mockRestore();
    expect(denied.loadChatDraft('read-chat')).toEqual({
      text: 'stored text',
      revision: 4,
      projectRefs: [{ relativePath: 'src/app.ts', lineStart: 1, lineEnd: 2 }],
      attachments: []
    });
    expect(denied.isChatDraftPersisted('read-chat')).toBe(true);
  });

  it('does not throw or cache when the exact draft getItem is denied', async () => {
    window.sessionStorage.setItem(
      'workbench.chat-draft.v1:item-chat',
      JSON.stringify({ text: 'item text', revision: 2, projectRefs: [] })
    );
    const original = Storage.prototype.getItem;
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (
      this: Storage,
      key: string
    ) {
      if (key.startsWith('workbench.chat-draft.v1:')) {
        throw new DOMException('denied', 'SecurityError');
      }
      return original.call(this, key);
    });
    vi.resetModules();
    const denied = await import('../src/features/chat/draft.js');
    expect(denied.loadChatDraft('item-chat').text).toBe('');
    vi.restoreAllMocks();
    expect(denied.loadChatDraft('item-chat').text).toBe('item text');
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
