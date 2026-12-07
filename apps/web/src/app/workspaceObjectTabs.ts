import { hydrateTabs, type ChatTabsState } from './workspaceTabsState.js';

export type ObjectKind = 'chat' | 'role' | 'runtime' | 'runtime-config' | 'skill';

export interface ObjectTab {
  readonly kind: ObjectKind;
  readonly id: string;
  readonly title: string;
}

export interface ObjectTabsState {
  readonly tabs: readonly ObjectTab[];
  readonly activeKey: string | null;
}

export const OBJECT_TABS_SCHEMA_VERSION = 2;
export const OBJECT_TABS_STORAGE_KEY = 'workbench.workspace-tabs.v2';

export function objectTabKey(kind: ObjectKind, id: string): string {
  return `${kind}:${id}`;
}

export function emptyObjectTabs(): ObjectTabsState {
  return { tabs: [], activeKey: null };
}

export function objectNeutralPath(kind: ObjectKind): string {
  switch (kind) {
    case 'chat':
      return '/chats';
    case 'role':
      return '/roles';
    case 'runtime':
      return '/runtimes';
    case 'runtime-config':
      return '/runtime-configs';
    case 'skill':
      return '/skills';
  }
}

export function objectPath(kind: ObjectKind, id: string): string {
  switch (kind) {
    case 'chat':
      return `/chats/${encodeURIComponent(id)}`;
    case 'role':
      return `/roles/${encodeURIComponent(id)}`;
    case 'runtime':
      return `/runtimes/${encodeURIComponent(id)}`;
    case 'runtime-config':
      return `/runtime-configs/${encodeURIComponent(id)}`;
    case 'skill':
      return `/skills/${encodeURIComponent(id)}`;
  }
}

export function openObjectTab(state: ObjectTabsState, tab: ObjectTab): ObjectTabsState {
  const key = objectTabKey(tab.kind, tab.id);
  const existing = state.tabs.findIndex((item) => objectTabKey(item.kind, item.id) === key);
  const tabs =
    existing < 0
      ? [...state.tabs, tab]
      : state.tabs.map((item, index) => (index === existing ? tab : item));
  return { tabs, activeKey: key };
}

export function activateObjectTab(state: ObjectTabsState, key: string): ObjectTabsState {
  if (!state.tabs.some((tab) => objectTabKey(tab.kind, tab.id) === key)) return state;
  return state.activeKey === key ? state : { ...state, activeKey: key };
}

export function closeObjectTab(state: ObjectTabsState, key: string): ObjectTabsState {
  const index = state.tabs.findIndex((tab) => objectTabKey(tab.kind, tab.id) === key);
  if (index < 0) return state;
  const tabs = state.tabs.filter((tab) => objectTabKey(tab.kind, tab.id) !== key);
  if (state.activeKey !== key) return { ...state, tabs };
  // Keep the accepted W06 close behaviour: right neighbour, then left.
  const neighbour = tabs[index] ?? tabs[index - 1] ?? null;
  return { tabs, activeKey: neighbour === null ? null : objectTabKey(neighbour.kind, neighbour.id) };
}

export function renameObjectTab(
  state: ObjectTabsState,
  kind: ObjectKind,
  id: string,
  title: string
): ObjectTabsState {
  const key = objectTabKey(kind, id);
  const current = state.tabs.find((tab) => objectTabKey(tab.kind, tab.id) === key);
  if (current === undefined || current.title === title) return state;
  return {
    ...state,
    tabs: state.tabs.map((tab) =>
      objectTabKey(tab.kind, tab.id) === key ? { ...tab, title } : tab
    )
  };
}

export function serializeObjectTabs(state: ObjectTabsState): string {
  return JSON.stringify({
    schemaVersion: OBJECT_TABS_SCHEMA_VERSION,
    tabs: state.tabs,
    activeKey: state.activeKey
  });
}

function validKind(value: unknown): value is ObjectKind {
  return (
    value === 'chat' ||
    value === 'role' ||
    value === 'runtime' ||
    value === 'runtime-config' ||
    value === 'skill'
  );
}

function fromLegacy(value: ChatTabsState): ObjectTabsState {
  const tabs = value.tabs.map((tab) => ({ kind: 'chat' as const, id: tab.chatId, title: tab.title }));
  const active = tabs.find((tab) => tab.id === value.activeChatId);
  return {
    tabs,
    activeKey: active === undefined ? null : objectTabKey(active.kind, active.id)
  };
}

export function hydrateObjectTabs(
  raw: string | null | undefined,
  legacyRaw?: string | null
): ObjectTabsState {
  if (raw === null || raw === undefined || raw === '') {
    return fromLegacy(hydrateTabs(legacyRaw));
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return fromLegacy(hydrateTabs(legacyRaw));
    const record = parsed as Record<string, unknown>;
    if (record.schemaVersion !== OBJECT_TABS_SCHEMA_VERSION || !Array.isArray(record.tabs)) {
      return fromLegacy(hydrateTabs(legacyRaw));
    }
    const seen = new Set<string>();
    const tabs: ObjectTab[] = [];
    for (const value of record.tabs) {
      if (!value || typeof value !== 'object') return fromLegacy(hydrateTabs(legacyRaw));
      const tab = value as Record<string, unknown>;
      // The terminal entry point was removed from the Web UI. Older tab caches
      // legitimately contain `kind:'terminal'`; drop just those entries and keep
      // every other open object instead of failing the whole tab restore.
      if (tab.kind === 'terminal') continue;
      if (!validKind(tab.kind) || typeof tab.id !== 'string' || tab.id.trim() === '') {
        return fromLegacy(hydrateTabs(legacyRaw));
      }
      if (typeof tab.title !== 'string' || tab.title.trim() === '') {
        return fromLegacy(hydrateTabs(legacyRaw));
      }
      const key = objectTabKey(tab.kind, tab.id);
      if (seen.has(key)) return fromLegacy(hydrateTabs(legacyRaw));
      seen.add(key);
      tabs.push({ kind: tab.kind, id: tab.id, title: tab.title });
    }
    const activeKey =
      typeof record.activeKey === 'string' && seen.has(record.activeKey)
        ? record.activeKey
        : null;
    return { tabs, activeKey };
  } catch {
    return fromLegacy(hydrateTabs(legacyRaw));
  }
}
