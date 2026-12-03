import { AlertCircle, Pause, Plus } from 'lucide-react';

import type { ChatSummary, RoleSummary } from './types.js';

interface ChatListProps {
  readonly chats: readonly ChatSummary[];
  readonly activeChatId: string | null;
  readonly roles: readonly RoleSummary[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly onRetry: () => void;
  readonly onSelect: (chat: ChatSummary) => void;
  readonly onNew: () => void;
}

function roleName(roles: readonly RoleSummary[], roleId: string): string {
  return roles.find((role) => role.roleId === roleId)?.name ?? '未识别角色';
}

function initial(value: string): string {
  const first = value.trim().charAt(0);
  return first === '' ? '?' : first.toLocaleUpperCase();
}

function updatedLabel(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' }).format(date);
  }
  return new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' }).format(date);
}

export function ChatList({
  chats,
  activeChatId,
  roles,
  loading,
  error,
  onRetry,
  onSelect,
  onNew
}: ChatListProps) {
  return (
    <aside className="chat-list" aria-label="聊天列表">
      <header className="chat-list__header">
        <h1>对话</h1>
        <button
          type="button"
          className="icon-button"
          aria-label="新建聊天"
          title="新建聊天"
          onClick={onNew}
        >
          <Plus size={18} aria-hidden="true" />
        </button>
      </header>

      <div className="chat-list__scroll">
        {loading ? <p className="list-state">正在读取聊天…</p> : null}
        {!loading && error ? (
          <div className="list-state list-state--error" role="alert">
            <AlertCircle size={17} aria-hidden="true" />
            <p>{error}</p>
            <button type="button" className="quiet-button" onClick={onRetry}>
              重试
            </button>
          </div>
        ) : null}
        {!loading && !error && chats.length === 0 ? (
          <div className="list-state list-state--empty">
            <p>还没有聊天。</p>
            <button type="button" className="quiet-button" onClick={onNew}>
              新建聊天
            </button>
          </div>
        ) : null}
        {!loading && !error
          ? chats.map((chat) => {
              const role = roleName(roles, chat.roleId);
              const active = chat.chatId === activeChatId;
              return (
                <button
                  key={chat.chatId}
                  type="button"
                  className={`chat-list__row${active ? ' is-active' : ''}`}
                  aria-current={active ? 'page' : undefined}
                  onClick={() => onSelect(chat)}
                >
                  <span className="chat-list__avatar" aria-hidden="true">
                    {initial(role)}
                  </span>
                  <span className="chat-list__body">
                    <span className="chat-list__title-line">
                      <strong>{chat.title || '未命名聊天'}</strong>
                      <time dateTime={chat.updatedAt}>{updatedLabel(chat.updatedAt)}</time>
                    </span>
                    <span className="chat-list__subline">
                      {chat.queuePaused ? (
                        <Pause size={12} aria-label="队列已暂停" />
                      ) : null}
                      <span>{role}</span>
                      {chat.currentExecutionState === 'running' ? (
                        <span className="chat-list__live">生成中</span>
                      ) : null}
                    </span>
                  </span>
                </button>
              );
            })
          : null}
      </div>
    </aside>
  );
}
