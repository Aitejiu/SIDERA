import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode
} from 'react';
import { ArrowRight, Command, CornerDownLeft, FolderPlus, MessageSquare, Moon, PanelLeft, Plus, Search, Sun, Archive, Bot } from 'lucide-react';

import type { ChatSearchHit, ChatSummary, ChatWorkspaceSummary, RoleSummary } from '../../features/chat/types.js';
import { chatApi } from '../api/client.js';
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
  readonly onNavigate: (
    page: 'chats' | 'roles' | 'runtimes' | 'connections' | 'skills'
  ) => void;
}

type PaletteItem =
  | {
      readonly key: string;
      readonly kind: 'chat';
      readonly label: string;
      readonly hint: string;
      readonly chat: ChatSummary;
      readonly search?: readonly string[];
    }
  | {
      readonly key: string;
      readonly kind: 'role';
      readonly label: string;
      readonly hint: string;
      readonly role: RoleSummary;
      readonly search?: readonly string[];
    }
  | {
      readonly key: string;
      readonly kind: 'action';
      readonly label: string;
      readonly hint: string;
      readonly icon: 'new' | 'folder' | 'archive' | 'sidebar' | 'theme' | 'page';
      readonly search?: readonly string[];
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
  onToggleTheme,
  onNavigate
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [remoteState, setRemoteState] = useState<{
    readonly query: string;
    readonly hits: readonly ChatSearchHit[];
  }>({ query: '', hits: [] });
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
        isWorktree ? (branch !== null ? `🌿 Worktree · ${branch}` : '🌿 Worktree') : branch
      ]
        .filter((part): part is string => part !== null && part !== '')
        .join(' · ');
      return {
        key: `chat:${chat.chatId}`,
        kind: 'chat',
        label: title,
        hint,
        chat,
        search: [
          title,
          firstMessageByChatId[chat.chatId] ?? '',
          branch ?? '',
          project,
          chat.directory ?? '',
          role?.name ?? '',
          isWorktree ? 'worktree' : ''
        ]
      };
    });
    const roleItems: PaletteItem[] = roles
      .filter((role) => !role.archived && role.runnable)
      .map((role) => ({
        key: `role:${role.roleId}`,
        kind: 'role',
        label: role.name || '未命名智能体',
        hint: '使用该智能体新建对话',
        role,
        search: [role.description ?? '']
      }));
    const actions: PaletteItem[] = [
      {
        key: 'action:page:chats',
        kind: 'action',
        label: '前往：对话',
        hint: '对话列表与历史会话',
        icon: 'page',
        run: () => onNavigate('chats')
      },
      {
        key: 'action:page:roles',
        kind: 'action',
        label: '前往：智能体',
        hint: '智能体与技能挂载',
        icon: 'page',
        run: () => onNavigate('roles')
      },
      {
        key: 'action:page:runtimes',
        kind: 'action',
        label: '前往：运行时',
        hint: '本机 CLI 与模型配置',
        icon: 'page',
        run: () => onNavigate('runtimes')
      },
      {
        key: 'action:page:connections',
        kind: 'action',
        label: '前往：连接与凭据',
        hint: 'MCP、凭据与记忆连接',
        icon: 'page',
        run: () => onNavigate('connections')
      },
      {
        key: 'action:page:skills',
        kind: 'action',
        label: '前往：技能库',
        hint: '技能资源与目录导入',
        icon: 'page',
        run: () => onNavigate('skills')
      },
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
    onNavigate,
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
      matchesAnyPinyin([item.label, item.hint, ...(item.search ?? [])], normalized)
    );
  }, [items, query]);

  useEffect(() => {
    if (!open) {
      setRemoteState({ query: '', hits: [] });
      return;
    }
    const normalized = query.trim();
    if (normalized.length < 2) {
      setRemoteState({ query: '', hits: [] });
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void chatApi
        .searchChats(normalized, controller.signal)
        .then((hits) => {
          if (!controller.signal.aborted) {
            setRemoteState({ query: normalized, hits });
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setRemoteState({ query: normalized, hits: [] });
          }
        });
    }, 120);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [open, query]);

  const normalizedQuery = query.trim();
  const activeRemoteHits =
    remoteState.query === normalizedQuery ? remoteState.hits : [];
  const hitByChatId = useMemo(
    () => new Map(activeRemoteHits.map((hit) => [hit.chatId, hit.snippet])),
    [activeRemoteHits]
  );

  const groups = useMemo<
    readonly { readonly label: string; readonly items: readonly PaletteItem[] }[]
  >(() => {
    type ChatItem = Extract<PaletteItem, { kind: 'chat' }>;
    type RoleItem = Extract<PaletteItem, { kind: 'role' }>;
    type ActionItem = Extract<PaletteItem, { kind: 'action' }>;
    const localChatItems = filtered.filter(
      (item): item is ChatItem => item.kind === 'chat'
    );
    const localChatIds = new Set(localChatItems.map((item) => item.chat.chatId));
    const chatItems: ChatItem[] = localChatItems.map((item) => {
      const snippet = hitByChatId.get(item.chat.chatId);
      if (snippet === undefined) return item;
      if (matchesAnyPinyin([item.label, item.hint], normalizedQuery)) return item;
      return {
        ...item,
        hint: item.hint ? `匹配内容：${snippet} · ${item.hint}` : `匹配内容：${snippet}`
      };
    });
    if (normalizedQuery.length >= 2) {
      const byId = new Map(chats.map((chat) => [chat.chatId, chat]));
      for (const hit of activeRemoteHits) {
        if (localChatIds.has(hit.chatId)) continue;
        const chat = byId.get(hit.chatId);
        if (chat === undefined) continue;
        const role = roleById.get(chat.roleId);
        chatItems.push({
          key: `chat-remote:${chat.chatId}`,
          kind: 'chat',
          label: deriveChatTaskTitle(chat, role?.name, firstMessageByChatId[chat.chatId]),
          hint: `匹配内容：${hit.snippet}`,
          chat,
          search: [hit.snippet]
        });
      }
    }
    const roleItems = filtered.filter(
      (item): item is RoleItem => item.kind === 'role'
    );
    const actionItems = filtered.filter(
      (item): item is ActionItem => item.kind === 'action'
    );
    return [
      { label: '会话', items: chatItems },
      { label: '智能体', items: roleItems },
      { label: '快捷动作', items: actionItems }
    ].filter((group) => group.items.length > 0);
  }, [
    activeRemoteHits,
    chats,
    filtered,
    firstMessageByChatId,
    hitByChatId,
    normalizedQuery,
    roleById
  ]);

  const flatItems = useMemo<readonly PaletteItem[]>(
    () => groups.flatMap((group) => group.items),
    [groups]
  );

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
    setActiveIndex((current) => (current >= flatItems.length ? 0 : current));
  }, [flatItems.length]);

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
      setActiveIndex((current) => (flatItems.length === 0 ? 0 : (current + 1) % flatItems.length));
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((current) =>
        flatItems.length === 0 ? 0 : (current - 1 + flatItems.length) % flatItems.length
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
      setActiveIndex(Math.max(0, flatItems.length - 1));
      return;
    }
    if (event.key === 'Enter') {
      const item = flatItems[activeIndex];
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

  const highlightHint = (hint: string): ReactNode => {
    const normalized = query.trim();
    const renderPlainSegment = (segment: string, keyPrefix: string): ReactNode => {
      const emojiIdx = segment.indexOf('🌿 ');
      if (emojiIdx < 0) return segment;
      const before = segment.slice(0, emojiIdx);
      const after = segment.slice(emojiIdx + '🌿 '.length);
      return (
        <Fragment key={keyPrefix}>
          {before}
          <span
            key={`${keyPrefix}-wt-emoji`}
            className="command-palette__hint-emoji"
            style={{ marginRight: 4 }}
          >
            {'🌿 '}
          </span>
          {renderPlainSegment(after, `${keyPrefix}-rest`)}
        </Fragment>
      );
    };
    if (normalized === '') return renderPlainSegment(hint, 'plain');
    const lower = hint.toLocaleLowerCase();
    const needle = normalized.toLocaleLowerCase();
    const parts: ReactNode[] = [];
    let cursor = 0;
    let key = 0;
    while (cursor < hint.length) {
      const index = lower.indexOf(needle, cursor);
      if (index < 0) {
        parts.push(renderPlainSegment(hint.slice(cursor), `tail-${key}`));
        break;
      }
      if (index > cursor) {
        parts.push(renderPlainSegment(hint.slice(cursor, index), `seg-${key}`));
      }
      parts.push(
        <mark className="command-palette__mark" key={`hint-mark-${key++}`}>
          {hint.slice(index, index + normalized.length)}
        </mark>
      );
      cursor = index + normalized.length;
    }
    return parts;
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
      case 'page':
        return <ArrowRight size={15} aria-hidden="true" />;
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
                        <span className="command-palette__hint">
                          {highlightHint(item.hint)}
                        </span>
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
