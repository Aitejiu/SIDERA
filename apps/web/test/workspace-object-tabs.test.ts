import { describe, expect, it } from 'vitest';

import {
  activateObjectTab,
  closeObjectTab,
  emptyObjectTabs,
  hydrateObjectTabs,
  objectNeutralPath,
  objectPath,
  objectTabKey,
  openObjectTab,
  renameObjectTab,
  serializeObjectTabs,
  type ObjectTab,
  type ObjectTabsState
} from '../src/app/workspaceObjectTabs.js';
import {
  clearAllDrafts,
  clearObjectDrafts,
  hasAnyDrafts,
  hasObjectDrafts,
  readDraft,
  writeDraft
} from '../src/app/objectDrafts.js';

function stateWith(...tabs: ObjectTab[]): ObjectTabsState {
  return tabs.reduce((state, tab) => openObjectTab(state, tab), emptyObjectTabs());
}

describe('generic workspace object tabs', () => {
  it('keeps same-title objects separate by kind and id, and only activates an existing tab', () => {
    const role = { kind: 'role' as const, id: 'same-id', title: '同名对象' };
    const runtime = { kind: 'runtime' as const, id: 'same-id', title: '同名对象' };
    let state = stateWith(role, runtime);
    expect(state.tabs).toHaveLength(2);
    state = openObjectTab(state, { ...role, title: '改名后的角色' });
    expect(state.tabs[0]).toEqual({ ...role, title: '改名后的角色' });
    expect(state.tabs[1]).toEqual(runtime);
    expect(state.activeKey).toBe(objectTabKey('role', 'same-id'));
    expect(activateObjectTab(state, 'missing')).toBe(state);
  });

  it('closes the right neighbour first, then the left, then returns neutral per kind', () => {
    let state = stateWith(
      { kind: 'role', id: 'a', title: 'A' },
      { kind: 'runtime', id: 'b', title: 'B' },
      { kind: 'runtime-config', id: 'c', title: 'C' }
    );
    state = activateObjectTab(state, objectTabKey('runtime', 'b'));
    state = closeObjectTab(state, objectTabKey('runtime', 'b'));
    expect(state.activeKey).toBe(objectTabKey('runtime-config', 'c'));
    state = closeObjectTab(state, objectTabKey('runtime-config', 'c'));
    expect(state.activeKey).toBe(objectTabKey('role', 'a'));
    state = closeObjectTab(state, objectTabKey('role', 'a'));
    expect(state.tabs).toEqual([]);
    expect(state.activeKey).toBeNull();
    expect(objectNeutralPath('role')).toBe('/roles');
    expect(objectNeutralPath('runtime-config')).toBe('/runtime-configs');
    expect(objectPath('runtime-config', 'x y')).toBe('/runtime-configs/x%20y');
  });

  it('round-trips a skill object tab and maps its neutral path', () => {
    const state = stateWith({ kind: 'skill', id: 'skill a', title: '技能 A' });
    expect(objectPath('skill', 'skill a')).toBe('/skills/skill%20a');
    expect(objectNeutralPath('skill')).toBe('/skills');
    expect(hydrateObjectTabs(serializeObjectTabs(state))).toEqual(state);
  });

  it('silently drops retired terminal entries from older v2 caches while keeping other tabs', () => {
    const raw = JSON.stringify({
      schemaVersion: 2,
      tabs: [
        { kind: 'role', id: 'role-1', title: '角色 A' },
        { kind: 'terminal', id: 'term a', title: 'Codex · t1' },
        { kind: 'skill', id: 'skill-1', title: '技能 A' }
      ],
      activeKey: 'terminal:term a'
    });
    expect(hydrateObjectTabs(raw)).toEqual({
      tabs: [
        { kind: 'role', id: 'role-1', title: '角色 A' },
        { kind: 'skill', id: 'skill-1', title: '技能 A' }
      ],
      activeKey: null
    });

    const keepsOtherActive = JSON.stringify({
      schemaVersion: 2,
      tabs: [
        { kind: 'role', id: 'role-1', title: '角色 A' },
        { kind: 'terminal', id: 'term a', title: 'Codex · t1' }
      ],
      activeKey: 'role:role-1'
    });
    expect(hydrateObjectTabs(keepsOtherActive)).toEqual({
      tabs: [{ kind: 'role', id: 'role-1', title: '角色 A' }],
      activeKey: 'role:role-1'
    });
  });

  it('does not change the active object when closing another tab or renaming a closed object', () => {
    let state = stateWith(
      { kind: 'chat', id: 'a', title: 'A' },
      { kind: 'role', id: 'b', title: 'B' }
    );
    state = activateObjectTab(state, objectTabKey('role', 'b'));
    const closed = closeObjectTab(state, objectTabKey('chat', 'a'));
    expect(closed.activeKey).toBe(objectTabKey('role', 'b'));
    expect(closed.tabs.map((tab) => tab.id)).toEqual(['b']);
    expect(renameObjectTab(closed, 'chat', 'a', '迟到标题')).toBe(closed);
  });

  it('migrates the accepted legacy chat-tab schema without keeping a chatId-shaped role tab', () => {
    const legacy = JSON.stringify({
      schemaVersion: 1,
      tabs: [
        { chatId: 'chat-a', title: '旧聊天 A' },
        { chatId: 'chat-b', title: '旧聊天 B' }
      ],
      activeChatId: 'chat-b'
    });
    expect(hydrateObjectTabs(null, legacy)).toEqual({
      tabs: [
        { kind: 'chat', id: 'chat-a', title: '旧聊天 A' },
        { kind: 'chat', id: 'chat-b', title: '旧聊天 B' }
      ],
      activeKey: 'chat:chat-b'
    });
    const current = stateWith({ kind: 'role', id: 'role-a', title: '角色 A' });
    expect(hydrateObjectTabs(serializeObjectTabs(current), legacy)).toEqual(current);
  });

  it('rejects malformed, duplicate, foreign or unknown-active state instead of guessing', () => {
    const valid = serializeObjectTabs(
      stateWith({ kind: 'role', id: 'a', title: 'A' })
    );
    expect(hydrateObjectTabs(valid)).toEqual({
      tabs: [{ kind: 'role', id: 'a', title: 'A' }],
      activeKey: 'role:a'
    });
    const invalid = [
      'not-json',
      JSON.stringify({ schemaVersion: 1, tabs: [], activeKey: null }),
      JSON.stringify({ schemaVersion: 2, tabs: [{ kind: 'workspace', id: 'a', title: 'A' }] }),
      JSON.stringify({
        schemaVersion: 2,
        tabs: [
          { kind: 'role', id: 'a', title: 'A' },
          { kind: 'role', id: 'a', title: 'A2' }
        ],
        activeKey: 'role:a'
      }),
      JSON.stringify({ schemaVersion: 2, tabs: [{ kind: 'role', id: 'a', title: '' }] })
    ];
    for (const raw of invalid) expect(hydrateObjectTabs(raw)).toEqual(emptyObjectTabs());
    expect(
      hydrateObjectTabs(
        JSON.stringify({
          schemaVersion: 2,
          tabs: [{ kind: 'role', id: 'a', title: 'A' }],
          activeKey: 'role:missing'
        })
      )
    ).toEqual({ tabs: [{ kind: 'role', id: 'a', title: 'A' }], activeKey: null });
  });
});

describe('non-secret object drafts', () => {
  it('stores drafts by object prefix without crossing objects and clears on discard', () => {
    clearAllDrafts();
    writeDraft('role:one:settings', { name: 'A' });
    writeDraft('role:one:capabilities', { instructions: 'x' });
    writeDraft('role:one-more:settings', { name: 'B' });
    expect(hasObjectDrafts('role', 'one')).toBe(true);
    expect(hasObjectDrafts('role', 'two')).toBe(false);
    expect(readDraft<{ name: string }>('role:one:settings')?.name).toBe('A');
    clearObjectDrafts('role', 'one');
    expect(hasObjectDrafts('role', 'one')).toBe(false);
    expect(hasAnyDrafts()).toBe(true);
    clearAllDrafts();
    expect(hasAnyDrafts()).toBe(false);
  });
});
