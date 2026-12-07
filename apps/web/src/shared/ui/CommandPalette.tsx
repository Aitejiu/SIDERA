import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Command, CornerDownLeft, FolderPlus, MessageSquare, Moon, PanelLeft, Plus, Search, Sun, Archive, Bot } from 'lucide-react';

import type { ChatSummary, ChatWorkspaceSummary, RoleSummary } from '../../features/chat/types.js';
import {
  chatBranchLabel,
  chatIsWorktree,
  chatProjectPath,
  deriveChatTaskTitle,
  projectNameFromPath
} from '../../features/chat/chatOverview.js';
import { matchesAnyPinyin } from './pinyinMatch.js';
import { isTopOverlay, pushOverlay, removeOverlay } from './overlayStack.js';
import { isComposingKey } from './imeGuard.js';
import { ActorAvatar } from '../../features/roles/ActorAvatar.js';

export interface CommandPaletteProps {
  readonly open: boolean;
  readonly chats: readonly ChatSummary[];
  readonly roles: readonly RoleSummary[];
  readonly activeChatId?: string | null;
  readonly firstMessageByChatId?: Readonly<Record<string, string>>;
  readonly workspaceByChatId?: Readonly<Record<string, ChatWorkspaceSummary>>;
  readonly theme: 'light' | 'dark' | 'system';
  readonly onClose: () => void;
  readonly onSelectChat: (chat: ChatSummary) => void;
  readonly onNewChatWithRole: (roleId: string) => void;
  readonly onNewChat: () => void;
  readonly onNewChatInDirectory: (directory: string) => void;
  readonly onOpenArchived: () => void;
  readonly onToggleSidebar: () => void;
  readonly onToggleTheme: () => void;
}

type PaletteItem =
  | {
      readonly key: string;
      readonly kind: 'chat';
      readonly label: string;
      readonly hint: string;
      readonly chat: ChatSummary;
    }
  | {
      readonly key: string;
      readonly kind: 'role';
      readonly label: string;
      readonly hint: string;
      readonly role: RoleSummary;
    }
  | {
      readonly key: string;
      readonly kind: 'action';
      readonly label: string;
      readonly hint: string;
      readonly icon: 'new' | 'folder' | 'archive' | 'sidebar' | 'theme';
      readonly run: () => void;
    };

export function CommandPalette({
  open,
  chats,
  roles,
  activeChatId = null,
  firstMessageByChatId = {},
  workspaceByChatId = {},
  theme,
  onClose,
  onSelectChat,
  onNewChatWithRole,
  onNewChat,
  onNewChatInDirectory,
  onOpenArchived,
  onToggleSidebar,
  onToggleTheme
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const tokenRef = useRef<symbol>(Symbol('command-palette'));
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const restoreOnCloseRef = useRef(true);
  const frameRef = useRef<number | null>(null);

  const roleById = useMemo(() => new Map(roles.map((role) => [role.roleId, role])), [roles]);

  const projectDirectories = useMemo(() => {
    const seen = new Map<string, string>();
    for (const chat of chats) {
      if (chat.directory === undefined || chat.directory === '') continue;
      if (!seen.has(chat.directory)) {
        seen.set(chat.directory, projectNameFromPath(chat.directory));
      }
    }
    return [...seen.entries()].map(([directory, label]) => ({ directory, label }));
  }, [chats]);

  const items = useMemo<readonly PaletteItem[]>(() => {
    const chatItems: PaletteItem[] = chats.map((chat) => {
      const role = roleById.get(chat.roleId);
      const title = deriveChatTaskTitle(chat, role?.name, firstMessageByChatId[chat.chatId]);
      const workspace = workspaceByChatId[chat.chatId];
      const project = projectNameFromPath(chatProjectPath(chat, workspace));
      const branch = chatBranchLabel(chat, workspace);
      const isWorktree = chatIsWorktree(chat, workspace);
      const hint = [
        chat.parentChatId !== undefined ? '子任务' : null,
        project,
        isWorktree ? '🌿 worktree' : null,
        branch
      ]
        .filter((part): part is string => part !== null && part !== '')
        .join(' · ');
      return {
        key: `chat:${chat.chatId}`,
        kind: 'chat',
        label: title,
        hint,
        chat
      };
    });
    const roleItems: PaletteItem[] = roles
      .filter((role) => !role.archived && role.runnable)
      .map((role) => ({
        key: `role:${role.roleId}`,
        kind: 'role',
        label: role.name || '未命名智能体',
        hint: '使用该智能体新建对话',
        role
      }));
    const actions: PaletteItem[] = [
      {
        key: 'action:new',
        kind: 'action',
        label: '新建日常对话',
        hint: '未绑定目录，随时秒聊',
        icon: 'new',
        run: onNewChat
      },
      ...projectDirectories.map(
        (project): PaletteItem => ({
          key: `action:project:${project.directory}`,
          kind: 'action',
          label: `在 ${project.label} 新建对话`,
          hint: project.directory,
          icon: 'folder',
          run: () => onNewChatInDirectory(project.directory)
        })
      ),
      {
        key: 'action:archived',
        kind: 'action',
        label: '切换到已归档会话视图',
        hint: '恢复或彻底删除归档会话',
        icon: 'archive',
        run: onOpenArchived
      },
      {
        key: 'action:sidebar',
        kind: 'action',
        label: '切换会话侧栏展开/收起',
        hint: '⌘B',
        icon: 'sidebar',
        run: onToggleSidebar
      },
      {
        key: 'action:theme',
        kind: 'action',
        label: theme === 'dark' ? '切换到浅色主题' : '切换到深色主题',
        hint: '外观与布局',
        icon: 'theme',
        run: onToggleTheme
      }
    ];
    return [...chatItems, ...roleItems, ...actions];
  }, [
    chats,
    firstMessageByChatId,
    onNewChat,
    onNewChatInDirectory,
    onOpenArchived,
    onToggleSidebar,
    onToggleTheme,
    projectDirectories,
    roleById,
    roles,
    theme,
    workspaceByChatId
  ]);

  const filtered = useMemo(() => {
    const normalized = query.trim();
    if (normalized === '') return items;
    return items.filter((item) =>
      matchesAnyPinyin([item.label, item.hint], normalized)
    );
  }, [items, query]);

  const groups = useMemo(() => {
    const chat = filtered.filter((item) => item.kind === 'chat');
    const role = filtered.filter((item) => item.kind === 'role');
    const action = filtered.filter((item) => item.kind === 'action');
    return [
      { label: '会话', items: chat },
      { label: '智能体', items: role },
      { label: '快捷动作', items: action }
    ].filter((group) => group.items.length > 0);
  }, [filtered]);

  useEffect(() => {
    if (!open) return;
    restoreFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    restoreOnCloseRef.current = true;
    pushOverlay(tokenRef.current);
    setQuery('');
    setActiveIndex(0);
    frameRef.current = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => {
      removeOverlay(tokenRef.current);
      if (frameRef.current !== null) {
        window.cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
      const restore = restoreFocusRef.current;
      if (restoreOnCloseRef.current && restore !== null && restore.isConnected) {
        restore.focus();
      }
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handleEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (isComposingKey(event)) return;
      if (!isTopOverlay(tokenRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      restoreOnCloseRef.current = true;
      onClose();
    };
    document.addEventListener('keydown', handleEscape, true);
    return () => document.removeEventListener('keydown', handleEscape, true);
  }, [onClose, open]);

  useEffect(() => {
    setActiveIndex((current) => (current >= filtered.length ? 0 : current));
  }, [filtered.length]);

  useEffect(() => {
    const option = listRef.current?.querySelector<HTMLElement>(
      `[data-palette-index="${activeIndex}"]`
    );
    option?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target === null) return;
      if (dialogRef.current?.contains(target)) return;
      restoreOnCloseRef.current = true;
      onClose();
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    return () => document.removeEventListener('pointerdown', handlePointerDown, true);
  }, [onClose, open]);

  if (!open) return null;

  const runItem = (item: PaletteItem) => {
    restoreOnCloseRef.current = false;
    if (item.kind === 'chat') onSelectChat(item.chat);
    else if (item.kind === 'role') onNewChatWithRole(item.role.roleId);
    else item.run();
    onClose();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isComposingKey(event)) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((current) => (filtered.length === 0 ? 0 : (current + 1) % filtered.length));
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((current) =>
        filtered.length === 0 ? 0 : (current - 1 + filtered.length) % filtered.length
      );
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      setActiveIndex(0);
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      setActiveIndex(Math.max(0, filtered.length - 1));
      return;
    }
    if (event.key === 'Enter') {
      const item = filtered[activeIndex];
      if (item === undefined) return;
      event.preventDefault();
      runItem(item);
      return;
    }
    if (event.key === 'Tab' && dialogRef.current !== null) {
      const focusable = dialogRef.current.querySelectorAll<HTMLElement>(
        'input, button:not([disabled]), [tabindex]:not([tabindex="-1"])'
      );
      if (focusable.length === 0) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  };

  const iconFor = (item: PaletteItem) => {
    if (item.kind === 'chat') {
      const role = roleById.get(item.chat.roleId);
      return <ActorAvatar name={role?.name ?? '助手'} avatar={role?.avatar} size={20} />;
    }
    if (item.kind === 'role') {
      return <ActorAvatar name={item.role.name} avatar={item.role.avatar} size={20} />;
    }
    switch (item.icon) {
      case 'new':
        return <Plus size={15} aria-hidden="true" />;
      case 'folder':
        return <FolderPlus size={15} aria-hidden="true" />;
      case 'archive':
        return <Archive size={15} aria-hidden="true" />;
      case 'sidebar':
        return <PanelLeft size={15} aria-hidden="true" />;
      case 'theme':
        return theme === 'dark' ? <Sun size={15} aria-hidden="true" /> : <Moon size={15} aria-hidden="true" />;
    }
  };

  let runningIndex = -1;
  return (
    <div className="command-palette-backdrop" role="presentation">
      <div
        ref={dialogRef}
        className="command-palette"
        role="dialog"
        aria-modal="true"
        aria-label="快速跳转"
        onKeyDown={handleKeyDown}
      >
        <label className="command-palette__search">
          <Search size={15} aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            placeholder="搜索会话、智能体或输入动作…"
            aria-label="搜索会话、智能体或动作"
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
          />
          <kbd>⌘K</kbd>
        </label>
        <div ref={listRef} className="command-palette__list" role="listbox" aria-label="快速跳转结果">
          {groups.length === 0 ? (
            <p className="command-palette__empty">没有匹配结果。</p>
          ) : (
            groups.map((group) => (
              <section key={group.label} className="command-palette__group">
                <p className="command-palette__group-label">{group.label}</p>
                {group.items.map((item) => {
                  runningIndex += 1;
                  const index = runningIndex;
                  const selected = index === activeIndex;
                  return (
                    <button
                      key={item.key}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      data-palette-index={index}
                      className={`command-palette__item${selected ? ' is-active' : ''}${
                        item.kind === 'chat' && item.chat.chatId === activeChatId ? ' is-current' : ''
                      }`}
                      onPointerMove={() => setActiveIndex(index)}
                      onClick={() => runItem(item)}
                    >
                      <span className="command-palette__icon">{iconFor(item)}</span>
                      <span className="command-palette__body">
                        <span className="command-palette__label">{item.label}</span>
                        <span className="command-palette__hint">{item.hint}</span>
                      </span>
                      {item.kind === 'action' ? (
                        <CornerDownLeft size={13} aria-hidden="true" />
                      ) : item.kind === 'chat' ? (
                        <MessageSquare size={12} aria-hidden="true" />
                      ) : (
                        <Bot size={12} aria-hidden="true" />
                      )}
                    </button>
                  );
                })}
              </section>
            ))
          )}
        </div>
        <footer className="command-palette__footer">
          <span>
            <Command size={12} aria-hidden="true" /> ↑↓ 选择 · Enter 执行 · Esc 关闭
          </span>
        </footer>
      </div>
    </div>
  );
}
