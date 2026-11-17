import { useCallback, useEffect, useMemo, useState } from 'react';
import { MessageSquare } from 'lucide-react';

import { chatApi } from './shared/api/client.js';
import { ChatList } from './features/chat/ChatList.js';
import { ChatWorkspace } from './features/chat/ChatWorkspace.js';
import { NewChat } from './features/chat/NewChat.js';
import {
  activateChat,
  closeChat,
  emptyTabs,
  hydrateTabs,
  openChat,
  renameChat,
  serializeTabs,
  type ChatTabsState
} from './app/workspaceTabsState.js';
import type {
  ChatSummary,
  RoleSummary,
  RuntimeConfigSummary
} from './features/chat/types.js';
import { Sidebar } from './app/Sidebar.js';

const TAB_STORAGE_KEY = 'workbench.chat-tabs.v1';

type Route = { readonly kind: 'neutral' } | { readonly kind: 'chat'; readonly chatId: string };

function readRoute(): Route {
  const match = window.location.pathname.match(/^\/chats\/([^/]+)\/?$/);
  if (match?.[1]) {
    try {
      return { kind: 'chat', chatId: decodeURIComponent(match[1]) };
    } catch {
      return { kind: 'neutral' };
    }
  }
  return { kind: 'neutral' };
}

function navigate(path: string): void {
  if (window.location.pathname !== path) {
    window.history.pushState({}, '', path);
  }
}

function chatPath(chatId: string): string {
  return `/chats/${encodeURIComponent(chatId)}`;
}

function loadTabs(): ChatTabsState {
  try {
    return hydrateTabs(window.sessionStorage.getItem(TAB_STORAGE_KEY));
  } catch {
    return emptyTabs();
  }
}

function saveTabs(tabs: ChatTabsState): void {
  try {
    window.sessionStorage.setItem(TAB_STORAGE_KEY, serializeTabs(tabs));
  } catch {
    // Session storage can be unavailable in hardened browser profiles.
  }
}

export function App() {
  const [chats, setChats] = useState<readonly ChatSummary[]>([]);
  const [roles, setRoles] = useState<readonly RoleSummary[]>([]);
  const [configs, setConfigs] = useState<readonly RuntimeConfigSummary[]>([]);
  const [tabs, setTabs] = useState<ChatTabsState>(loadTabs);
  const [route, setRoute] = useState<Route>(readRoute);
  const [newChatOpen, setNewChatOpen] = useState(false);
  const [loadingChats, setLoadingChats] = useState(true);
  const [chatError, setChatError] = useState<string | null>(null);
  const [roleError, setRoleError] = useState<string | null>(null);
  const [rolesLoaded, setRolesLoaded] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const refreshChats = useCallback(async () => {
    try {
      const next = await chatApi.listChats();
      setChats([...next].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)));
      setChatError(null);
    } catch (error) {
      setChatError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoadingChats(false);
    }
  }, []);

  useEffect(() => {
    void refreshChats();
    void chatApi
      .listRoles()
      .then((next) => {
        setRoles(next);
        setRoleError(null);
      })
      .catch((error: unknown) => {
        setRoleError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => setRolesLoaded(true));
    void chatApi.listRuntimeConfigs().then(setConfigs).catch(() => setConfigs([]));
  }, [refreshChats]);

  useEffect(() => {
    saveTabs(tabs);
  }, [tabs]);

  useEffect(() => {
    const onPopState = () => {
      const next = readRoute();
      setRoute(next);
      setNewChatOpen(false);
      if (next.kind === 'chat') {
        const chat = chats.find((item) => item.chatId === next.chatId);
        if (chat) {
          setTabs((current) => openChat(current, { chatId: chat.chatId, title: chat.title }));
        }
      } else {
        setTabs((current) => ({ ...current, activeChatId: null }));
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [chats]);

  useEffect(() => {
    if (route.kind === 'neutral') {
      setTabs((current) => (current.activeChatId === null ? current : { ...current, activeChatId: null }));
      return;
    }
    const chat = chats.find((item) => item.chatId === route.chatId);
    if (chat) {
      setTabs((current) => {
        const existing = current.tabs.find((tab) => tab.chatId === chat.chatId);
        if (existing?.title === chat.title && current.activeChatId === chat.chatId) return current;
        return openChat(current, { chatId: chat.chatId, title: chat.title });
      });
    }
  }, [chats, route]);

  useEffect(() => {
    if (loadingChats) return;
    setTabs((current) => {
      const known = new Set(chats.map((chat) => chat.chatId));
      const nextTabs = current.tabs.filter((tab) => known.has(tab.chatId));
      const activeChatId =
        current.activeChatId !== null && known.has(current.activeChatId)
          ? current.activeChatId
          : null;
      if (nextTabs.length === current.tabs.length && activeChatId === current.activeChatId) {
        return current;
      }
      return { tabs: nextTabs, activeChatId };
    });
  }, [chats, loadingChats]);

  const activeChat = useMemo(
    () => (route.kind === 'chat' ? chats.find((chat) => chat.chatId === route.chatId) : undefined),
    [chats, route]
  );

  const handleOpenChats = useCallback(() => {
    setNewChatOpen(false);
    setTabs((current) => ({ ...current, activeChatId: null }));
    navigate('/chats');
    setRoute({ kind: 'neutral' });
  }, []);

  const handleSelectChat = useCallback((chat: ChatSummary) => {
    setNewChatOpen(false);
    setTabs((current) => openChat(current, { chatId: chat.chatId, title: chat.title }));
    navigate(chatPath(chat.chatId));
    setRoute({ kind: 'chat', chatId: chat.chatId });
  }, []);

  const handleNewChat = useCallback(() => {
    setNewChatOpen(true);
    setTabs((current) => ({ ...current, activeChatId: null }));
    navigate('/chats');
    setRoute({ kind: 'neutral' });
  }, []);

  const handleCloseTab = useCallback(
    (chatId: string) => {
      const next = closeChat(tabs, chatId);
      setTabs(next);
      if (next.activeChatId !== tabs.activeChatId) {
        if (next.activeChatId) {
          navigate(chatPath(next.activeChatId));
          setRoute({ kind: 'chat', chatId: next.activeChatId });
        } else {
          navigate('/chats');
          setRoute({ kind: 'neutral' });
        }
      }
    },
    [tabs]
  );

  const handleActivateTab = useCallback((chatId: string) => {
    setNewChatOpen(false);
    setTabs((current) => activateChat(current, chatId));
    navigate(chatPath(chatId));
    setRoute({ kind: 'chat', chatId });
  }, []);

  const handleChatChanged = useCallback((chat: ChatSummary) => {
    setChats((current) => {
      const existing = current.some((item) => item.chatId === chat.chatId);
      const next = existing
        ? current.map((item) => (item.chatId === chat.chatId ? chat : item))
        : [chat, ...current];
      return [...next].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    });
    setTabs((current) => renameChat(current, chat.chatId, chat.title));
  }, []);

  const handleCreate = useCallback(
    async (roleId: string, directory: string | undefined) => {
      setCreateBusy(true);
      setCreateError(null);
      try {
        const chat = await chatApi.createChat({ roleId, ...(directory ? { directory } : {}) });
        setChats((current) => [chat, ...current.filter((item) => item.chatId !== chat.chatId)]);
        setNewChatOpen(false);
        setTabs((current) => openChat(current, { chatId: chat.chatId, title: chat.title }));
        navigate(chatPath(chat.chatId));
        setRoute({ kind: 'chat', chatId: chat.chatId });
      } catch (error) {
        setCreateError(error instanceof Error ? error.message : String(error));
      } finally {
        setCreateBusy(false);
      }
    },
    []
  );

  const handleArchive = useCallback(
    async (chat: ChatSummary) => {
      if (!window.confirm(`归档「${chat.title}」？历史会保留，列表将不再显示该聊天。`)) return;
      try {
        await chatApi.archiveChat(chat.chatId, chat.revision);
        setChats((current) => current.filter((item) => item.chatId !== chat.chatId));
        const next = closeChat(tabs, chat.chatId);
        setTabs(next);
        if (route.kind === 'chat' && route.chatId === chat.chatId) {
          if (next.activeChatId) {
            navigate(chatPath(next.activeChatId));
            setRoute({ kind: 'chat', chatId: next.activeChatId });
          } else {
            navigate('/chats');
            setRoute({ kind: 'neutral' });
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setChatError(message);
        throw error;
      }
    },
    [route, tabs]
  );

  const activeRole = activeChat
    ? roles.find((role) => role.roleId === activeChat.roleId)
    : undefined;

  return (
    <div className="app-shell">
      <Sidebar onOpenChats={handleOpenChats} />
      <div className="workspace-shell">
        <ChatList
          chats={chats}
          activeChatId={route.kind === 'chat' ? route.chatId : null}
          roles={roles}
          loading={loadingChats}
          error={chatError}
          onRetry={() => void refreshChats()}
          onSelect={handleSelectChat}
          onNew={handleNewChat}
        />
        <main className="chat-panel">
          {tabs.tabs.length > 0 ? (
            <div className="object-tabs" role="tablist" aria-label="打开的聊天">
              {tabs.tabs.map((tab) => (
                <div
                  className={`object-tab${tabs.activeChatId === tab.chatId ? ' is-active' : ''}`}
                  key={tab.chatId}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tabs.activeChatId === tab.chatId}
                    className="object-tab__label"
                    onClick={() => handleActivateTab(tab.chatId)}
                    title={tab.title}
                  >
                    {tab.title}
                  </button>
                  <button
                    type="button"
                    className="object-tab__close"
                    aria-label={`关闭 ${tab.title}`}
                    title={`关闭 ${tab.title}`}
                    onClick={() => handleCloseTab(tab.chatId)}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          ) : null}
          {newChatOpen ? (
            <NewChat
              roles={roles}
              loading={!rolesLoaded}
              error={roleError}
              busy={createBusy}
              submitError={createError}
              onCreate={handleCreate}
              onCancel={() => {
                setNewChatOpen(false);
                navigate('/chats');
                setRoute({ kind: 'neutral' });
              }}
            />
          ) : activeChat ? (
            <ChatWorkspace
              key={activeChat.chatId}
              chat={activeChat}
              role={activeRole}
              configs={configs}
              onChatChanged={handleChatChanged}
              onArchive={handleArchive}
            />
          ) : route.kind === 'chat' && !loadingChats ? (
            <div className="chat-neutral" role="status">
              <strong>找不到这个聊天</strong>
              <p>它可能已被归档，或链接中的聊天 ID 不属于当前本机工作台。</p>
              <button type="button" className="quiet-button" onClick={handleNewChat}>
                新建聊天
              </button>
            </div>
          ) : (
            <div className="chat-neutral" role="status">
              <MessageSquare
                className="chat-neutral__icon"
                size={40}
                strokeWidth={1.4}
                aria-hidden="true"
              />
              <strong>选择一个对话，或点 + 新建</strong>
              <p>聊天记录、执行状态和草稿都只在本机工作台中保存。</p>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
