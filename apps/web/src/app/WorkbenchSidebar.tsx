import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject
} from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  Bot,
  Boxes,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleDot,
  Copy,
  Cpu,
  FolderPlus,
  GitBranch,
  KeyRound,
  ListChecks,
  LoaderCircle,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Pause,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RotateCcw,
  Search,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Square,
  Tag,
  Trash2,
  X
} from 'lucide-react';

import type { SidebarSection } from './Sidebar.js';
import type { WorkbenchSidebarGrouping } from './workbenchLayoutPrefs.js';
import type {
  ChatSummary,
  ChatTodoSummary,
  ChatTopicGroupScope,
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
  isChatAttention,
  isChatRunning,
  isConfirmedEmptyDraft,
  projectNameFromPath,
  workspaceForChat
} from '../features/chat/chatOverview.js';
import { RuntimeBrandIcon } from '../features/runtimes/RuntimeBrandIcon.js';
import { ActorAvatar } from '../features/roles/ActorAvatar.js';
import { Dialog } from '../shared/ui/Dialog.js';
import { isComposingKey } from '../shared/ui/imeGuard.js';
import { InlineTitleInput } from '../shared/ui/InlineTitleInput.js';
import { middleEllipsis } from '../shared/ui/middleEllipsis.js';
import { matchesAnyPinyin } from '../shared/ui/pinyinMatch.js';
import { stripTodoInlineMarkdown } from '../features/chat/todoSummary.js';
import { isTopOverlay, pushOverlay, removeOverlay } from '../shared/ui/overlayStack.js';
import { ProjectTaskSpaceNavSlot } from '../features/task-space/index.js';

export interface WorkbenchSidebarProps {
  readonly active: SidebarSection;
  readonly chats?: readonly ChatSummary[];
  readonly archivedChats?: readonly ChatSummary[];
  readonly unreadChatIds?: ReadonlySet<string>;
  readonly activeChatId?: string | null;
  readonly roles?: readonly RoleSummary[];
  readonly configs?: readonly RuntimeConfigSummary[];
  readonly runtimes?: readonly RuntimeInstallation[];
  readonly workspaceByChatId?: Readonly<Record<string, ChatWorkspaceSummary>>;
  readonly firstMessageByChatId?: Readonly<Record<string, string>>;
  readonly emptyFirstMessageByChatId?: Readonly<Record<string, number>>;
  readonly loadingChats?: boolean;
  readonly chatError?: string | null;
  readonly loadingRoles?: boolean;
  readonly roleError?: string | null;
  readonly grouping?: WorkbenchSidebarGrouping;
  readonly onGroupingChange?: (next: WorkbenchSidebarGrouping) => void;
  readonly onNewChat?: () => void;
  readonly onNewChatInProject?: (directory: string) => void;
  readonly onNewChatInTopic?: (options: {
    readonly directory?: string;
    readonly topic?: string;
    readonly subtopic?: string;
  }) => void;
  readonly onOpenChats: () => void;
  readonly onOpenRoles: () => void;
  readonly onOpenSkills: () => void;
  readonly onOpenRuntimes: () => void;
  readonly onOpenConnections: () => void;
  readonly onSelectChat?: (chat: ChatSummary) => void;
  readonly onChatWithRole?: (roleId: string) => void;
  readonly onOpenRoleSettings?: (roleId: string) => void;
  readonly onRetryChats?: () => void;
  readonly onRetryRoles?: () => void;
  readonly onPinChat?: (chat: ChatSummary) => void;
  readonly onRenameChat?: (chatId: string, title: string) => void;
  readonly onUpdateChatMetadata?: (
    chatId: string,
    patch: {
      readonly title?: string;
      readonly topic?: string | null;
      readonly subtopic?: string | null;
    }
  ) => Promise<ChatSummary | undefined> | void;
  readonly onRenameTopicGroup?: (request: {
    readonly scope: ChatTopicGroupScope;
    readonly chatIds: readonly string[];
    readonly toValue: string | null;
    readonly projectDirectory?: string | null;
  }) => Promise<void> | void;
  readonly onSummarizeChatTitle?: (chatId: string) => Promise<ChatSummary | undefined> | void;
  readonly onArchiveChat?: (chat: ChatSummary) => void;
  readonly onStopChat?: (chat: ChatSummary) => void;
  readonly onUnarchiveChat?: (chat: ChatSummary) => void;
  readonly onDeleteChat?: (chat: ChatSummary) => void;
  readonly onMarkUnread?: (chat: ChatSummary) => void;
  readonly showArchived?: boolean;
  readonly onShowArchivedChange?: (show: boolean) => void;
  readonly onCollapse?: () => void;
  readonly onToggleAppearance?: () => void;
  readonly appearanceOpen?: boolean;
  readonly appearanceButtonRef?: RefObject<HTMLButtonElement | null>;
  readonly isDrawer?: boolean;
  readonly showSessionTree?: boolean;
  readonly activeTaskSpaceProject?: string | null;
  readonly onOpenTaskSpace?: (projectDirectory: string) => void;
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

function navButtonClass(active: boolean): string {
  return `workbench-nav__item${active ? ' is-active' : ''}`;
}

function shortDirectoryName(directory: string | undefined): string | null {
  if (!directory) return null;
  const trimmed = directory.replace(/[\\/]+$/, '');
  if (trimmed === '') return '/';
  const sepIndex = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return sepIndex >= 0 ? trimmed.slice(sepIndex + 1) : trimmed;
}

interface ResolvedBranchIdentity {
  readonly laneKey: string;
  readonly branch: string;
  readonly isWorktree: boolean;
  readonly realBranchKey: string | null;
  readonly directory: string | undefined;
}

function resolveBranchIdentity(
  chat: ChatSummary,
  workspace: ChatWorkspaceSummary | undefined
): ResolvedBranchIdentity {
  const branch = chatBranchLabel(chat, workspace);
  const isWorktree = chatIsWorktree(chat, workspace);
  const matched = workspaceForChat(chat, workspace);
  const dirName = shortDirectoryName(chat.directory);
  if (branch !== null) {
    return {
      laneKey: branch,
      branch,
      isWorktree,
      realBranchKey: branch,
      directory: matched?.git?.worktreeRoot ?? chat.directory
    };
  }
  if (isWorktree && dirName !== null) {
    return {
      laneKey: `worktree:${dirName}`,
      branch: dirName,
      isWorktree: true,
      realBranchKey: `worktree:${dirName}`,
      directory: matched?.git?.worktreeRoot ?? chat.directory
    };
  }
  return {
    laneKey: '__default__',
    branch: '未识别分支',
    isWorktree: false,
    realBranchKey: null,
    directory: chat.directory
  };
}

function buildGroupHierarchy(
  groupChats: readonly ChatSummary[],
  compare: (left: ChatSummary, right: ChatSummary) => number,
  sort = true,
  shouldDetachChild?: (child: ChatSummary, parent: ChatSummary) => boolean
) {
  const orderedChats = sort ? [...groupChats].sort(compare) : [...groupChats];
  const roleCountInGroup = new Map<string, number>();
  for (const chat of groupChats) {
    roleCountInGroup.set(chat.roleId, (roleCountInGroup.get(chat.roleId) ?? 0) + 1);
  }
  const byId = new Map(orderedChats.map((chat) => [chat.chatId, chat]));
  const childrenByParent = new Map<string, ChatSummary[]>();
  const roots: ChatSummary[] = [];
  for (const chat of orderedChats) {
    const parent =
      chat.parentChatId !== undefined && chat.parentChatId !== chat.chatId
        ? byId.get(chat.parentChatId)
        : undefined;
    if (parent !== undefined && shouldDetachChild?.(chat, parent) !== true) {
      const list = childrenByParent.get(parent.chatId);
      if (list) list.push(chat);
      else childrenByParent.set(parent.chatId, [chat]);
    } else {
      roots.push(chat);
    }
  }
  const structurallyReachable = new Set<string>();
  const markReachable = (chat: ChatSummary): void => {
    if (structurallyReachable.has(chat.chatId)) return;
    structurallyReachable.add(chat.chatId);
    for (const descendant of childrenByParent.get(chat.chatId) ?? []) {
      markReachable(descendant);
    }
  };
  for (const root of roots) markReachable(root);
  const allRoots = [...roots];
  for (const chat of orderedChats) {
    if (!structurallyReachable.has(chat.chatId)) {
      allRoots.push(chat);
    }
  }
  return { allRoots, childrenByParent, roleCountInGroup };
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
      const running = isChatRunning(chat);
      const newer =
        existing?.latestActive === undefined ||
        chat.updatedAt.localeCompare(existing.latestActive.updatedAt) > 0
          ? chat
          : existing.latestActive;
      map.set(chat.roleId, {
        latestActive: newer,
        activeCount: (existing?.activeCount ?? 0) + 1,
        running: Boolean(existing?.running || running)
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

type ContextMenuState =
  | {
      readonly kind: 'chat';
      readonly chat: ChatSummary;
      readonly x: number;
      readonly y: number;
    }
  | {
      readonly kind: 'topic-group';
      readonly groupKey: string;
      readonly label: string;
      readonly defaultLabel: string;
      readonly explicitTopic: string | null;
      readonly path: string | null;
      readonly chatIds: readonly string[];
      readonly x: number;
      readonly y: number;
    }
  | {
      readonly kind: 'subtopic-group';
      readonly laneKey: string;
      readonly displayLabel: string;
      readonly explicitSubtopic: string | null;
      readonly physicalBranch: string | null;
      readonly directory: string | undefined;
      readonly explicitTopic: string | null;
      readonly chatIds: readonly string[];
      readonly x: number;
      readonly y: number;
    };

interface MenuItem {
  readonly key: string;
  readonly label: string;
  readonly icon: ReactNode;
  readonly disabled?: boolean;
  readonly note?: string;
  readonly run: () => void;
}

function copyText(value: string): void {
  const clipboard = navigator.clipboard;
  if (clipboard === undefined) return;
  void clipboard.writeText(value).catch(() => undefined);
}

export function WorkbenchSidebar({
  active,
  chats = [],
  archivedChats = [],
  unreadChatIds = new Set(),
  activeChatId = null,
  roles = [],
  configs = [],
  runtimes = [],
  workspaceByChatId = {},
  firstMessageByChatId = {},
  emptyFirstMessageByChatId = {},
  loadingChats = false,
  chatError = null,
  loadingRoles = false,
  roleError = null,
  grouping = 'by-project',
  onGroupingChange,
  onNewChat,
  onNewChatInProject,
  onNewChatInTopic,
  onOpenChats,
  onOpenRoles,
  onOpenSkills,
  onOpenRuntimes,
  onOpenConnections,
  onSelectChat,
  onChatWithRole,
  onOpenRoleSettings,
  onRetryChats,
  onRetryRoles,
  onPinChat,
  onRenameChat,
  onUpdateChatMetadata,
  onRenameTopicGroup,
  onSummarizeChatTitle,
  onArchiveChat,
  onStopChat,
  onUnarchiveChat,
  onDeleteChat,
  onMarkUnread,
  showArchived,
  onShowArchivedChange,
  onCollapse,
  onToggleAppearance,
  appearanceOpen = false,
  appearanceButtonRef,
  isDrawer = false,
  showSessionTree = true,
  activeTaskSpaceProject = null,
  onOpenTaskSpace
}: WorkbenchSidebarProps) {
  const asideRef = useRef<HTMLElement>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [collapsedRoleIds, setCollapsedRoleIds] = useState<ReadonlySet<string>>(() => new Set());
  const [collapsedProjectKeys, setCollapsedProjectKeys] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const [collapsedBranchKeys, setCollapsedBranchKeys] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const [collapsedParentIds, setCollapsedParentIds] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const [otherCollapsed, setOtherCollapsed] = useState(false);
  const [internalArchivedView, setInternalArchivedView] = useState(false);
  const [renamingChatId, setRenamingChatId] = useState<string | null>(null);
  const [renamingProjectKey, setRenamingProjectKey] = useState<string | null>(null);
  const [renamingBranchKey, setRenamingBranchKey] = useState<string | null>(null);
  const [editingTopicChat, setEditingTopicChat] = useState<ChatSummary | null>(null);
  const [topicDialogTopic, setTopicDialogTopic] = useState('');
  const [topicDialogSubtopic, setTopicDialogSubtopic] = useState('');
  const [topicDialogSaving, setTopicDialogSaving] = useState(false);
  const [topicDialogError, setTopicDialogError] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [contextIndex, setContextIndex] = useState(0);
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null);
  const [todoPreview, setTodoPreview] = useState<{
    readonly chatId: string;
    readonly title: string;
    readonly summary: ChatTodoSummary;
    readonly anchor: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };
  } | null>(null);
  const todoPreviewRef = useRef<HTMLDivElement>(null);
  const todoPillRef = useRef<HTMLButtonElement | null>(null);
  const todoCloseTimerRef = useRef<number | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const contextToken = useRef<symbol>(Symbol('chat-context-menu'));
  const contextTriggerRef = useRef<HTMLButtonElement | null>(null);
  const contextIndexRef = useRef(0);
  const menuItemsRef = useRef<readonly MenuItem[]>([]);
  const prevArchivedCountRef = useRef(archivedChats.length);
  const archivedView = showArchived ?? internalArchivedView;
  const setArchivedView = onShowArchivedChange ?? setInternalArchivedView;

  useEffect(() => {
    const previous = prevArchivedCountRef.current;
    prevArchivedCountRef.current = archivedChats.length;
    if (previous > 0 && archivedChats.length === 0) setArchivedView(false);
  }, [archivedChats.length, setArchivedView]);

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

  const roleById = useMemo(() => new Map(roles.map((role) => [role.roleId, role])), [roles]);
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

  const renderChatStatusSlot = (chat: ChatSummary, role: RoleSummary | undefined) => {
    if (isChatAttention(chat)) {
      if (chat.currentExecutionState === 'failed') {
        return (
          <AlertCircle
            size={14}
            className="workbench-status-slot__icon is-attention"
            aria-label="执行失败"
          />
        );
      }
      if (chat.currentExecutionState === 'unknown') {
        return (
          <AlertCircle
            size={14}
            className="workbench-status-slot__icon is-attention"
            aria-label="结果未确认"
          />
        );
      }
      return (
        <Pause
          size={13}
          className="workbench-status-slot__icon is-attention"
          aria-label="队列已暂停"
        />
      );
    }
    if (isChatRunning(chat)) {
      return (
        <LoaderCircle
          size={12}
          className="workbench-status-slot__spinner spin"
          aria-label="运行中"
        />
      );
    }
    if (unreadChatIds.has(chat.chatId)) {
      return (
        <span
          className="workbench-unread-dot workbench-status-slot__unread"
          aria-label="未读"
        />
      );
    }
    if (role?.avatar !== undefined && role.avatar.trim() !== '') {
      return <ActorAvatar name={role.name} avatar={role.avatar} size={14} />;
    }
    const runtime = resolveRuntimeForRole(role);
    if (runtime !== undefined) {
      return (
        <span className="workbench-status-slot__brand">
          <RuntimeBrandIcon kind={runtime.kind} brand={runtime.brand} size={13} />
        </span>
      );
    }
    return <span className="workbench-status-slot__idle" aria-hidden="true" />;
  };

  const cancelTodoClose = (): void => {
    if (todoCloseTimerRef.current !== null) {
      window.clearTimeout(todoCloseTimerRef.current);
      todoCloseTimerRef.current = null;
    }
  };

  const scheduleTodoClose = (): void => {
    cancelTodoClose();
    todoCloseTimerRef.current = window.setTimeout(() => {
      todoCloseTimerRef.current = null;
      setTodoPreview(null);
    }, 160);
  };

  const openTodoPreview = (
    event: {
      readonly currentTarget: HTMLButtonElement;
      stopPropagation(): void;
    },
    chat: ChatSummary
  ): void => {
    const summary = chat.todoSummary;
    if (summary === undefined || summary.total === 0) return;
    event.stopPropagation();
    cancelTodoClose();
    todoPillRef.current = event.currentTarget;
    const rect = event.currentTarget.getBoundingClientRect();
    setTodoPreview({
      chatId: chat.chatId,
      title: renderTaskTitle(chat, roleById.get(chat.roleId)),
      summary,
      anchor: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
    });
  };

  const activeRoles = useMemo(() => roles.filter((role) => !role.archived), [roles]);
  const firstMessageFor = (chat: ChatSummary): string | undefined => {
    const first = firstMessageByChatId[chat.chatId];
    if (first !== undefined) return first;
    return emptyFirstMessageByChatId[chat.chatId] === chat.revision ? '' : undefined;
  };
  const activeRoleIdSet = useMemo(
    () => new Set(activeRoles.map((role) => role.roleId)),
    [activeRoles]
  );

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const matchesChat = (chat: ChatSummary, role: RoleSummary | undefined): boolean => {
    if (normalizedQuery === '') return true;
    const title = deriveChatTaskTitle(chat, role?.name, firstMessageFor(chat));
    return matchesAnyPinyin(
      [title, chat.title, chat.topic, chat.subtopic, chat.directory, role?.name, role?.description],
      normalizedQuery
    );
  };

  // Herdr-style ordering: real conversations before confirmed empty drafts,
  // attention before running before idle, then newest activity first.
  const compareChats = (left: ChatSummary, right: ChatSummary): number => {
    const leftEmpty = firstMessageFor(left) === '' ? 1 : 0;
    const rightEmpty = firstMessageFor(right) === '' ? 1 : 0;
    if (leftEmpty !== rightEmpty) return leftEmpty - rightEmpty;
    const rank = (chat: ChatSummary): number =>
      isChatAttention(chat) ? 0 : isChatRunning(chat) ? 1 : 2;
    const urgency = rank(left) - rank(right);
    if (urgency !== 0) return urgency;
    const updated = right.updatedAt.localeCompare(left.updatedAt);
    if (updated !== 0) return updated;
    return left.chatId.localeCompare(right.chatId);
  };

  const pinnedChats = useMemo(
    () =>
      chats
        .filter((chat) => chat.pinnedAt !== undefined)
        .sort((left, right) => (right.pinnedAt ?? '').localeCompare(left.pinnedAt ?? '')),
    [chats]
  );
  const unpinnedChats = useMemo(() => chats.filter((chat) => chat.pinnedAt === undefined), [chats]);
  const visiblePinnedChats = useMemo(() => {
    if (normalizedQuery === '') return pinnedChats;
    return pinnedChats.filter((chat) => matchesChat(chat, roleById.get(chat.roleId)));
  }, [normalizedQuery, pinnedChats, roleById]);

  const agentGroups = useMemo(() => {
    const byRole = new Map<string, ChatSummary[]>();
    const other: ChatSummary[] = [];
    for (const chat of unpinnedChats) {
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
          matchesAnyPinyin([role.name, role.description], normalizedQuery);
        const filteredChats =
          normalizedQuery === ''
            ? allChats
            : allChats.filter((chat) => matchesChat(chat, role));
        return {
          role,
          chats:
            roleMatches && filteredChats.length === 0 && normalizedQuery !== ''
              ? allChats
              : filteredChats,
          visible: roleMatches || filteredChats.length > 0
        };
      })
      .filter((group) => group.visible);

    const filteredOther =
      normalizedQuery === ''
        ? other
        : other.filter((chat) => matchesChat(chat, roleById.get(chat.roleId)));

    return { groups, otherChats: filteredOther };
  }, [activeRoleIdSet, activeRoles, normalizedQuery, roleById, unpinnedChats]);

  const recentChats = useMemo(() => {
    if (normalizedQuery === '') return unpinnedChats;
    return unpinnedChats.filter((chat) => matchesChat(chat, roleById.get(chat.roleId)));
  }, [normalizedQuery, roleById, unpinnedChats]);

  const projectGroups = useMemo(() => {
    const groups = new Map<
      string,
      {
        key: string;
        path: string | null;
        explicitTopic: string | null;
        defaultLabel: string;
        label: string;
        chats: ChatSummary[];
        allChatIds: string[];
        latestAt: string;
      }
    >();
    for (const chat of unpinnedChats) {
      const path = chatProjectPath(chat, workspaceByChatId[chat.chatId]);
      const defaultLabel = projectNameFromPath(path);
      const rawTopic = chat.topic?.trim() || null;
      const explicitTopic = rawTopic !== null && rawTopic !== defaultLabel ? rawTopic : null;
      const key =
        explicitTopic === null
          ? (path ?? '__temporary__')
          : `${path ?? '__temporary__'}\u0001topic:${explicitTopic}`;
      const existing = groups.get(key);
      if (existing === undefined) {
        groups.set(key, {
          key,
          path,
          explicitTopic,
          defaultLabel,
          label: explicitTopic ?? defaultLabel,
          chats: [chat],
          allChatIds: [chat.chatId],
          latestAt: chat.updatedAt
        });
      } else {
        existing.chats.push(chat);
        existing.allChatIds.push(chat.chatId);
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
                  matchesAnyPinyin(
                    [group.label, group.defaultLabel, group.path ?? undefined],
                    normalizedQuery
                  )
                );
              });
        return { ...group, chats: filtered };
      })
      .filter((group) => normalizedQuery === '' || group.chats.length > 0)
      .sort((left, right) => {
        const leftTemporary = left.path === null && left.explicitTopic === null;
        const rightTemporary = right.path === null && right.explicitTopic === null;
        if (leftTemporary !== rightTemporary) return leftTemporary ? 1 : -1;
        const leftUrgent = left.chats.some(
          (chat) => isChatAttention(chat) || isChatRunning(chat)
        );
        const rightUrgent = right.chats.some(
          (chat) => isChatAttention(chat) || isChatRunning(chat)
        );
        if (leftUrgent !== rightUrgent) return leftUrgent ? -1 : 1;
        return right.latestAt.localeCompare(left.latestAt);
      });
  }, [normalizedQuery, roleById, unpinnedChats, workspaceByChatId]);

  const projectRealBranchesByKey = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const chat of chats) {
      const workspace = workspaceByChatId[chat.chatId];
      const projectPath = chatProjectPath(chat, workspace);
      if (projectPath === null) continue;
      const { realBranchKey } = resolveBranchIdentity(chat, workspace);
      if (realBranchKey === null) continue;
      let branches = map.get(projectPath);
      if (branches === undefined) {
        branches = new Set<string>();
        map.set(projectPath, branches);
      }
      branches.add(realBranchKey);
    }
    return map;
  }, [chats, workspaceByChatId]);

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

  const toggleBranchCollapse = (branchKey: string) => {
    setCollapsedBranchKeys((current) => {
      const next = new Set(current);
      if (next.has(branchKey)) next.delete(branchKey);
      else next.add(branchKey);
      return next;
    });
  };

  const restoreFocusToToggle = (
    attr: 'data-topic-toggle-key' | 'data-branch-toggle-key',
    key: string,
    fallbackTopicKey?: string
  ) => {
    window.requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active !== null && active !== document.body && active !== document.documentElement) {
        return;
      }
      const root = asideRef.current;
      if (root === null) return;
      for (const button of root.querySelectorAll<HTMLButtonElement>(`[${attr}]`)) {
        if (button.getAttribute(attr) === key) {
          button.focus({ preventScroll: true });
          return;
        }
      }
      if (fallbackTopicKey !== undefined) {
        for (const button of root.querySelectorAll<HTMLButtonElement>('[data-topic-toggle-key]')) {
          if (button.getAttribute('data-topic-toggle-key') === fallbackTopicKey) {
            button.focus({ preventScroll: true });
            return;
          }
        }
      }
    });
  };

  const toggleParentCollapse = (chatId: string) => {
    setCollapsedParentIds((current) => {
      const next = new Set(current);
      if (next.has(chatId)) next.delete(chatId);
      else next.add(chatId);
      return next;
    });
  };

  const handleAsideKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (!isDrawer) return;
    if (event.key === 'Escape' && contextMenu === null) {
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

  const renderRuntimeAvatar = (
    role: RoleSummary | undefined,
    size: number,
    fallbackBoxSize?: number
  ) => renderRoleAvatar(role, resolveRuntimeForRole(role), size, fallbackBoxSize);

  const renderTaskTitle = (chat: ChatSummary, role: RoleSummary | undefined): string =>
    deriveChatTaskTitle(chat, role?.name, firstMessageFor(chat));

  const formatSidebarBranch = (branch: string, child: boolean): string => {
    if (!child) return middleEllipsis(branch, 18);
    const slash = branch.indexOf('/');
    if (slash > 0 && slash + 1 <= 6) {
      return middleEllipsis(branch, 14, slash + 1, 14 - 1 - (slash + 1));
    }
    return middleEllipsis(branch, 14);
  };

  const renderTaskMeta = (
    chat: ChatSummary,
    role: RoleSummary | undefined,
    options: {
      readonly showAgentName: boolean;
      readonly variant: 'project' | 'session' | 'recent';
      readonly child?: boolean;
      readonly sharedRoleInGroup?: boolean;
      readonly forceAgentName?: boolean;
      readonly laneKey?: string;
      readonly laneBranch?: string;
      readonly className?: string;
    }
  ) => {
    const workspace = workspaceByChatId[chat.chatId];
    const branch = chatBranchLabel(chat, workspace);
    const isWorktree = chatIsWorktree(chat, workspace);
    const identity = resolveBranchIdentity(chat, workspace);
    const running = isChatRunning(chat);
    const hasStatus =
      running || chat.queuePaused || chat.currentExecutionState === 'failed';
    const hideWorktreeAgent =
      isWorktree &&
      branch !== null &&
      (options.variant === 'recent' ||
        (options.variant === 'project' &&
          (hasStatus || options.sharedRoleInGroup === true)));
    const showAgent =
      options.showAgentName &&
      role !== undefined &&
      (options.forceAgentName === true || !hideWorktreeAgent);
    const suppressBranchPill =
      (options.laneKey !== undefined && identity.laneKey === options.laneKey) ||
      (options.laneBranch !== undefined && branch !== null && branch === options.laneBranch);
    const showBranchMeta = !suppressBranchPill && (isWorktree || branch !== null);
    if (!hasStatus && !showAgent && !showBranchMeta) return null;
    return (
      <span className={options.className ?? 'workbench-project-row__sub'}>
        {running ? (
          <>
            <span className="workbench-session-dot" aria-label="生成中" />
            <span className="workbench-project-row__status">运行中</span>
          </>
        ) : chat.queuePaused ? (
          <>
            <Pause size={11} aria-label="队列已暂停" />
            <span className="workbench-project-row__status">已暂停</span>
          </>
        ) : chat.currentExecutionState === 'failed' ? (
          <>
            <AlertCircle size={11} aria-label="执行失败" />
            <span className="workbench-project-row__status">失败</span>
          </>
        ) : null}
        {showAgent ? (
          <span className="workbench-project-row__agent-name" title={role.name}>
            {role.name}
          </span>
        ) : null}
        {showBranchMeta && isWorktree ? (
          <span
            className="workbench-project-row__worktree"
            title={
              branch !== null
                ? workspace?.git?.repoRoot
                  ? `${branch} · ${workspace.git.repoRoot}`
                  : branch
                : workspace?.git?.repoRoot ?? 'worktree'
            }
          >
            {branch !== null
              ? `🌿 ${formatSidebarBranch(branch, options.child === true)}`
              : '🌿 worktree'}
          </span>
        ) : showBranchMeta && branch !== null ? (
          <span
            className="workbench-project-row__branch"
            title={workspace?.git?.repoRoot ? `${branch} · ${workspace.git.repoRoot}` : branch}
          >
            <GitBranch size={10} aria-hidden="true" />
            <span className="workbench-project-row__branch-text">
              {formatSidebarBranch(branch, options.child === true)}
            </span>
          </span>
        ) : null}
      </span>
    );
  };

  const startRename = (chat: ChatSummary) => {
    setRenamingChatId(chat.chatId);
    setRenamingProjectKey(null);
    setRenamingBranchKey(null);
    setContextMenu(null);
  };

  const openChatTopicDialog = (chat: ChatSummary) => {
    setContextMenu(null);
    setEditingTopicChat(chat);
    setTopicDialogTopic(chat.topic ?? '');
    setTopicDialogSubtopic(chat.subtopic ?? '');
    setTopicDialogError(null);
  };

  const saveChatTopicDialog = async () => {
    if (editingTopicChat === null || topicDialogSaving || onUpdateChatMetadata === undefined) return;
    setTopicDialogSaving(true);
    setTopicDialogError(null);
    const nextTopic = topicDialogTopic.trim() === '' ? null : topicDialogTopic.trim();
    const nextSubtopic = topicDialogSubtopic.trim() === '' ? null : topicDialogSubtopic.trim();
    try {
      await onUpdateChatMetadata(editingTopicChat.chatId, {
        topic: nextTopic,
        subtopic: nextSubtopic
      });
      setEditingTopicChat(null);
    } catch (error) {
      setTopicDialogError(
        `保存话题失败：${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      setTopicDialogSaving(false);
    }
  };

  const triggerNewChatInGroup = (options: {
    readonly directory?: string;
    readonly topic?: string | null;
    readonly subtopic?: string | null;
  }) => {
    const topic = options.topic?.trim() || undefined;
    const subtopic = options.subtopic?.trim() || undefined;
    if (topic === undefined && subtopic === undefined && options.directory !== undefined) {
      onNewChatInProject?.(options.directory);
      return;
    }
    if (onNewChatInTopic !== undefined) {
      onNewChatInTopic({
        ...(options.directory === undefined ? {} : { directory: options.directory }),
        ...(topic === undefined ? {} : { topic }),
        ...(subtopic === undefined ? {} : { subtopic })
      });
      return;
    }
    if (options.directory !== undefined) {
      onNewChatInProject?.(options.directory);
    } else {
      onNewChat?.();
    }
  };

  const rowActions = (chat: ChatSummary) => {
    const running = isChatRunning(chat);
    return (
      <span className="workbench-row-actions">
        <button
          type="button"
          className="workbench-row-actions__btn"
          aria-label={chat.pinnedAt === undefined ? `置顶 ${chat.title}` : `取消置顶 ${chat.title}`}
          title={chat.pinnedAt === undefined ? '置顶' : '取消置顶'}
          onClick={(event) => {
            event.stopPropagation();
            onPinChat?.(chat);
          }}
        >
          {chat.pinnedAt === undefined ? (
            <Pin size={12} aria-hidden="true" />
          ) : (
            <PinOff size={12} aria-hidden="true" />
          )}
        </button>
        <button
          type="button"
          className="workbench-row-actions__btn"
          aria-label={`重命名 ${chat.title}`}
          title="重命名"
          onClick={(event) => {
            event.stopPropagation();
            startRename(chat);
          }}
        >
          <Pencil size={12} aria-hidden="true" />
        </button>
        {running ? (
          <button
            type="button"
            className="workbench-row-actions__btn is-danger"
            aria-label={`停止 ${chat.title}`}
            title="停止运行"
            onClick={(event) => {
              event.stopPropagation();
              onStopChat?.(chat);
            }}
          >
            <Square size={11} aria-hidden="true" />
          </button>
        ) : (
          <button
            type="button"
            className="workbench-row-actions__btn"
            aria-label={`归档 ${chat.title}`}
            title="归档"
            onClick={(event) => {
              event.stopPropagation();
              onArchiveChat?.(chat);
            }}
          >
            <Archive size={12} aria-hidden="true" />
          </button>
        )}
      </span>
    );
  };

  const renderRow = (
    chat: ChatSummary,
    role: RoleSummary | undefined,
    variant: 'project' | 'session' | 'recent',
    options: {
      readonly child?: boolean;
      readonly hasChildren?: boolean;
      readonly showAgentName?: boolean;
      readonly sharedRoleInGroup?: boolean;
      readonly forceAgentName?: boolean;
      readonly laneKey?: string;
      readonly laneBranch?: string;
      readonly depth?: number;
    }
  ) => {
    const isActive = chat.chatId === activeChatId;
    const isRenaming = renamingChatId === chat.chatId;
    const title = renderTaskTitle(chat, role);
    const emptyDraft = isConfirmedEmptyDraft(chat, role?.name, firstMessageFor(chat));
    const todo = chat.todoSummary;
    const hasTodo = todo !== undefined && todo.total > 0;
    const collapsed = collapsedParentIds.has(chat.chatId);
    const rowClass =
      variant === 'project'
        ? `workbench-project-row${isActive ? ' is-active' : ''}${hasTodo ? ' has-todo' : ''}`
        : variant === 'session'
          ? `workbench-session-row${isActive ? ' is-active' : ''}${hasTodo ? ' has-todo' : ''}`
          : `workbench-recent-row${isActive ? ' is-active' : ''}${hasTodo ? ' has-todo' : ''}`;
    const avatarClass =
      variant === 'project'
        ? 'workbench-project-row__avatar'
        : variant === 'session'
          ? 'workbench-session-row__avatar'
          : 'workbench-recent-row__avatar';
    const bodyClass =
      variant === 'project'
        ? 'workbench-project-row__body'
        : variant === 'session'
          ? 'workbench-session-row__body'
          : 'workbench-recent-row__body';
    const titleClass =
      variant === 'project'
        ? 'workbench-project-row__title'
        : variant === 'session'
          ? 'workbench-session-row__title'
          : 'workbench-recent-row__top';
    const timeClass =
      variant === 'recent'
        ? 'tabular-nums'
        : `${variant === 'project' ? 'workbench-project-row__time' : 'workbench-session-row__time'} tabular-nums`;
    return (
      <div
        key={chat.chatId}
        className={`workbench-row-wrap${options.child === true ? ' is-child' : ''}${
          isActive ? ' is-active' : ''
        }${hasTodo ? ' has-todo' : ''}`}
        style={
          options.child === true
            ? { paddingLeft: 18 + Math.max(0, (options.depth ?? 1) - 1) * 14 }
            : undefined
        }
        onContextMenu={(event) => {
          event.preventDefault();
          const trigger = (event.target as HTMLElement | null)?.closest('button');
          contextTriggerRef.current = trigger instanceof HTMLButtonElement ? trigger : null;
          setContextMenu({ kind: 'chat', chat, x: event.clientX, y: event.clientY });
          setContextIndex(0);
        }}
      >
        {options.child === true ? (
          <span className="workbench-row-guide" aria-hidden="true">
            └─
          </span>
        ) : options.hasChildren === true ? (
          <button
            type="button"
            className="workbench-row-toggle"
            aria-label={collapsed ? `展开 ${title} 的子任务` : `收起 ${title} 的子任务`}
            aria-expanded={!collapsed}
            onClick={(event) => {
              event.stopPropagation();
              toggleParentCollapse(chat.chatId);
            }}
          >
            {collapsed ? (
              <ChevronRight size={11} aria-hidden="true" />
            ) : (
              <ChevronDown size={11} aria-hidden="true" />
            )}
          </button>
        ) : null}
        {isRenaming ? (
          <div className={`${rowClass} workbench-row--renaming`}>
            <span className={avatarClass}>{renderChatStatusSlot(chat, role)}</span>
            <span className={bodyClass}>
              <InlineTitleInput
                initialValue={chat.title}
                ariaLabel={`重命名 ${chat.title}`}
                onSubmit={(value) => {
                  setRenamingChatId(null);
                  const trimmed = value.trim();
                  if (trimmed !== '' && trimmed !== chat.title) onRenameChat?.(chat.chatId, trimmed);
                }}
                onCancel={() => setRenamingChatId(null)}
              />
            </span>
          </div>
        ) : (
          <button
            type="button"
            className={rowClass}
            aria-current={isActive ? 'page' : undefined}
            onClick={() => onSelectChat?.(chat)}
            onDoubleClick={() => startRename(chat)}
            title={
              chat.directory
                ? role?.name
                  ? `${title} · ${role.name} · ${chat.directory}`
                  : `${title} · ${chat.directory}`
                : role?.name
                  ? `${title} · ${role.name}`
                  : title
            }
          >
            <span className={avatarClass}>{renderChatStatusSlot(chat, role)}</span>
            <span className={bodyClass}>
              <span className={`${titleClass}${emptyDraft ? ' is-empty-draft' : ''}`}>
                {title}
              </span>
              {renderTaskMeta(chat, role, {
                showAgentName:
                  options.showAgentName ??
                  (variant !== 'session' && options.child !== true),
                variant,
                ...(options.child === true ? { child: true } : {}),
                ...(options.sharedRoleInGroup === undefined
                  ? {}
                  : { sharedRoleInGroup: options.sharedRoleInGroup }),
                ...(options.forceAgentName === undefined
                  ? {}
                  : { forceAgentName: options.forceAgentName }),
                ...(options.laneKey === undefined ? {} : { laneKey: options.laneKey }),
                ...(options.laneBranch === undefined ? {} : { laneBranch: options.laneBranch }),
                ...(variant === 'recent'
                  ? { className: 'workbench-recent-row__sub' }
                  : options.child === true
                    ? { className: 'workbench-project-row__sub workbench-project-row__sub--child' }
                    : {})
              })}
              {variant === 'session' && chat.directory !== undefined ? (
                <span className="workbench-session-row__dir">
                  {shortDirectoryName(chat.directory)}
                </span>
              ) : null}
            </span>
            <time className={timeClass} dateTime={chat.updatedAt}>
              {updatedLabel(chat.updatedAt)}
            </time>
          </button>
        )}
        {hasTodo && !isRenaming ? (
          <button
            type="button"
            className={`workbench-todo-pill${
              todo.completed === todo.total ? ' is-complete' : ''
            }`}
            style={{
              left:
                (options.child === true
                  ? 18 + Math.max(0, (options.depth ?? 1) - 1) * 14 + 27
                  : 30) + (options.child !== true && options.hasChildren === true ? 18 : 0)
            }}
            data-todo-pill-chat-id={chat.chatId}
            aria-label={`查看 ${title} 的待办清单`}
            aria-haspopup="dialog"
            onClick={(event) => openTodoPreview(event, chat)}
            onMouseEnter={(event) => {
              openTodoPreview(event, chat);
            }}
            onMouseLeave={scheduleTodoClose}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.stopPropagation();
              }
            }}
          >
            {todo.completed === todo.total ? (
              <CircleCheck size={11} aria-hidden="true" />
            ) : (
              <ListChecks size={11} aria-hidden="true" />
            )}
            <span className="tabular-nums">
              {todo.completed}/{todo.total}
            </span>
            {todo.completed !== todo.total && todo.activeText !== undefined ? (
              <span className="workbench-todo-pill__active">
                {stripTodoInlineMarkdown(todo.activeText)}
              </span>
            ) : null}
          </button>
        ) : null}
        {!isRenaming ? rowActions(chat) : null}
      </div>
    );
  };

  const renderHierarchyNodes = (
    roots: readonly ChatSummary[],
    childrenByParent: ReadonlyMap<string, readonly ChatSummary[]>,
    roleCountInGroup: ReadonlyMap<string, number>,
    variant: 'project' | 'session' | 'recent',
    options: {
      readonly showAgentName?: boolean;
      readonly forceRootAgentName?: boolean;
      readonly laneKey?: string;
      readonly laneBranch?: string;
    } = {}
  ) => {
    const visited = new Set<string>();
    const rows: ReactNode[] = [];
    const renderNode = (chat: ChatSummary, depth: number, child: boolean): void => {
      if (visited.has(chat.chatId)) return;
      visited.add(chat.chatId);
      const children = childrenByParent.get(chat.chatId) ?? [];
      const collapsed = collapsedParentIds.has(chat.chatId);
      rows.push(
        renderRow(chat, roleById.get(chat.roleId), variant, {
          ...(child ? { child: true, depth } : {}),
          hasChildren: children.length > 0,
          sharedRoleInGroup: (roleCountInGroup.get(chat.roleId) ?? 0) >= 2,
          ...(!child && options.forceRootAgentName ? { forceAgentName: true } : {}),
          ...(options.laneKey === undefined ? {} : { laneKey: options.laneKey }),
          ...(options.laneBranch === undefined ? {} : { laneBranch: options.laneBranch }),
          ...(options.showAgentName === undefined
            ? {}
            : { showAgentName: options.showAgentName })
        })
      );
      if (collapsed) return;
      for (const descendant of children) renderNode(descendant, depth + 1, true);
    };
    for (const root of roots) renderNode(root, 0, false);
    return rows;
  };

  const renderTree = (
    groupChats: readonly ChatSummary[],
    variant: 'project' | 'session' | 'recent' = 'project',
    options: { readonly showAgentName?: boolean; readonly sort?: boolean } = {}
  ) => {
    const { allRoots, childrenByParent, roleCountInGroup } = buildGroupHierarchy(
      groupChats,
      compareChats,
      options.sort !== false
    );
    return renderHierarchyNodes(allRoots, childrenByParent, roleCountInGroup, variant, {
      ...(options.showAgentName === undefined ? {} : { showAgentName: options.showAgentName })
    });
  };

  const renderProjectGroupBody = (group: (typeof projectGroups)[number]) => {
    const hasCustomSubtopic = group.chats.some(
      (chat) => chat.subtopic !== undefined && chat.subtopic.trim() !== ''
    );
    if (group.path === null && !hasCustomSubtopic) {
      return renderTree(group.chats);
    }
    const effectiveLaneKeyFor = (chat: ChatSummary): string => {
      const customSubtopic = chat.subtopic?.trim() || null;
      return customSubtopic !== null
        ? `subtopic:${customSubtopic}`
        : resolveBranchIdentity(chat, workspaceByChatId[chat.chatId]).laneKey;
    };
    // Detach children that have an explicit non-empty subtopic differing from
    // their parent's effective lane so orchestrated subtopic lanes render as
    // independent secondary lanes while preserving nested display for children
    // without an explicit custom subtopic (e.g. ux-ws-fix-1 cross-branch child).
    const { allRoots, childrenByParent, roleCountInGroup } = buildGroupHierarchy(
      group.chats,
      compareChats,
      true,
      (child, parent) => {
        const childSub = child.subtopic?.trim() ?? '';
        if (childSub === '') return false;
        return effectiveLaneKeyFor(child) !== effectiveLaneKeyFor(parent);
      }
    );
    const realBranches =
      group.path !== null ? projectRealBranchesByKey.get(group.path) : undefined;
    const rootLaneKeys = new Set(allRoots.map((root) => effectiveLaneKeyFor(root)));
    const multiBranch = (realBranches?.size ?? 0) >= 2 || rootLaneKeys.size >= 2;
    if (!multiBranch && !hasCustomSubtopic) {
      return renderHierarchyNodes(allRoots, childrenByParent, roleCountInGroup, 'project');
    }

    const collectSubtreeStats = (root: ChatSummary, targetLaneKey: string) => {
      const seen = new Set<string>();
      const laneChatIds: string[] = [];
      const stack = [root];
      let urgent = false;
      let latestAt = root.updatedAt;
      while (stack.length > 0) {
        const current = stack.pop()!;
        if (seen.has(current.chatId)) continue;
        seen.add(current.chatId);
        if (effectiveLaneKeyFor(current) === targetLaneKey) {
          laneChatIds.push(current.chatId);
        }
        if (isChatAttention(current) || isChatRunning(current)) urgent = true;
        if (current.updatedAt.localeCompare(latestAt) > 0) latestAt = current.updatedAt;
        for (const child of childrenByParent.get(current.chatId) ?? []) {
          stack.push(child);
        }
      }
      return { count: seen.size, laneChatIds, urgent, latestAt };
    };

    const lanesMap = new Map<
      string,
      {
        readonly key: string;
        readonly laneKey: string;
        readonly displayLabel: string;
        readonly explicitSubtopic: string | null;
        readonly physicalBranches: Set<string>;
        isWorktree: boolean;
        directory: string | undefined;
        readonly roots: ChatSummary[];
        readonly chatIds: string[];
        totalCount: number;
        urgent: boolean;
        latestAt: string;
      }
    >();

    for (const root of allRoots) {
      const identity = resolveBranchIdentity(root, workspaceByChatId[root.chatId]);
      const customSubtopic = root.subtopic?.trim() || null;
      const laneKey = customSubtopic !== null ? `subtopic:${customSubtopic}` : identity.laneKey;
      const displayLabel = customSubtopic ?? identity.branch;
      const stats = collectSubtreeStats(root, laneKey);
      const existing = lanesMap.get(laneKey);
      if (existing === undefined) {
        const physicalBranches = new Set<string>();
        if (identity.realBranchKey !== null) physicalBranches.add(identity.branch);
        lanesMap.set(laneKey, {
          key: `${group.key}\u0000${laneKey}`,
          laneKey,
          displayLabel,
          explicitSubtopic: customSubtopic,
          physicalBranches,
          isWorktree: identity.isWorktree,
          directory: identity.directory ?? group.path ?? undefined,
          roots: [root],
          chatIds: [...stats.laneChatIds],
          totalCount: stats.count,
          urgent: stats.urgent,
          latestAt: stats.latestAt
        });
      } else {
        existing.roots.push(root);
        existing.chatIds.push(...stats.laneChatIds);
        existing.totalCount += stats.count;
        if (identity.realBranchKey !== null) existing.physicalBranches.add(identity.branch);
        if (identity.isWorktree) existing.isWorktree = true;
        if (existing.directory === undefined && identity.directory !== undefined) {
          existing.directory = identity.directory;
        }
        if (stats.urgent) existing.urgent = true;
        if (stats.latestAt.localeCompare(existing.latestAt) > 0) {
          existing.latestAt = stats.latestAt;
        }
      }
    }

    const lanes = [...lanesMap.values()].sort((left, right) => {
      if (left.urgent !== right.urgent) return left.urgent ? -1 : 1;
      const leftUnknown = left.laneKey === '__default__';
      const rightUnknown = right.laneKey === '__default__';
      if (leftUnknown !== rightUnknown) return leftUnknown ? 1 : -1;
      const leftPrimary =
        !leftUnknown &&
        left.explicitSubtopic === null &&
        (!left.isWorktree || left.displayLabel === 'main' || left.displayLabel === 'master');
      const rightPrimary =
        !rightUnknown &&
        right.explicitSubtopic === null &&
        (!right.isWorktree || right.displayLabel === 'main' || right.displayLabel === 'master');
      if (leftPrimary !== rightPrimary) return leftPrimary ? -1 : 1;
      const latestDiff = right.latestAt.localeCompare(left.latestAt);
      if (latestDiff !== 0) return latestDiff;
      return left.displayLabel.localeCompare(right.displayLabel);
    });

    return lanes.map((lane) => {
      const branchExpanded = normalizedQuery !== '' || !collapsedBranchKeys.has(lane.key);
      const physicalBranch =
        lane.physicalBranches.size === 1 ? [...lane.physicalBranches][0]! : null;
      const showPhysicalBranchHint =
        lane.explicitSubtopic !== null &&
        physicalBranch !== null &&
        physicalBranch !== lane.explicitSubtopic;
      const branchTitle = [
        lane.displayLabel,
        showPhysicalBranchHint ? `分支 ${physicalBranch}` : null,
        lane.directory ?? null
      ]
        .filter((part): part is string => part !== null)
        .join(' · ');
      const isRenamingLane = renamingBranchKey === lane.key;
      const canCreateInLane =
        (lane.directory !== undefined && onNewChatInProject !== undefined) ||
        onNewChatInTopic !== undefined;
      return (
        <section key={lane.key} className="workbench-branch-group">
          <div
            className="workbench-branch-group__header"
            onContextMenu={(event) => {
              if (onRenameTopicGroup === undefined && !canCreateInLane) return;
              event.preventDefault();
              const trigger = (event.target as HTMLElement | null)?.closest('button');
              contextTriggerRef.current = trigger instanceof HTMLButtonElement ? trigger : null;
              setContextMenu({
                kind: 'subtopic-group',
                laneKey: lane.key,
                displayLabel: lane.displayLabel,
                explicitSubtopic: lane.explicitSubtopic,
                physicalBranch,
                directory: lane.directory,
                explicitTopic: group.explicitTopic,
                chatIds: lane.chatIds,
                x: event.clientX,
                y: event.clientY
              });
              setContextIndex(0);
            }}
          >
            {isRenamingLane ? (
              <div className="workbench-group-rename">
                <InlineTitleInput
                  initialValue={lane.displayLabel}
                  ariaLabel={`重命名子话题 ${lane.displayLabel}`}
                  onSubmit={(value) => {
                    setRenamingBranchKey(null);
                    restoreFocusToToggle('data-branch-toggle-key', lane.key, group.key);
                    const trimmed = value.trim();
                    if (trimmed === '' || (physicalBranch !== null && trimmed === physicalBranch)) {
                      if (lane.explicitSubtopic !== null) {
                        void onRenameTopicGroup?.({
                          scope: 'subtopic',
                          chatIds: lane.chatIds,
                          toValue: null,
                          projectDirectory: group.path
                        });
                      }
                      return;
                    }
                    if (trimmed !== lane.displayLabel || lane.explicitSubtopic === null) {
                      void onRenameTopicGroup?.({
                        scope: 'subtopic',
                        chatIds: lane.chatIds,
                        toValue: trimmed,
                        projectDirectory: group.path
                      });
                    }
                  }}
                  onCancel={() => {
                    setRenamingBranchKey(null);
                    restoreFocusToToggle('data-branch-toggle-key', lane.key, group.key);
                  }}
                />
                {lane.explicitSubtopic !== null ? (
                  <button
                    type="button"
                    className="workbench-group-rename__reset"
                    data-inline-rename-action="true"
                    title="恢复默认分支名"
                    aria-label="恢复默认分支名"
                    onPointerDown={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                    }}
                    onMouseDown={(event) => event.preventDefault()}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') {
                        event.preventDefault();
                        event.stopPropagation();
                        setRenamingBranchKey(null);
                        restoreFocusToToggle('data-branch-toggle-key', lane.key, group.key);
                      }
                    }}
                    onClick={() => {
                      setRenamingBranchKey(null);
                      restoreFocusToToggle('data-branch-toggle-key', lane.key, group.key);
                      void onRenameTopicGroup?.({
                        scope: 'subtopic',
                        chatIds: lane.chatIds,
                        toValue: null,
                        projectDirectory: group.path
                      });
                    }}
                  >
                    <RotateCcw size={11} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
            ) : (
              <>
                <button
                  type="button"
                  data-branch-toggle-key={lane.key}
                  className={`workbench-branch-group__toggle${showPhysicalBranchHint ? ' has-branch-hint' : ''}`}
                  aria-expanded={branchExpanded}
                  onClick={() => toggleBranchCollapse(lane.key)}
                >
                  {branchExpanded ? (
                    <ChevronDown size={12} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={12} aria-hidden="true" />
                  )}
                  {lane.explicitSubtopic !== null ? (
                    <Tag
                      size={11}
                      className="workbench-branch-group__subtopic-icon"
                      aria-hidden="true"
                    />
                  ) : lane.isWorktree ? (
                    <span className="workbench-branch-group__worktree-icon" aria-hidden="true">
                      🌿
                    </span>
                  ) : (
                    <GitBranch
                      size={11}
                      className="workbench-branch-group__git-icon"
                      aria-hidden="true"
                    />
                  )}
                  <span
                    className={`workbench-branch-group__name${lane.explicitSubtopic !== null ? ' is-subtopic' : ''}`}
                    title={branchTitle}
                  >
                    {middleEllipsis(lane.displayLabel, lane.explicitSubtopic !== null ? 28 : 22)}
                  </span>
                  <span className="workbench-branch-group__count tabular-nums">
                    {lane.totalCount}
                  </span>
                  {showPhysicalBranchHint ? (
                    <span
                      className="workbench-branch-group__physical-branch"
                      title={`物理 Git 分支：${physicalBranch}`}
                    >
                      {lane.isWorktree ? (
                        <span aria-hidden="true">🌿 </span>
                      ) : (
                        <GitBranch size={10} aria-hidden="true" />
                      )}
                      <span>{middleEllipsis(physicalBranch, 16)}</span>
                    </span>
                  ) : null}
                </button>
                {onRenameTopicGroup !== undefined || canCreateInLane ? (
                  <div className="workbench-branch-group__actions">
                    {onRenameTopicGroup !== undefined ? (
                      <button
                        type="button"
                        className="workbench-branch-group__action-btn"
                        aria-label={`重命名子话题 ${lane.displayLabel}`}
                        title="重命名子话题（不修改物理 Git 分支）"
                        onClick={() => {
                          setRenamingBranchKey(lane.key);
                          setRenamingProjectKey(null);
                          setRenamingChatId(null);
                        }}
                      >
                        <Pencil size={11} aria-hidden="true" />
                      </button>
                    ) : null}
                    {canCreateInLane ? (
                      <button
                        type="button"
                        className="workbench-branch-group__action-btn"
                        aria-label={
                          lane.explicitSubtopic !== null
                            ? `在子话题 ${lane.displayLabel} 新建对话`
                            : `在分支 ${lane.displayLabel} 新建对话`
                        }
                        title={
                          lane.explicitSubtopic !== null
                            ? `在子话题 ${lane.displayLabel} 新建对话`
                            : `在分支 ${lane.displayLabel} 新建对话`
                        }
                        onClick={() =>
                          triggerNewChatInGroup({
                            directory: lane.directory,
                            topic: group.explicitTopic,
                            subtopic: lane.explicitSubtopic
                          })
                        }
                      >
                        <Plus size={12} aria-hidden="true" />
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </>
            )}
          </div>
          {branchExpanded ? (
            <div className="workbench-branch-group__sessions">
              {renderHierarchyNodes(lane.roots, childrenByParent, roleCountInGroup, 'project', {
                forceRootAgentName: true,
                laneKey: lane.laneKey,
                ...(physicalBranch === null ? {} : { laneBranch: physicalBranch })
              })}
            </div>
          ) : null}
        </section>
      );
    });
  };

  const archivedRows = archivedChats.map((chat) => {
    const role = roleById.get(chat.roleId);
    const workspace = workspaceByChatId[chat.chatId];
    const branch = chatBranchLabel(chat, workspace);
    const isWorktree = chatIsWorktree(chat, workspace);
    const confirming = confirmingDeleteId === chat.chatId;
    return (
      <div key={chat.chatId} className="workbench-archive-row">
        <span className="workbench-project-row__avatar">{renderChatStatusSlot(chat, role)}</span>
        <span className="workbench-project-row__body">
          <span className="workbench-project-row__title">{chat.title || '未命名聊天'}</span>
          <span className="workbench-project-row__sub">
            <span className="workbench-project-row__agent-name">{role?.name ?? '智能体'}</span>
            <span>·</span>
            <span className="workbench-project-row__time tabular-nums">
              {updatedLabel(chat.updatedAt)}
            </span>
            {isWorktree ? (
              <span
                className="workbench-project-row__worktree"
                title={
                  branch !== null
                    ? workspace?.git?.repoRoot
                      ? `${branch} · ${workspace.git.repoRoot}`
                      : branch
                    : workspace?.git?.repoRoot ?? 'worktree'
                }
              >
                {branch !== null ? `🌿 ${middleEllipsis(branch, 18)}` : '🌿 worktree'}
              </span>
            ) : branch !== null ? (
              <span
                className="workbench-project-row__branch"
                title={workspace?.git?.repoRoot ? `${branch} · ${workspace.git.repoRoot}` : branch}
              >
                <GitBranch size={10} aria-hidden="true" />
                <span className="workbench-project-row__branch-text">
                  {middleEllipsis(branch, 18)}
                </span>
              </span>
            ) : null}
          </span>
        </span>
        {confirming ? (
          <span className="workbench-archive-row__confirm" role="group" aria-label="确认彻底删除">
            <button
              type="button"
              className="workbench-archive-row__danger"
              onClick={() => {
                setConfirmingDeleteId(null);
                onDeleteChat?.(chat);
              }}
            >
              确认彻底删除
            </button>
            <button
              type="button"
              className="quiet-button"
              onClick={() => setConfirmingDeleteId(null)}
            >
              取消
            </button>
          </span>
        ) : (
          <span className="workbench-row-actions is-visible">
            <button
              type="button"
              className="workbench-row-actions__btn"
              aria-label={`恢复 ${chat.title}`}
              title="恢复"
              onClick={() => onUnarchiveChat?.(chat)}
            >
              <ArchiveRestore size={12} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="workbench-row-actions__btn is-danger"
              aria-label={`彻底删除 ${chat.title}`}
              title="彻底删除"
              onClick={() => setConfirmingDeleteId(chat.chatId)}
            >
              <Trash2 size={12} aria-hidden="true" />
            </button>
          </span>
        )}
      </div>
    );
  });

  const menuItems: readonly MenuItem[] = useMemo(() => {
    if (contextMenu === null) return [];
    if (contextMenu.kind === 'topic-group') {
      const items: MenuItem[] = [];
      if (onRenameTopicGroup !== undefined) {
        items.push({
          key: 'rename-topic-group',
          label: '重命名主话题',
          icon: <Pencil size={13} aria-hidden="true" />,
          run: () => {
            setRenamingProjectKey(contextMenu.groupKey);
            setRenamingBranchKey(null);
            setRenamingChatId(null);
          }
        });
        if (contextMenu.explicitTopic !== null) {
          items.push({
            key: 'reset-topic-group',
            label: `恢复默认项目名（${contextMenu.defaultLabel}）`,
            icon: <RotateCcw size={13} aria-hidden="true" />,
            run: () => {
              void onRenameTopicGroup({
                scope: 'topic',
                chatIds: contextMenu.chatIds,
                toValue: null,
                projectDirectory: contextMenu.path
              });
            }
          });
        }
      }
      if (
        (contextMenu.path !== null && onNewChatInProject !== undefined) ||
        onNewChatInTopic !== undefined
      ) {
        items.push({
          key: 'new-in-topic-group',
          label: '在此主话题新建对话',
          icon: <FolderPlus size={13} aria-hidden="true" />,
          run: () =>
            triggerNewChatInGroup({
              ...(contextMenu.path === null ? {} : { directory: contextMenu.path }),
              topic: contextMenu.explicitTopic
            })
        });
      }
      return items;
    }
    if (contextMenu.kind === 'subtopic-group') {
      const items: MenuItem[] = [];
      if (onRenameTopicGroup !== undefined) {
        items.push({
          key: 'rename-subtopic-group',
          label: '重命名子话题',
          icon: <Pencil size={13} aria-hidden="true" />,
          run: () => {
            setRenamingBranchKey(contextMenu.laneKey);
            setRenamingProjectKey(null);
            setRenamingChatId(null);
          }
        });
        if (contextMenu.explicitSubtopic !== null) {
          items.push({
            key: 'reset-subtopic-group',
            label:
              contextMenu.physicalBranch !== null
                ? `恢复默认分支名（${contextMenu.physicalBranch}）`
                : '恢复默认分支名',
            icon: <RotateCcw size={13} aria-hidden="true" />,
            run: () => {
              void onRenameTopicGroup({
                scope: 'subtopic',
                chatIds: contextMenu.chatIds,
                toValue: null
              });
            }
          });
        }
      }
      if (
        (contextMenu.directory !== undefined && onNewChatInProject !== undefined) ||
        onNewChatInTopic !== undefined
      ) {
        items.push({
          key: 'new-in-subtopic-group',
          label: '在此子话题新建对话',
          icon: <FolderPlus size={13} aria-hidden="true" />,
          run: () =>
            triggerNewChatInGroup({
              directory: contextMenu.directory,
              topic: contextMenu.explicitTopic,
              subtopic: contextMenu.explicitSubtopic
            })
        });
      }
      return items;
    }
    const chat = contextMenu.chat;
    const workspace = workspaceByChatId[chat.chatId];
    const branch = chatBranchLabel(chat, workspace);
    const running = isChatRunning(chat);
    const unread = unreadChatIds.has(chat.chatId);
    return [
      {
        key: 'rename',
        label: '重命名对话',
        icon: <Pencil size={13} aria-hidden="true" />,
        run: () => startRename(chat)
      },
      ...(onUpdateChatMetadata !== undefined
        ? [
            {
              key: 'edit-topics',
              label: '设置主话题 / 子话题',
              icon: <Tag size={13} aria-hidden="true" />,
              run: () => openChatTopicDialog(chat)
            }
          ]
        : []),
      ...(onSummarizeChatTitle !== undefined
        ? [
            {
              key: 'summarize-title',
              label: '智能总结标题',
              icon: <Sparkles size={13} aria-hidden="true" />,
              run: () => {
                void onSummarizeChatTitle(chat.chatId);
              }
            }
          ]
        : []),
      {
        key: 'pin',
        label: chat.pinnedAt === undefined ? '置顶' : '取消置顶',
        icon:
          chat.pinnedAt === undefined ? (
            <Pin size={13} aria-hidden="true" />
          ) : (
            <PinOff size={13} aria-hidden="true" />
          ),
        run: () => onPinChat?.(chat)
      },
      {
        key: 'unread',
        label: '标为未读',
        icon: <MessageSquare size={13} aria-hidden="true" />,
        disabled: running || unread || chat.chatId === activeChatId,
        ...(chat.chatId === activeChatId
          ? { note: '当前正在查看' }
          : running
            ? { note: '运行中不能标为未读' }
            : {}),
        run: () => onMarkUnread?.(chat)
      },
      ...(chat.directory !== undefined
        ? [
            {
              key: 'new-in-directory',
              label: '在此目录新建对话',
              icon: <FolderPlus size={13} aria-hidden="true" />,
              run: () =>
                triggerNewChatInGroup({
                  directory: chat.directory,
                  topic: chat.topic,
                  subtopic: chat.subtopic
                })
            },
            {
              key: 'copy-directory',
              label: '复制目录路径',
              icon: <Copy size={13} aria-hidden="true" />,
              run: () => copyText(chat.directory!)
            }
          ]
        : []),
      ...(branch !== null
        ? [
            {
              key: 'copy-branch',
              label: '复制 Git 分支',
              icon: <GitBranch size={13} aria-hidden="true" />,
              run: () => copyText(branch)
            }
          ]
        : []),
      {
        key: 'copy-id',
        label: '复制会话 ID',
        icon: <Copy size={13} aria-hidden="true" />,
        run: () => copyText(chat.chatId)
      },
      {
        key: 'archive',
        label: '归档',
        icon: <Archive size={13} aria-hidden="true" />,
        disabled: running,
        ...(running ? { note: '请先停止运行中的对话' } : {}),
        run: () => onArchiveChat?.(chat)
      }
    ];
  }, [
    activeChatId,
    contextMenu,
    onArchiveChat,
    onMarkUnread,
    onNewChatInProject,
    onNewChatInTopic,
    onPinChat,
    onRenameTopicGroup,
    onSummarizeChatTitle,
    onUpdateChatMetadata,
    unreadChatIds,
    workspaceByChatId
  ]);

  menuItemsRef.current = menuItems;
  contextIndexRef.current = contextIndex;

  useEffect(() => {
    if (contextMenu === null) return;
    pushOverlay(contextToken.current);
    const enabledIndexes = () =>
      menuItemsRef.current.flatMap((item, index) => (item.disabled === true ? [] : [index]));
    const move = (direction: 1 | -1) => {
      const indexes = enabledIndexes();
      if (indexes.length === 0) return;
      setContextIndex((current) => {
        const position = indexes.indexOf(current);
        if (position < 0) return indexes[0]!;
        const next = (position + direction + indexes.length) % indexes.length;
        return indexes[next]!;
      });
    };
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target !== null && menuRef.current?.contains(target)) return;
      setContextMenu(null);
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!isTopOverlay(contextToken.current)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setContextMenu(null);
        const trigger = contextTriggerRef.current;
        if (trigger !== null && trigger.isConnected) {
          window.requestAnimationFrame(() => trigger.focus());
        }
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        move(1);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        move(-1);
      } else if (event.key === 'Home') {
        event.preventDefault();
        const indexes = enabledIndexes();
        if (indexes.length > 0) setContextIndex(indexes[0]!);
      } else if (event.key === 'End') {
        event.preventDefault();
        const indexes = enabledIndexes();
        if (indexes.length > 0) setContextIndex(indexes[indexes.length - 1]!);
      } else if (event.key === 'Enter') {
        const item = menuItemsRef.current[contextIndexRef.current];
        if (item === undefined || item.disabled === true) return;
        event.preventDefault();
        setContextMenu(null);
        item.run();
      }
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      removeOverlay(contextToken.current);
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [contextMenu]);

  useEffect(() => {
    if (todoPreview === null) return;
    const token = Symbol('workbench-todo-preview');
    pushOverlay(token);
    const close = (restoreFocus: boolean) => {
      cancelTodoClose();
      const targetChatId = todoPreview.chatId;
      setTodoPreview(null);
      if (!restoreFocus) return;
      const escaped =
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(targetChatId)
          : targetChatId;
      const pill =
        asideRef.current?.querySelector<HTMLButtonElement>(
          `[data-todo-pill-chat-id="${escaped}"]`
        ) ?? todoPillRef.current;
      if (pill === null || !pill.isConnected) return;
      // Focus synchronously while the triggering pill is still connected so a
      // real Chromium keydown cannot slide focus to a neighbouring row.
      pill.focus({ preventScroll: true });
      window.requestAnimationFrame(() => {
        if (document.activeElement !== pill && pill.isConnected) {
          pill.focus({ preventScroll: true });
        }
      });
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!isTopOverlay(token)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close(true);
      }
    };
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target !== null && todoPreviewRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest('.workbench-todo-pill') !== null) return;
      close(false);
    };
    const handleScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && todoPreviewRef.current?.contains(target)) return;
      close(false);
    };
    document.addEventListener('keydown', handleKeyDown, true);
    document.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('scroll', handleScroll, true);
    window.addEventListener('resize', handleScroll);
    return () => {
      removeOverlay(token);
      cancelTodoClose();
      document.removeEventListener('keydown', handleKeyDown, true);
      document.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('resize', handleScroll);
    };
  }, [todoPreview]);

  const todoPreviewStyle = (() => {
    if (todoPreview === null) return undefined;
    const width = 296;
    const margin = 12;
    const gap = 6;
    const left = Math.min(
      Math.max(margin, todoPreview.anchor.right - width),
      Math.max(margin, window.innerWidth - width - margin)
    );
    const estimatedHeight = Math.min(
      360,
      58 + todoPreview.summary.items.length * 26
    );
    const spaceBelow = window.innerHeight - todoPreview.anchor.bottom - gap - margin;
    const spaceAbove = todoPreview.anchor.top - gap - margin;
    const openUp = spaceBelow < Math.min(220, estimatedHeight) && spaceAbove > spaceBelow;
    const maxHeight = Math.max(96, Math.min(360, openUp ? spaceAbove : spaceBelow));
    if (openUp) {
      const bottom = Math.max(
        margin,
        Math.min(window.innerHeight - margin, window.innerHeight - todoPreview.anchor.top + gap)
      );
      return { left, bottom, width, maxHeight };
    }
    const top = Math.min(
      Math.max(margin, todoPreview.anchor.bottom + gap),
      Math.max(margin, window.innerHeight - margin - maxHeight)
    );
    return { left, top, width, maxHeight };
  })();

  const menuStyle = (() => {
    if (contextMenu === null) return undefined;
    const width = 220;
    const height = Math.min(360, 44 + menuItems.length * 30);
    const left = Math.max(8, Math.min(contextMenu.x, window.innerWidth - width - 8));
    const top = Math.max(8, Math.min(contextMenu.y, window.innerHeight - height - 8));
    return { left, top, width };
  })();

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
              S
            </span>
            <div className="workbench-sidebar__brand-text">
              <strong className="workbench-sidebar__name">SIDERA</strong>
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
              <div className="workbench-sidebar__segment" role="group" aria-label="会话分组方式">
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

            {archivedView ? (
              <div className="workbench-archive-list" aria-label="已归档会话">
                <div className="workbench-archive-list__header">
                  <strong>已归档 · {archivedChats.length}</strong>
                  <span>恢复或彻底删除</span>
                </div>
                {archivedRows.length === 0 ? (
                  <p className="workbench-sidebar__state">还没有归档会话。</p>
                ) : (
                  archivedRows
                )}
              </div>
            ) : (
              <>
                {visiblePinnedChats.length > 0 ? (
                  <section className="workbench-pinned-group" aria-label="置顶会话">
                    <div className="workbench-pinned-group__header">
                      <Pin size={12} aria-hidden="true" />
                      <span>置顶</span>
                    </div>
                    <div className="workbench-project-group__sessions">
                      {renderTree(visiblePinnedChats, 'session', { showAgentName: true, sort: false })}
                    </div>
                  </section>
                ) : null}

                {grouping === 'by-project' ? (
                  projectGroups.length === 0 && visiblePinnedChats.length === 0 ? (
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
                      {(() => {
                        const renderedTaskSpacePaths = new Set<string>();
                        return projectGroups.map((group) => {
                          const expanded =
                            normalizedQuery !== '' || !collapsedProjectKeys.has(group.key);
                          const isRenamingGroup = renamingProjectKey === group.key;
                          const canCreateInGroup =
                            (group.path !== null && onNewChatInProject !== undefined) ||
                            onNewChatInTopic !== undefined;
                          const normalizedTaskSpacePath =
                            group.path === null
                              ? null
                              : group.path.length > 1
                                ? group.path.replace(/[\\/]+$/, '')
                                : group.path;
                          const showTaskSpaceSlot =
                            expanded &&
                            normalizedTaskSpacePath !== null &&
                            !renderedTaskSpacePaths.has(normalizedTaskSpacePath);
                          if (showTaskSpaceSlot) {
                            renderedTaskSpacePaths.add(normalizedTaskSpacePath);
                          }
                          return (
                          <section key={group.key} className="workbench-project-group">
                            <div
                              className="workbench-project-group__header"
                              onContextMenu={(event) => {
                                if (onRenameTopicGroup === undefined && !canCreateInGroup) return;
                                event.preventDefault();
                                const trigger = (event.target as HTMLElement | null)?.closest(
                                  'button'
                                );
                                contextTriggerRef.current =
                                  trigger instanceof HTMLButtonElement ? trigger : null;
                                setContextMenu({
                                  kind: 'topic-group',
                                  groupKey: group.key,
                                  label: group.label,
                                  defaultLabel: group.defaultLabel,
                                  explicitTopic: group.explicitTopic,
                                  path: group.path,
                                  chatIds: group.allChatIds,
                                  x: event.clientX,
                                  y: event.clientY
                                });
                                setContextIndex(0);
                              }}
                            >
                              {isRenamingGroup ? (
                                <div className="workbench-group-rename">
                                  <InlineTitleInput
                                    initialValue={group.label}
                                    ariaLabel={`重命名主话题 ${group.label}`}
                                    onSubmit={(value) => {
                                      setRenamingProjectKey(null);
                                      restoreFocusToToggle('data-topic-toggle-key', group.key);
                                      const trimmed = value.trim();
                                      if (trimmed === '' || trimmed === group.defaultLabel) {
                                        if (group.explicitTopic !== null) {
                                          void onRenameTopicGroup?.({
                                            scope: 'topic',
                                            chatIds: group.allChatIds,
                                            toValue: null,
                                            projectDirectory: group.path
                                          });
                                        }
                                        return;
                                      }
                                      if (
                                        trimmed !== group.label ||
                                        group.explicitTopic === null
                                      ) {
                                        void onRenameTopicGroup?.({
                                          scope: 'topic',
                                          chatIds: group.allChatIds,
                                          toValue: trimmed,
                                          projectDirectory: group.path
                                        });
                                      }
                                    }}
                                    onCancel={() => {
                                      setRenamingProjectKey(null);
                                      restoreFocusToToggle('data-topic-toggle-key', group.key);
                                    }}
                                  />
                                  {group.explicitTopic !== null ? (
                                    <button
                                      type="button"
                                      className="workbench-group-rename__reset"
                                      data-inline-rename-action="true"
                                      title={`恢复默认项目名（${group.defaultLabel}）`}
                                      aria-label="恢复默认主话题"
                                      onPointerDown={(event) => {
                                        event.preventDefault();
                                        event.stopPropagation();
                                      }}
                                      onMouseDown={(event) => event.preventDefault()}
                                      onKeyDown={(event) => {
                                        if (event.key === 'Escape') {
                                          event.preventDefault();
                                          event.stopPropagation();
                                          setRenamingProjectKey(null);
                                          restoreFocusToToggle('data-topic-toggle-key', group.key);
                                        }
                                      }}
                                      onClick={() => {
                                        setRenamingProjectKey(null);
                                        restoreFocusToToggle('data-topic-toggle-key', group.key);
                                        void onRenameTopicGroup?.({
                                          scope: 'topic',
                                          chatIds: group.allChatIds,
                                          toValue: null,
                                          projectDirectory: group.path
                                        });
                                      }}
                                    >
                                      <RotateCcw size={11} aria-hidden="true" />
                                    </button>
                                  ) : null}
                                </div>
                              ) : (
                                <>
                                  <button
                                    type="button"
                                    data-topic-toggle-key={group.key}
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
                                      title={
                                        group.explicitTopic !== null && group.path !== null
                                          ? `${group.label} · ${group.path}`
                                          : (group.path ?? group.label)
                                      }
                                    >
                                      {group.label}
                                    </span>
                                    <span className="workbench-project-group__count tabular-nums">
                                      {group.chats.length}
                                    </span>
                                  </button>
                                  {onRenameTopicGroup !== undefined || canCreateInGroup ? (
                                    <div className="workbench-project-group__actions">
                                      {onRenameTopicGroup !== undefined ? (
                                        <button
                                          type="button"
                                          className="workbench-project-group__action-btn"
                                          aria-label={`重命名主话题 ${group.label}`}
                                          title="重命名主话题"
                                          onClick={() => {
                                            setRenamingProjectKey(group.key);
                                            setRenamingBranchKey(null);
                                            setRenamingChatId(null);
                                          }}
                                        >
                                          <Pencil size={11} aria-hidden="true" />
                                        </button>
                                      ) : null}
                                      {canCreateInGroup ? (
                                        <button
                                          type="button"
                                          className="workbench-project-group__action-btn"
                                          aria-label={`在 ${group.label} 新建对话`}
                                          title={`在 ${group.label} 新建对话`}
                                          onClick={() =>
                                            triggerNewChatInGroup({
                                              ...(group.path === null
                                                ? {}
                                                : { directory: group.path }),
                                              topic: group.explicitTopic
                                            })
                                          }
                                        >
                                          <Plus size={12} aria-hidden="true" />
                                        </button>
                                      ) : null}
                                    </div>
                                  ) : null}
                                </>
                              )}
                            </div>
                            {expanded ? (
                              <div className="workbench-project-group__sessions">
                                {showTaskSpaceSlot && group.path !== null ? (
                                  <ProjectTaskSpaceNavSlot
                                    projectPath={group.path}
                                    projectLabel={group.label}
                                    active={activeTaskSpaceProject === group.path}
                                    onOpen={onOpenTaskSpace}
                                  />
                                ) : null}
                                {renderProjectGroupBody(group)}
                              </div>
                            ) : null}
                          </section>
                        );
                      });
                      })()}
                    </div>
                  )
                ) : null}

                {grouping === 'by-agent' ? (
                  agentGroups.groups.length === 0 &&
                  agentGroups.otherChats.length === 0 &&
                  visiblePinnedChats.length === 0 ? (
                    !loadingRoles && !loadingChats && !roleError && !chatError ? (
                      <div className="workbench-sidebar__state">
                        <p>
                          {normalizedQuery !== ''
                            ? '未找到匹配的智能体或对话。'
                            : '还没有活跃智能体或对话。'}
                        </p>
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
                        const expanded =
                          normalizedQuery !== '' || !collapsedRoleIds.has(role.roleId);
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
                                  renderTree(roleChats, 'session')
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
                              {renderTree(agentGroups.otherChats, 'session', {
                                showAgentName: true
                              })}
                            </div>
                          ) : null}
                        </section>
                      ) : null}
                    </div>
                  )
                ) : null}

                {grouping === 'recent' ? (
                  recentChats.length === 0 && visiblePinnedChats.length === 0 ? (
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
                      {renderTree(recentChats, 'recent')}
                    </div>
                  )
                ) : null}
              </>
            )}
          </div>

          <button
            type="button"
            className={`workbench-archive-toggle${archivedView ? ' is-active' : ''}`}
            aria-pressed={archivedView}
            disabled={archivedChats.length === 0 && !archivedView}
            onClick={() => setArchivedView(!archivedView)}
          >
            <Archive size={13} aria-hidden="true" />
            <span>已归档 · {archivedChats.length}</span>
          </button>
        </>
      ) : null}

      {todoPreview !== null
        ? createPortal(
            <div
              ref={todoPreviewRef}
              className="workbench-todo-popover"
              role="dialog"
              aria-label={`${todoPreview.title} 的待办清单`}
              style={todoPreviewStyle}
              onClick={(event) => event.stopPropagation()}
              onMouseEnter={cancelTodoClose}
              onMouseLeave={scheduleTodoClose}
            >
              <div className="workbench-todo-popover__head">
                <ListChecks size={14} aria-hidden="true" />
                <strong title={todoPreview.title}>{todoPreview.title}</strong>
                <span className="tabular-nums">
                  {todoPreview.summary.completed}/{todoPreview.summary.total}
                </span>
              </div>
              {todoPreview.summary.activeText !== undefined ? (
                <p className="workbench-todo-popover__active">
                  {stripTodoInlineMarkdown(todoPreview.summary.activeText)}
                </p>
              ) : null}
              <ul className="workbench-todo-popover__list">
                {todoPreview.summary.items.map((item, index) => (
                  <li
                    key={`${index}:${item.content}`}
                    className={`workbench-todo-popover__item is-${item.status}`}
                  >
                    {item.status === 'completed' ? (
                      <CircleCheck size={13} aria-hidden="true" />
                    ) : item.status === 'in_progress' ? (
                      <CircleDot size={13} aria-hidden="true" />
                    ) : (
                      <Circle size={13} aria-hidden="true" />
                    )}
                    <span>{stripTodoInlineMarkdown(item.content)}</span>
                  </li>
                ))}
              </ul>
            </div>,
            document.body
          )
        : null}

      {contextMenu !== null && menuItems.length > 0 ? (
        <div
          ref={menuRef}
          className="workbench-context-menu"
          role="menu"
          aria-label={
            contextMenu.kind === 'chat'
              ? `${contextMenu.chat.title} 的会话操作`
              : contextMenu.kind === 'topic-group'
                ? `${contextMenu.label} 的主话题操作`
                : `${contextMenu.displayLabel} 的子话题操作`
          }
          style={menuStyle}
        >
          {menuItems.map((item, index) => (
            <button
              key={item.key}
              type="button"
              role="menuitem"
              className={`workbench-context-menu__item${
                index === contextIndex ? ' is-active' : ''
              }${item.disabled === true ? ' is-disabled' : ''}`}
              aria-disabled={item.disabled === true}
              onPointerMove={() => setContextIndex(index)}
              onClick={() => {
                if (item.disabled === true) return;
                setContextMenu(null);
                item.run();
              }}
            >
              {item.icon}
              <span>{item.label}</span>
              {item.note !== undefined ? (
                <span className="workbench-context-menu__note">{item.note}</span>
              ) : null}
            </button>
          ))}
        </div>
      ) : null}

      {editingTopicChat !== null ? (
        <Dialog
          title="设置主话题 / 子话题"
          description="主话题用于一级分组展示，子话题用于同 Worktree 分泳道或自定义分支显示名，绝不修改真实 Git 分支。"
          busy={topicDialogSaving}
          onClose={() => {
            if (!topicDialogSaving) setEditingTopicChat(null);
          }}
          footer={
            <>
              <button
                type="button"
                className="quiet-button chat-topic-dialog__reset"
                disabled={topicDialogSaving || (topicDialogTopic === '' && topicDialogSubtopic === '')}
                onClick={() => {
                  setTopicDialogTopic('');
                  setTopicDialogSubtopic('');
                }}
              >
                恢复默认
              </button>
              <button
                type="button"
                className="quiet-button"
                disabled={topicDialogSaving}
                onClick={() => setEditingTopicChat(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="primary-button"
                disabled={topicDialogSaving}
                onClick={() => void saveChatTopicDialog()}
              >
                {topicDialogSaving ? '保存中…' : '保存'}
              </button>
            </>
          }
        >
          <div className="chat-topic-dialog__fields">
            <label className="chat-topic-dialog__field">
              <span>主话题（留空恢复默认项目名）</span>
              <input
                type="text"
                name="topic"
                autoComplete="off"
                aria-label="主话题"
                placeholder={projectNameFromPath(
                  chatProjectPath(editingTopicChat, workspaceByChatId[editingTopicChat.chatId])
                )}
                value={topicDialogTopic}
                maxLength={120}
                onChange={(event) => setTopicDialogTopic(event.target.value)}
                onKeyDown={(event) => {
                  if (isComposingKey(event)) return;
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    void saveChatTopicDialog();
                  }
                }}
              />
            </label>
            <label className="chat-topic-dialog__field">
              <span>子话题（留空恢复物理 Git 分支名）</span>
              <input
                type="text"
                name="subtopic"
                autoComplete="off"
                aria-label="子话题"
                placeholder={
                  chatBranchLabel(editingTopicChat, workspaceByChatId[editingTopicChat.chatId]) ??
                  '例如：需求与架构评审'
                }
                value={topicDialogSubtopic}
                maxLength={120}
                onChange={(event) => setTopicDialogSubtopic(event.target.value)}
                onKeyDown={(event) => {
                  if (isComposingKey(event)) return;
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    void saveChatTopicDialog();
                  }
                }}
              />
            </label>
            {topicDialogError !== null ? (
              <p className="form-error" role="alert">
                {topicDialogError}
              </p>
            ) : null}
          </div>
        </Dialog>
      ) : null}
    </aside>
  );
}
