import { describe, expect, it } from 'vitest';

import {
  activateChat,
  closeChat,
  emptyTabs,
  hydrateTabs,
  openChat,
  renameChat,
  serializeTabs
} from '../src/app/workspaceTabsState.js';

function stateWith(...ids: string[]) {
  return ids.reduce(
    (state, id) => openChat(state, { chatId: id, title: `聊天 ${id}` }),
    emptyTabs()
  );
}

describe('chat object tabs', () => {
  it('opens, reopens and activates a stable chat id without duplicating tabs', () => {
    let state = stateWith('a', 'b');
    state = openChat(state, { chatId: 'a', title: '新标题' });
    expect(state.tabs).toEqual([
      { chatId: 'a', title: '新标题' },
      { chatId: 'b', title: '聊天 b' }
    ]);
    expect(state.activeChatId).toBe('a');
    state = activateChat(state, 'b');
    expect(state.activeChatId).toBe('b');
    expect(activateChat(state, 'missing')).toBe(state);
  });

  it('closes the right neighbour first, then the left, then returns neutral', () => {
    let state = stateWith('a', 'b', 'c');
    state = activateChat(state, 'b');
    state = closeChat(state, 'b');
    expect(state.activeChatId).toBe('c');
    state = closeChat(state, 'c');
    expect(state.activeChatId).toBe('a');
    state = closeChat(state, 'a');
    expect(state).toEqual({ tabs: [], activeChatId: null });
  });

  it('does not change the active chat when closing another tab', () => {
    const state = stateWith('a', 'b', 'c');
    const next = closeChat(state, 'a');
    expect(next.activeChatId).toBe('c');
    expect(next.tabs.map((tab) => tab.chatId)).toEqual(['b', 'c']);
  });

  it('renames only the matching tab and does not reopen a closed chat', () => {
    let state = stateWith('a', 'b');
    state = renameChat(state, 'a', '新名字');
    expect(state.tabs[0]?.title).toBe('新名字');
    const closed = closeChat(state, 'a');
    expect(renameChat(closed, 'a', '迟到标题')).toBe(closed);
  });

  it('hydrates valid state and rejects malformed, duplicate, foreign or missing active ids', () => {
    const state = stateWith('a', 'b');
    expect(hydrateTabs(serializeTabs(state))).toEqual(state);
    expect(hydrateTabs(null)).toEqual(emptyTabs());

    const invalid = [
      'not-json',
      JSON.stringify({ schemaVersion: 2, tabs: state.tabs, activeChatId: 'a' }),
      JSON.stringify({ schemaVersion: 1, tabs: [...state.tabs, state.tabs[0]], activeChatId: 'a' }),
      JSON.stringify({ schemaVersion: 1, tabs: [{ chatId: 'a', title: '' }], activeChatId: 'a' }),
    ];
    for (const raw of invalid) {
      expect(hydrateTabs(raw)).toEqual(emptyTabs());
    }

    expect(hydrateTabs(JSON.stringify({ schemaVersion: 1, tabs: state.tabs, activeChatId: null }))).toEqual({
      tabs: state.tabs,
      activeChatId: null
    });
    expect(hydrateTabs(JSON.stringify({ schemaVersion: 1, tabs: state.tabs, activeChatId: 'missing' }))).toEqual({
      tabs: state.tabs,
      activeChatId: null
    });
  });
});
