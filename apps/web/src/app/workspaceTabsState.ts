export interface ChatTab {
  readonly chatId: string;
  readonly title: string;
}

export interface ChatTabsState {
  readonly tabs: readonly ChatTab[];
  readonly activeChatId: string | null;
}

export const CHAT_TABS_SCHEMA_VERSION = 1;

export function emptyTabs(): ChatTabsState {
  return { tabs: [], activeChatId: null };
}

export function openChat(state: ChatTabsState, tab: ChatTab): ChatTabsState {
  const existing = state.tabs.findIndex((item) => item.chatId === tab.chatId);
  const tabs =
    existing < 0
      ? [...state.tabs, tab]
      : state.tabs.map((item, index) => (index === existing ? tab : item));
  return { tabs, activeChatId: tab.chatId };
}

export function activateChat(state: ChatTabsState, chatId: string): ChatTabsState {
  if (!state.tabs.some((tab) => tab.chatId === chatId)) return state;
  return state.activeChatId === chatId ? state : { ...state, activeChatId: chatId };
}

export function closeChat(state: ChatTabsState, chatId: string): ChatTabsState {
  const index = state.tabs.findIndex((tab) => tab.chatId === chatId);
  if (index < 0) return state;
  const tabs = state.tabs.filter((tab) => tab.chatId !== chatId);
  if (state.activeChatId !== chatId) return { ...state, tabs };
  // This product chooses the right neighbour first, then the left, then neutral.
  const neighbour = tabs[index] ?? tabs[index - 1] ?? null;
  return { tabs, activeChatId: neighbour?.chatId ?? null };
}

export function renameChat(
  state: ChatTabsState,
  chatId: string,
  title: string
): ChatTabsState {
  if (!state.tabs.some((tab) => tab.chatId === chatId && tab.title !== title)) return state;
  return {
    ...state,
    tabs: state.tabs.map((tab) => (tab.chatId === chatId ? { ...tab, title } : tab))
  };
}

export function serializeTabs(state: ChatTabsState): string {
  return JSON.stringify({
    schemaVersion: CHAT_TABS_SCHEMA_VERSION,
    tabs: state.tabs,
    activeChatId: state.activeChatId
  });
}

export function hydrateTabs(raw: string | null | undefined): ChatTabsState {
  if (raw === null || raw === undefined || raw === '') return emptyTabs();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return emptyTabs();
    const record = parsed as Record<string, unknown>;
    if (record.schemaVersion !== CHAT_TABS_SCHEMA_VERSION) return emptyTabs();
    if (!Array.isArray(record.tabs)) return emptyTabs();
    const seen = new Set<string>();
    const tabs: ChatTab[] = [];
    for (const value of record.tabs) {
      if (!value || typeof value !== 'object') return emptyTabs();
      const tab = value as Record<string, unknown>;
      if (
        typeof tab.chatId !== 'string' ||
        tab.chatId.trim() === '' ||
        typeof tab.title !== 'string' ||
        tab.title.trim() === '' ||
        seen.has(tab.chatId)
      ) {
        return emptyTabs();
      }
      seen.add(tab.chatId);
      tabs.push({ chatId: tab.chatId, title: tab.title });
    }
    const activeChatId =
      typeof record.activeChatId === 'string' && seen.has(record.activeChatId)
        ? record.activeChatId
        : null;
    return { tabs, activeChatId };
  } catch {
    return emptyTabs();
  }
}
