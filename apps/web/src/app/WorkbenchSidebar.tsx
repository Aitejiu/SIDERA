import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import {
  AlertCircle,
  Bot,
  Boxes,
  ChevronDown,
  ChevronRight,
  Cpu,
  GitBranch,
  KeyRound,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Pause,
  Plus,
  Search,
  Settings,
  SlidersHorizontal,
  TerminalSquare,
  X
} from 'lucide-react';

import type { SidebarSection } from './Sidebar.js';
import type { WorkbenchSidebarGrouping } from './workbenchLayoutPrefs.js';
import type {
  ChatSummary,
  ChatWorkspaceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from '../features/chat/types.js';
import {
  chatBranchLabel,
  chatIsWorktree,
  chatProjectPath,
  deriveChatTaskTitle,
  projectNameFromPath
} from '../features/chat/chatOverview.js';
import { RuntimeBrandIcon } from '../features/runtimes/RuntimeBrandIcon.js';
import { ActorAvatar } from '../features/roles/ActorAvatar.js';

export interface WorkbenchSidebarProps {
  readonly active: SidebarSection;
  readonly chats?: readonly ChatSummary[];
  readonly activeChatId?: string | null;
  readonly roles?: readonly RoleSummary[];
  readonly configs?: readonly RuntimeConfigSummary[];
  readonly runtimes?: readonly RuntimeInstallation[];
  readonly workspaceByChatId?: Readonly<Record<string, ChatWorkspaceSummary>>;
  readonly firstMessageByChatId?: Readonly<Record<string, string>>;
  readonly loadingChats?: boolean;
  readonly chatError?: string | null;
  readonly loadingRoles?: boolean;
  readonly roleError?: string | null;
  readonly grouping?: WorkbenchSidebarGrouping;
  readonly onGroupingChange?: (next: WorkbenchSidebarGrouping) => void;
  readonly onNewChat?: () => void;
  readonly onNewChatInProject?: (directory: string) => void;
  readonly onOpenChats: () => void;
  readonly onOpenRoles: () => void;
  readonly onOpenSkills: () => void;
  readonly onOpenRuntimes: () => void;
  readonly onOpenTerminals?: () => void;
  readonly onOpenConnections: () => void;
  readonly onSelectChat?: (chat: ChatSummary) => void;
  readonly onChatWithRole?: (roleId: string) => void;
  readonly onOpenRoleSettings?: (roleId: string) => void;
  readonly onRetryChats?: () => void;
  readonly onRetryRoles?: () => void;
  readonly onCollapse?: () => void;
  readonly onToggleAppearance?: () => void;
  readonly appearanceOpen?: boolean;
  readonly appearanceButtonRef?: RefObject<HTMLButtonElement | null>;
  readonly isDrawer?: boolean;
  readonly showSessionTree?: boolean;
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

function shortDirectoryName(directory: string | undefined): string | null {
  if (!directory) return null;
  const trimmed = directory.replace(/[\\/]+$/, '');
  if (trimmed === '') return '/';
  const sepIndex = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return sepIndex >= 0 ? trimmed.slice(sepIndex + 1) : trimmed;
}

function navButtonClass(active: boolean): string {
  return `workbench-nav__item${active ? ' is-active' : ''}`;
}

function resolveRoleRuntime(
  role: RoleSummary | undefined,
  configById: ReadonlyMap<string, RuntimeConfigSummary>,
  runtimeById: ReadonlyMap<string, RuntimeInstallation>
): RuntimeInstallation | undefined {
  if (!role?.runtimeConfigId) return undefined;
  const config = configById.get(role.runtimeConfigId);
  if (!config?.runtimeId) return undefined;
  return runtimeById.get(config.runtimeId);
}

function renderRoleAvatar(
  role: RoleSummary | undefined,
  runtime: RuntimeInstallation | undefined,
  size: number,
  fallbackBoxSize?: number
) {
  if (role?.avatar !== undefined && role.avatar.trim() !== '') {
    return <ActorAvatar name={role.name} avatar={role.avatar} size={size} />;
  }
  if (runtime) {
    return <RuntimeBrandIcon kind={runtime.kind} brand={runtime.brand} size={size} />;
  }
  const boxSize = fallbackBoxSize ?? size + 8;
  return (
    <span
      className="workbench-agent-fallback-icon"
      style={{ width: boxSize, height: boxSize }}
      aria-hidden="true"
    >
      <Bot size={Math.max(12, size - 1)} />
    </span>
  );
}

export interface ChatLeftMiniRailProps {
  readonly chats?: readonly ChatSummary[];
  readonly activeChatId?: string | null;
  readonly activeRoleId?: string | null;
  readonly roles?: readonly RoleSummary[];
  readonly configs?: readonly RuntimeConfigSummary[];
  readonly runtimes?: readonly RuntimeInstallation[];
  readonly onExpand: () => void;
  readonly onNewChat?: () => void;
  readonly onSelectChat?: (chat: ChatSummary) => void;
  readonly onOpenRoleNewChat?: (roleId: string) => void;
}

export function ChatLeftMiniRail({
  chats = [],
  activeChatId = null,
  activeRoleId = null,
  roles = [],
  configs = [],
  runtimes = [],
  onExpand,
  onNewChat,
  onSelectChat,
  onOpenRoleNewChat
}: ChatLeftMiniRailProps) {
  const configById = useMemo(
    () => new Map(configs.map((config) => [config.runtimeConfigId, config])),
    [configs]
  );
  const runtimeById = useMemo(
    () => new Map(runtimes.map((runtime) => [runtime.runtimeId, runtime])),
    [runtimes]
  );
  const activeRoles = useMemo(() => roles.filter((role) => !role.archived), [roles]);

  const roleChatStats = useMemo(() => {
    const map = new Map<
      string,
      { readonly latestActive?: ChatSummary; readonly activeCount: number; readonly running: boolean }
    >();
    for (const chat of chats) {
      if (chat.status === 'archived') continue;
      const existing = map.get(chat.roleId);
      const isRunning =
        chat.currentExecutionState === 'running' ||
        chat.currentExecutionState === 'waiting' ||
        chat.currentExecutionState === 'preparing';
      const newer =
        existing?.latestActive === undefined ||
        chat.updatedAt.localeCompare(existing.latestActive.updatedAt) > 0
          ? chat
          : existing.latestActive;
      map.set(chat.roleId, {
        latestActive: newer,
        activeCount: (existing?.activeCount ?? 0) + 1,
        running: Boolean(existing?.running || isRunning)
      });
    }
    return map;
  }, [chats]);

  const activeChat = activeChatId ? chats.find((item) => item.chatId === activeChatId) : undefined;
  const resolvedActiveRoleId = activeChat?.roleId ?? activeRoleId ?? null;

  return (
    <aside
      id="chat-left-mini-rail"
      className="chat-left-mini-rail"
      aria-label="对话与智能体缩略栏"
    >
      <div className="chat-left-mini-rail__top">
        <button
          type="button"
          className="chat-mini-rail__btn"
          aria-label="展开会话侧栏"
          title="展开会话侧栏 (⌘B)"
          onClick={onExpand}
        >
          <PanelLeftOpen size={15} aria-hidden="true" />
        </button>
        {onNewChat ? (
          <button
            type="button"
            className="chat-mini-rail__btn chat-mini-rail__btn--primary"
            aria-label="新建对话"
            title="新建对话"
            onClick={onNewChat}
          >
            <Plus size={15} aria-hidden="true" />
          </button>
        ) : null}
      </div>

      {activeRoles.length > 0 ? (
        <>
          <div className="chat-mini-rail__divider" aria-hidden="true" />
          <div className="chat-left-mini-rail__agents" role="group" aria-label="智能体快捷入口">
            {activeRoles.map((role) => {
              const stats = roleChatStats.get(role.roleId);
              const activeCount = stats?.activeCount ?? 0;
              const isSelected = resolvedActiveRoleId === role.roleId;
              const runtime = resolveRoleRuntime(role, configById, runtimeById);
              const label = `${role.name}（${activeCount} 个对话）`;
              return (
                <button
                  key={role.roleId}
                  type="button"
                  className={`chat-mini-rail__agent${isSelected ? ' is-active' : ''}`}
                  aria-label={label}
                  aria-current={isSelected ? 'true' : undefined}
                  title={label}
                  onClick={() => {
                    if (stats?.latestActive) {
                      onSelectChat?.(stats.latestActive);
                    } else {
                      onOpenRoleNewChat?.(role.roleId);
                    }
                  }}
                >
                  {renderRoleAvatar(role, runtime, 18, 22)}
                  {stats?.running ? (
                    <span className="chat-left-mini-rail__dot" aria-hidden="true" />
                  ) : null}
                </button>
              );
            })}
          </div>
        </>
      ) : null}
    </aside>
  );
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const candidates = container.querySelectorAll<HTMLElement>(
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
  );
  return [...candidates].filter((el) => {
    const style = window.getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  });
}

export function WorkbenchSidebar({
  active,
  chats = [],
  activeChatId = null,
  roles = [],
  configs = [],
  runtimes = [],
  workspaceByChatId = {},
  firstMessageByChatId = {},
  loadingChats = false,
  chatError = null,
  loadingRoles = false,
  roleError = null,
  grouping = 'by-project',
  onGroupingChange,
  onNewChat,
  onNewChatInProject,
  onOpenChats,
  onOpenRoles,
  onOpenSkills,
  onOpenRuntimes,
  onOpenTerminals,
  onOpenConnections,
  onSelectChat,
  onChatWithRole,
  onOpenRoleSettings,
  onRetryChats,
  onRetryRoles,
  onCollapse,
  onToggleAppearance,
  appearanceOpen = false,
  appearanceButtonRef,
  isDrawer = false,
  showSessionTree = true
}: WorkbenchSidebarProps) {
  const asideRef = useRef<HTMLElement>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [collapsedRoleIds, setCollapsedRoleIds] = useState<ReadonlySet<string>>(() => new Set());
  const [collapsedProjectKeys, setCollapsedProjectKeys] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const [otherCollapsed, setOtherCollapsed] = useState(false);

  useEffect(() => {
    if (!isDrawer) return;
    const container = asideRef.current;
    if (!container) return;
    const focusable = getFocusableElements(container);
    (focusable[0] ?? container).focus();

    const handleFocusIn = (event: FocusEvent) => {
      const target = event.target as Node | null;
      if (!target || container.contains(target)) return;
      if (target instanceof HTMLElement && target.closest('[role="dialog"]')) return;
      const elements = getFocusableElements(container);
      (elements[0] ?? container).focus();
    };
    document.addEventListener('focusin', handleFocusIn);
    return () => document.removeEventListener('focusin', handleFocusIn);
  }, [isDrawer]);

  const chatsActive = active === 'chats';
  const runtimesActive = active === 'runtimes' || active === 'runtime-configs';

  const roleById = useMemo(
    () => new Map(roles.map((role) => [role.roleId, role])),
    [roles]
  );

  const configById = useMemo(
    () => new Map(configs.map((config) => [config.runtimeConfigId, config])),
    [configs]
  );

  const runtimeById = useMemo(
    () => new Map(runtimes.map((runtime) => [runtime.runtimeId, runtime])),
    [runtimes]
  );

  const resolveRuntimeForRole = (role: RoleSummary | undefined): RuntimeInstallation | undefined =>
    resolveRoleRuntime(role, configById, runtimeById);

  const activeRoles = useMemo(
    () => roles.filter((role) => !role.archived),
    [roles]
  );

  const activeRoleIdSet = useMemo(
    () => new Set(activeRoles.map((role) => role.roleId)),
    [activeRoles]
  );

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const matchesChat = (chat: ChatSummary, role: RoleSummary | undefined): boolean => {
    if (normalizedQuery === '') return true;
    const title = deriveChatTaskTitle(
      chat,
      role?.name,
      firstMessageByChatId[chat.chatId]
    );
    if (title.toLowerCase().includes(normalizedQuery)) return true;
    if ((chat.title || '未命名聊天').toLowerCase().includes(normalizedQuery)) return true;
    if ((chat.directory ?? '').toLowerCase().includes(normalizedQuery)) return true;
    if ((role?.name ?? '').toLowerCase().includes(normalizedQuery)) return true;
    return false;
  };

  const agentGroups = useMemo(() => {
    const byRole = new Map<string, ChatSummary[]>();
    const other: ChatSummary[] = [];
    for (const chat of chats) {
      if (activeRoleIdSet.has(chat.roleId)) {
        const list = byRole.get(chat.roleId);
        if (list) list.push(chat);
        else byRole.set(chat.roleId, [chat]);
      } else {
        other.push(chat);
      }
    }

    const groups = activeRoles
      .map((role) => {
        const allChats = byRole.get(role.roleId) ?? [];
        const roleMatches =
          normalizedQuery === '' ||
          role.name.toLowerCase().includes(normalizedQuery) ||
          role.description.toLowerCase().includes(normalizedQuery);
        const filteredChats =
          normalizedQuery === ''
            ? allChats
            : allChats.filter((chat) => matchesChat(chat, role));
        return {
          role,
          chats: roleMatches && filteredChats.length === 0 && normalizedQuery !== '' ? allChats : filteredChats,
          visible: roleMatches || filteredChats.length > 0
        };
      })
      .filter((group) => group.visible);

    const filteredOther =
      normalizedQuery === ''
        ? other
        : other.filter((chat) => matchesChat(chat, roleById.get(chat.roleId)));

    return { groups, otherChats: filteredOther };
  }, [activeRoleIdSet, activeRoles, chats, normalizedQuery, roleById]);

  const recentChats = useMemo(() => {
    if (normalizedQuery === '') return chats;
    return chats.filter((chat) => matchesChat(chat, roleById.get(chat.roleId)));
  }, [chats, normalizedQuery, roleById]);

  const projectGroups = useMemo(() => {
    const groups = new Map<
      string,
      {
        key: string;
        path: string | null;
        label: string;
        chats: ChatSummary[];
        latestAt: string;
      }
    >();
    for (const chat of chats) {
      const path = chatProjectPath(chat, workspaceByChatId[chat.chatId]);
      const key = path ?? '__temporary__';
      const existing = groups.get(key);
      if (existing === undefined) {
        groups.set(key, {
          key,
          path,
          label: projectNameFromPath(path),
          chats: [chat],
          latestAt: chat.updatedAt
        });
      } else {
        existing.chats.push(chat);
        if (chat.updatedAt.localeCompare(existing.latestAt) > 0) {
          existing.latestAt = chat.updatedAt;
        }
      }
    }
    return [...groups.values()]
      .map((group) => {
        const filtered =
          normalizedQuery === ''
            ? group.chats
            : group.chats.filter((chat) => {
                const role = roleById.get(chat.roleId);
                return (
                  matchesChat(chat, role) ||
                  group.label.toLowerCase().includes(normalizedQuery) ||
                  (group.path ?? '').toLowerCase().includes(normalizedQuery)
                );
              });
        return { ...group, chats: filtered };
      })
      .filter((group) => normalizedQuery === '' || group.chats.length > 0)
      .sort((left, right) => {
        const leftTemporary = left.path === null;
        const rightTemporary = right.path === null;
        if (leftTemporary !== rightTemporary) return leftTemporary ? 1 : -1;
        return right.latestAt.localeCompare(left.latestAt);
      });
  }, [
    chats,
    firstMessageByChatId,
    normalizedQuery,
    roleById,
    workspaceByChatId
  ]);

  const toggleRoleCollapse = (roleId: string) => {
    setCollapsedRoleIds((current) => {
      const next = new Set(current);
      if (next.has(roleId)) next.delete(roleId);
      else next.add(roleId);
      return next;
    });
  };

  const toggleProjectCollapse = (projectKey: string) => {
    setCollapsedProjectKeys((current) => {
      const next = new Set(current);
      if (next.has(projectKey)) next.delete(projectKey);
      else next.add(projectKey);
      return next;
    });
  };

  const handleAsideKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!isDrawer) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onCollapse?.();
      return;
    }
    if (event.key === 'Tab' && asideRef.current) {
      const focusable = getFocusableElements(asideRef.current);
      if (focusable.length === 0) {
        event.preventDefault();
        asideRef.current.focus();
        return;
      }
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const activeEl = document.activeElement as HTMLElement | null;
      if (event.shiftKey) {
        if (!activeEl || !asideRef.current.contains(activeEl) || activeEl === first) {
          event.preventDefault();
          last.focus();
        }
      } else if (!activeEl || !asideRef.current.contains(activeEl) || activeEl === last) {
        event.preventDefault();
        first.focus();
      }
    }
  };

  const renderRuntimeAvatar = (role: RoleSummary | undefined, size: number) =>
    renderRoleAvatar(role, resolveRuntimeForRole(role), size);

  const renderTaskTitle = (chat: ChatSummary, role: RoleSummary | undefined): string =>
    deriveChatTaskTitle(chat, role?.name, firstMessageByChatId[chat.chatId]);

  const renderTaskMeta = (chat: ChatSummary, role: RoleSummary | undefined) => {
    const workspace = workspaceByChatId[chat.chatId];
    const branch = chatBranchLabel(chat, workspace);
    const isWorktree = chatIsWorktree(chat, workspace);
    return (
      <span className="workbench-project-row__sub">
        {chat.currentExecutionState === 'running' ? (
          <span className="workbench-session-dot" aria-label="生成中" />
        ) : chat.queuePaused ? (
          <Pause size={11} aria-label="队列已暂停" />
        ) : chat.currentExecutionState === 'failed' ? (
          <AlertCircle size={11} aria-label="执行失败" />
        ) : null}
        {isWorktree ? (
          <span className="workbench-project-row__worktree">worktree</span>
        ) : null}
        {branch !== null ? (
          <span className="workbench-project-row__branch" title={workspace?.git?.repoRoot}>
            <GitBranch size={10} aria-hidden="true" />
            {branch}
          </span>
        ) : null}
        {role !== undefined ? (
          <span
            className="workbench-project-row__agent-mark"
            title={role.name}
            aria-label={role.name}
          >
            {renderRuntimeAvatar(role, 12)}
          </span>
        ) : null}
      </span>
    );
  };

  const renderProjectRow = (chat: ChatSummary, role: RoleSummary | undefined) => {
    const isActive = chat.chatId === activeChatId;
    const title = renderTaskTitle(chat, role);
    return (
      <button
        key={chat.chatId}
        type="button"
        className={`workbench-project-row${isActive ? ' is-active' : ''}`}
        aria-current={isActive ? 'page' : undefined}
        onClick={() => onSelectChat?.(chat)}
        title={chat.directory ? `${title} · ${chat.directory}` : title}
      >
        <span className="workbench-project-row__body">
          <span className="workbench-project-row__title">{title}</span>
          {renderTaskMeta(chat, role)}
        </span>
        <time className="workbench-project-row__time tabular-nums" dateTime={chat.updatedAt}>
          {updatedLabel(chat.updatedAt)}
        </time>
      </button>
    );
  };

  const renderChatRow = (chat: ChatSummary, role: RoleSummary | undefined, variant: 'tree' | 'recent') => {
    const isActive = chat.chatId === activeChatId;
    const dirLabel = shortDirectoryName(chat.directory);
    const title = chat.title || '未命名聊天';

    if (variant === 'tree') {
      return (
        <button
          key={chat.chatId}
          type="button"
          className={`workbench-session-row${isActive ? ' is-active' : ''}`}
          aria-current={isActive ? 'page' : undefined}
          onClick={() => onSelectChat?.(chat)}
          title={chat.directory ? `${title} · ${chat.directory}` : title}
        >
          <span className="workbench-session-row__status">
            {chat.currentExecutionState === 'running' ? (
              <span className="workbench-session-dot" aria-label="生成中" />
            ) : chat.queuePaused ? (
              <Pause size={11} aria-label="队列已暂停" />
            ) : null}
          </span>
          <span className="workbench-session-row__title">{title}</span>
          {dirLabel ? (
            <span className="workbench-session-row__dir">{dirLabel}</span>
          ) : null}
          <time className="workbench-session-row__time tabular-nums" dateTime={chat.updatedAt}>
            {updatedLabel(chat.updatedAt)}
          </time>
        </button>
      );
    }

    return (
      <button
        key={chat.chatId}
        type="button"
        className={`workbench-recent-row${isActive ? ' is-active' : ''}`}
        aria-current={isActive ? 'page' : undefined}
        onClick={() => onSelectChat?.(chat)}
        title={chat.directory ? `${title} · ${chat.directory}` : title}
      >
        {renderRuntimeAvatar(role, 14)}
        <span className="workbench-recent-row__body">
          <span className="workbench-recent-row__top">
            <strong>{title}</strong>
            <time className="tabular-nums" dateTime={chat.updatedAt}>
              {updatedLabel(chat.updatedAt)}
            </time>
          </span>
          <span className="workbench-recent-row__sub">
            {chat.currentExecutionState === 'running' ? (
              <span className="workbench-session-dot" aria-label="生成中" />
            ) : chat.queuePaused ? (
              <Pause size={11} aria-label="队列已暂停" />
            ) : null}
            <span>{role?.name ?? '未识别智能体'}</span>
            {dirLabel ? <span className="workbench-recent-row__dir">{dirLabel}</span> : null}
          </span>
        </span>
      </button>
    );
  };

  return (
    <aside
      ref={asideRef}
      id="workbench-sidebar"
      tabIndex={isDrawer ? -1 : undefined}
      className={`workbench-sidebar${isDrawer ? ' workbench-sidebar--drawer' : ''}`}
      aria-label={isDrawer ? '工作台导航与会话' : '对话与智能体列表'}
      {...(isDrawer ? { role: 'dialog', 'aria-modal': true } : {})}
      onKeyDown={handleAsideKeyDown}
    >
      <div className="workbench-sidebar__header">
        {isDrawer ? (
          <div className="workbench-sidebar__brand">
            <span className="workbench-sidebar__mark" aria-hidden="true">
              AW
            </span>
            <div className="workbench-sidebar__brand-text">
              <strong className="workbench-sidebar__name">Agent Workbench</strong>
              <span className="workbench-sidebar__status">本地工作台</span>
            </div>
          </div>
        ) : (
          <div className="workbench-sidebar__session-head">
            <strong className="workbench-sidebar__section-title">对话</strong>
          </div>
        )}
        <div className="workbench-sidebar__header-actions">
          {onNewChat ? (
            <button
              type="button"
              className="workbench-sidebar__icon-btn workbench-sidebar__icon-btn--primary"
              aria-label="新建对话"
              title="新建对话"
              onClick={onNewChat}
            >
              <Plus size={14} aria-hidden="true" />
            </button>
          ) : null}
          {isDrawer && onToggleAppearance ? (
            <button
              ref={appearanceButtonRef}
              type="button"
              data-appearance-trigger="true"
              className={`workbench-sidebar__icon-btn${appearanceOpen ? ' is-open' : ''}`}
              aria-label="外观与布局"
              aria-expanded={appearanceOpen}
              aria-haspopup="dialog"
              title="外观与布局"
              onClick={onToggleAppearance}
            >
              <SlidersHorizontal size={14} aria-hidden="true" />
            </button>
          ) : null}
          {onCollapse ? (
            <button
              type="button"
              className="workbench-sidebar__icon-btn"
              aria-label="收起会话侧栏"
              title="收起会话侧栏 (⌘B)"
              onClick={onCollapse}
            >
              <PanelLeftClose size={14} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>

      {isDrawer ? (
        <nav className="workbench-nav" aria-label="主导航">
          <button
            type="button"
            className={navButtonClass(chatsActive)}
            aria-label="对话"
            aria-current={chatsActive ? 'page' : undefined}
            title="对话"
            onClick={onOpenChats}
          >
            <MessageSquare size={13} aria-hidden="true" />
            <span>对话</span>
          </button>

          <button
            type="button"
            className={navButtonClass(active === 'roles')}
            aria-label="智能体"
            aria-current={active === 'roles' ? 'page' : undefined}
            title="智能体"
            onClick={onOpenRoles}
          >
            <Bot size={13} aria-hidden="true" />
            <span>智能体</span>
          </button>

          <button
            type="button"
            className={navButtonClass(runtimesActive)}
            aria-label="运行时"
            aria-current={runtimesActive ? 'page' : undefined}
            title="运行时"
            onClick={onOpenRuntimes}
          >
            <Cpu size={13} aria-hidden="true" />
            <span>运行时</span>
          </button>

          <button
            type="button"
            className={navButtonClass(active === 'terminals')}
            aria-label="交互终端"
            aria-current={active === 'terminals' ? 'page' : undefined}
            title="交互终端"
            onClick={onOpenTerminals}
            disabled={onOpenTerminals === undefined}
          >
            <TerminalSquare size={13} aria-hidden="true" />
            <span>终端</span>
          </button>

          <button
            type="button"
            className={navButtonClass(active === 'connections')}
            aria-label="连接与凭据"
            aria-current={active === 'connections' ? 'page' : undefined}
            title="连接与凭据"
            onClick={onOpenConnections}
          >
            <KeyRound size={13} aria-hidden="true" />
            <span>连接与凭据</span>
          </button>

          <button
            type="button"
            className={navButtonClass(active === 'skills')}
            aria-label="技能库"
            aria-current={active === 'skills' ? 'page' : undefined}
            title="技能库"
            onClick={onOpenSkills}
          >
            <Boxes size={13} aria-hidden="true" />
            <span>技能库</span>
          </button>
        </nav>
      ) : null}

      {showSessionTree ? (
        <>
          <div className="workbench-sidebar__controls">
            <label className="workbench-sidebar__search">
              <Search size={13} aria-hidden="true" />
              <input
                type="search"
                aria-label="搜索智能体或对话"
                placeholder="搜索智能体或对话…"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
              />
              {searchQuery !== '' ? (
                <button
                  type="button"
                  className="workbench-sidebar__clear-search"
                  aria-label="清空搜索"
                  onClick={() => setSearchQuery('')}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              ) : null}
            </label>

            <div className="workbench-sidebar__grouping-bar">
              <div
                className="workbench-sidebar__segment"
                role="group"
                aria-label="会话分组方式"
              >
                <button
                  type="button"
                  aria-pressed={grouping === 'by-project'}
                  onClick={() => onGroupingChange?.('by-project')}
                >
                  项目
                </button>
                <button
                  type="button"
                  aria-pressed={grouping === 'by-agent'}
                  onClick={() => onGroupingChange?.('by-agent')}
                >
                  智能体
                </button>
                <button
                  type="button"
                  aria-pressed={grouping === 'recent'}
                  onClick={() => onGroupingChange?.('recent')}
                >
                  最近
                </button>
              </div>
              <span className="workbench-sidebar__counts tabular-nums">
                {activeRoles.length} · {chats.length}
              </span>
            </div>
          </div>

          <div className="workbench-sidebar__scroll">
            {!loadingRoles && roleError ? (
              <div className="workbench-sidebar__alert" role="alert">
                <AlertCircle size={14} aria-hidden="true" />
                <div className="workbench-sidebar__alert-body">
                  <strong>智能体列表读取失败</strong>
                  <span>{roleError}</span>
                </div>
                {onRetryRoles ? (
                  <button type="button" className="quiet-button" onClick={onRetryRoles}>
                    重试
                  </button>
                ) : null}
              </div>
            ) : null}

            {!loadingChats && chatError ? (
              <div className="workbench-sidebar__alert" role="alert">
                <AlertCircle size={14} aria-hidden="true" />
                <div className="workbench-sidebar__alert-body">
                  <strong>会话列表读取失败</strong>
                  <span>{chatError}</span>
                </div>
                {onRetryChats ? (
                  <button type="button" className="quiet-button" onClick={onRetryChats}>
                    重试
                  </button>
                ) : null}
              </div>
            ) : null}

            {loadingChats && chats.length === 0 && activeRoles.length === 0 && !roleError && !chatError ? (
              <p className="workbench-sidebar__state">正在读取对话…</p>
            ) : null}

            {grouping === 'by-project' ? (
              projectGroups.length === 0 ? (
                !loadingChats && !chatError ? (
                  <div className="workbench-sidebar__state">
                    <p>{normalizedQuery !== '' ? '未找到匹配的项目或任务。' : '还没有对话。'}</p>
                    {normalizedQuery === '' && onNewChat ? (
                      <button type="button" className="quiet-button" onClick={onNewChat}>
                        新建对话
                      </button>
                    ) : null}
                  </div>
                ) : null
              ) : (
                <div className="workbench-project-tree">
                  {projectGroups.map((group) => {
                    const expanded =
                      normalizedQuery !== '' || !collapsedProjectKeys.has(group.key);
                    return (
                      <section key={group.key} className="workbench-project-group">
                        <div className="workbench-project-group__header">
                          <button
                            type="button"
                            className="workbench-project-group__toggle"
                            aria-expanded={expanded}
                            onClick={() => toggleProjectCollapse(group.key)}
                          >
                            {expanded ? (
                              <ChevronDown size={13} aria-hidden="true" />
                            ) : (
                              <ChevronRight size={13} aria-hidden="true" />
                            )}
                            <span
                              className="workbench-project-group__name"
                              title={group.path ?? '临时对话'}
                            >
                              {group.label}
                            </span>
                            <span className="workbench-project-group__count tabular-nums">
                              {group.chats.length}
                            </span>
                          </button>
                          {group.path !== null && onNewChatInProject ? (
                            <div className="workbench-project-group__actions">
                              <button
                                type="button"
                                className="workbench-project-group__action-btn"
                                aria-label={`在 ${group.label} 新建对话`}
                                title={`在 ${group.label} 新建对话`}
                                onClick={() => onNewChatInProject(group.path!)}
                              >
                                <Plus size={12} aria-hidden="true" />
                              </button>
                            </div>
                          ) : null}
                        </div>
                        {expanded ? (
                          <div className="workbench-project-group__sessions">
                            {group.chats.map((chat) =>
                              renderProjectRow(chat, roleById.get(chat.roleId))
                            )}
                          </div>
                        ) : null}
                      </section>
                    );
                  })}
                </div>
              )
            ) : null}

            {grouping === 'by-agent' ? (
              agentGroups.groups.length === 0 && agentGroups.otherChats.length === 0 ? (
                !loadingRoles && !loadingChats && !roleError && !chatError ? (
                  <div className="workbench-sidebar__state">
                    <p>{normalizedQuery !== '' ? '未找到匹配的智能体或对话。' : '还没有活跃智能体或对话。'}</p>
                    {normalizedQuery === '' && onNewChat ? (
                      <button type="button" className="quiet-button" onClick={onNewChat}>
                        新建对话
                      </button>
                    ) : null}
                  </div>
                ) : null
              ) : (
                <div className="workbench-agent-tree">
                  {agentGroups.groups.map(({ role, chats: roleChats }) => {
                    const expanded = normalizedQuery !== '' || !collapsedRoleIds.has(role.roleId);
                    return (
                      <section key={role.roleId} className="workbench-agent-group">
                        <div className="workbench-agent-group__header">
                          <button
                            type="button"
                            className="workbench-agent-group__toggle"
                            aria-expanded={expanded}
                            onClick={() => toggleRoleCollapse(role.roleId)}
                          >
                            {expanded ? (
                              <ChevronDown size={13} aria-hidden="true" />
                            ) : (
                              <ChevronRight size={13} aria-hidden="true" />
                            )}
                            {renderRuntimeAvatar(role, 15)}
                            <span className="workbench-agent-group__name" title={role.name}>
                              {role.name || '未命名智能体'}
                            </span>
                            <span className="workbench-agent-group__count tabular-nums">
                              {roleChats.length}
                            </span>
                          </button>

                          <div className="workbench-agent-group__actions">
                            {onChatWithRole ? (
                              <button
                                type="button"
                                className="workbench-agent-group__action-btn"
                                aria-label={`使用 ${role.name} 新建对话`}
                                title={`使用 ${role.name} 新建对话`}
                                onClick={() => onChatWithRole(role.roleId)}
                              >
                                <Plus size={12} aria-hidden="true" />
                              </button>
                            ) : null}
                            {onOpenRoleSettings ? (
                              <button
                                type="button"
                                className="workbench-agent-group__action-btn"
                                aria-label={`配置 ${role.name}`}
                                title={`配置 ${role.name}`}
                                onClick={() => onOpenRoleSettings(role.roleId)}
                              >
                                <Settings size={12} aria-hidden="true" />
                              </button>
                            ) : null}
                          </div>
                        </div>

                        {expanded ? (
                          <div className="workbench-agent-group__sessions">
                            {roleChats.length > 0 ? (
                              roleChats.map((chat) => renderChatRow(chat, role, 'tree'))
                            ) : onChatWithRole ? (
                              <button
                                type="button"
                                className="workbench-agent-empty-action"
                                onClick={() => onChatWithRole(role.roleId)}
                              >
                                点击发起新对话
                              </button>
                            ) : null}
                          </div>
                        ) : null}
                      </section>
                    );
                  })}

                  {agentGroups.otherChats.length > 0 ? (
                    <section className="workbench-agent-group">
                      <div className="workbench-agent-group__header">
                        <button
                          type="button"
                          className="workbench-agent-group__toggle"
                          aria-expanded={normalizedQuery !== '' || !otherCollapsed}
                          onClick={() => setOtherCollapsed((prev) => !prev)}
                        >
                          {normalizedQuery !== '' || !otherCollapsed ? (
                            <ChevronDown size={13} aria-hidden="true" />
                          ) : (
                            <ChevronRight size={13} aria-hidden="true" />
                          )}
                          <span className="workbench-agent-group__name">其他会话</span>
                          <span className="workbench-agent-group__count tabular-nums">
                            {agentGroups.otherChats.length}
                          </span>
                        </button>
                      </div>
                      {normalizedQuery !== '' || !otherCollapsed ? (
                        <div className="workbench-agent-group__sessions">
                          {agentGroups.otherChats.map((chat) =>
                            renderChatRow(chat, roleById.get(chat.roleId), 'tree')
                          )}
                        </div>
                      ) : null}
                    </section>
                  ) : null}
                </div>
              )
            ) : null}

            {grouping === 'recent' ? (
              recentChats.length === 0 ? (
                !loadingChats && !chatError ? (
                  <div className="workbench-sidebar__state">
                    <p>{normalizedQuery !== '' ? '未找到匹配的对话。' : '还没有对话。'}</p>
                    {normalizedQuery === '' && onNewChat ? (
                      <button type="button" className="quiet-button" onClick={onNewChat}>
                        新建对话
                      </button>
                    ) : null}
                  </div>
                ) : null
              ) : (
                <div className="workbench-recent-list">
                  {recentChats.map((chat) =>
                    renderChatRow(chat, roleById.get(chat.roleId), 'recent')
                  )}
                </div>
              )
            ) : null}
          </div>
        </>
      ) : null}

      {isDrawer ? (
        <footer className="workbench-sidebar__footer">
          <span>仅监听本机回环地址</span>
        </footer>
      ) : null}
    </aside>
  );
}
