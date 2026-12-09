import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import {
  Bot,
  ChevronDown,
  Download,
  FileDiff,
  Folder,
  FolderTree,
  GitBranch,
  Menu,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Pin,
  PinOff,
  RotateCcw,
  Settings2,
  SquarePen,
  Terminal,
  Trash2,
  Users,
  X
} from 'lucide-react';

import { chatApi } from '../../shared/api/client.js';
import { isComposingKey } from '../../shared/ui/imeGuard.js';
import { isTopOverlay, pushOverlay, removeOverlay } from '../../shared/ui/overlayStack.js';
import { InlineTitleInput } from '../../shared/ui/InlineTitleInput.js';
import { ActorAvatar } from '../roles/ActorAvatar.js';
import { RuntimeBrandIcon } from '../runtimes/RuntimeBrandIcon.js';
import type { WorkspaceDrawerTab } from './ChatWorkspaceDrawer.js';
import {
  formatDirectoryCommand
} from './directorySuggestions.js';
import { parseDirectoryCommandInput } from './draft.js';
import { OpenInAppButton } from './OpenInAppButton.js';
import type { TurnDiffReviewRequest } from './TurnChangesCard.js';
import { isChatRunning } from './chatOverview.js';
import type {
  ChatDirectorySuggestion,
  ChatSummary,
  ChatWorkspaceSummary,
  RoleSummary,
  RuntimeInstallation
} from './types.js';

function directoryBaseName(directory: string | undefined): string {
  if (!directory) return '';
  const parts = directory.split(/[/\\]+/).filter(Boolean);
  return parts.at(-1) ?? directory;
}

function gitBranchLabel(git: NonNullable<ChatWorkspaceSummary['git']>): string {
  if (git.branch !== null) return git.branch;
  if (git.detached) {
    return git.headShortSha ? `HEAD@${git.headShortSha}` : 'Detached HEAD';
  }
  return '初始分支';
}

function copyableGitBranch(
  git: NonNullable<ChatWorkspaceSummary['git']> | null
): string | null {
  if (git === null) return null;
  if (git.branch !== null) return git.branch;
  if (git.detached) return git.headShortSha ?? null;
  return null;
}

function subtaskStatus(chat: ChatSummary): 'running' | 'paused' | 'idle' {
  if (isChatRunning(chat)) return 'running';
  if (chat.queuePaused) return 'paused';
  return 'idle';
}

const SUBTASK_STATUS_LABEL: Record<'running' | 'paused' | 'idle', string> = {
  running: '运行中',
  paused: '暂停',
  idle: '空闲'
};

interface ContextMenuState {
  readonly x: number;
  readonly y: number;
  readonly trigger: HTMLElement;
}

export interface ChatHeaderBarProps {
  readonly chat: ChatSummary;
  readonly role: RoleSummary | undefined;
  readonly headerRuntime: RuntimeInstallation | undefined;
  readonly projectLabel: string;
  readonly chats?: readonly ChatSummary[];
  readonly workspaceByChatId?: Readonly<Record<string, ChatWorkspaceSummary>>;
  readonly onOpenChat?: (chatId: string) => void;
  readonly leftSidebarOpen?: boolean;
  readonly onToggleLeftSidebar?: () => void;
  readonly onOpenMobileSidebar?: () => void;
  readonly mobileMenuButtonRef?: RefObject<HTMLButtonElement | null>;

  readonly workspaceSummary: ChatWorkspaceSummary | null;
  readonly workspaceDrawerOpen: boolean;
  readonly workspaceTab: WorkspaceDrawerTab;
  readonly workspaceFilePreviewOpen: boolean;
  readonly latestTurnDiff: TurnDiffReviewRequest | null;
  readonly turnDiffReview: TurnDiffReviewRequest | null;
  readonly gitDirtyCount: number;
  readonly workspaceToggleRef: RefObject<HTMLButtonElement | null>;
  readonly onToggleWorkspaceFiles: () => void;
  readonly onOpenWorkspaceTab: (tab: WorkspaceDrawerTab) => void;
  readonly onToggleTurnDiff: () => void;

  readonly directorySuggestions: readonly ChatDirectorySuggestion[];
  readonly directorySuggestionsState: 'idle' | 'loading' | 'ready' | 'error';
  readonly dirSwitchBlockedReason: string | null;
  readonly onRequestDirectorySuggestions: () => void;
  readonly onSubmitDirectoryCommand: (command: string) => Promise<boolean>;

  readonly menuOpen: boolean;
  readonly menuRef: RefObject<HTMLDivElement | null>;
  readonly menuTriggerRef: RefObject<HTMLButtonElement | null>;
  readonly onMenuOpenChange: (open: boolean) => void;
  readonly onMenuKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  readonly onOpenRolePicker: (trigger: HTMLButtonElement) => void;
  readonly roleSwitchBlocked: boolean;
  readonly settingsOpen: boolean;
  readonly onOpenSettings: () => void;
  readonly onOpenTrajectory: () => void;
  readonly unknown: boolean;
  readonly onReconcile: () => void;
  readonly onArchive: () => void;
  readonly onExportMarkdown: () => void;
  readonly onStartNewChatInDirectory?: (directory: string) => void;
  readonly onChatChanged: (chat: ChatSummary) => void;
  readonly onError: (message: string) => void;
}

export function ChatHeaderBar({
  chat,
  role,
  headerRuntime,
  projectLabel,
  chats,
  workspaceByChatId,
  onOpenChat,
  leftSidebarOpen,
  onToggleLeftSidebar,
  onOpenMobileSidebar,
  mobileMenuButtonRef,
  workspaceSummary,
  workspaceDrawerOpen,
  workspaceTab,
  workspaceFilePreviewOpen,
  latestTurnDiff,
  turnDiffReview,
  gitDirtyCount,
  workspaceToggleRef,
  onToggleWorkspaceFiles,
  onOpenWorkspaceTab,
  onToggleTurnDiff,
  directorySuggestions,
  directorySuggestionsState,
  dirSwitchBlockedReason,
  onRequestDirectorySuggestions,
  onSubmitDirectoryCommand,
  menuOpen,
  menuRef,
  menuTriggerRef,
  onMenuOpenChange,
  onMenuKeyDown,
  onOpenRolePicker,
  roleSwitchBlocked,
  settingsOpen,
  onOpenSettings,
  onOpenTrajectory,
  unknown,
  onReconcile,
  onArchive,
  onExportMarkdown,
  onStartNewChatInDirectory,
  onChatChanged,
  onError
}: ChatHeaderBarProps) {
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState(chat.title);
  const [renameError, setRenameError] = useState<string | null>(null);
  const renameRef = useRef<HTMLInputElement>(null);
  const renameCancelRef = useRef(false);
  const renameSubmittingRef = useRef(false);
  const titleButtonRef = useRef<HTMLButtonElement>(null);

  const [dirPopoverOpen, setDirPopoverOpen] = useState(false);
  const [customDirInput, setCustomDirInput] = useState('');
  const [dirPopoverError, setDirPopoverError] = useState<string | null>(null);
  const dirTriggerRef = useRef<HTMLButtonElement>(null);
  const dirPopoverRef = useRef<HTMLDivElement>(null);
  const dirInputRef = useRef<HTMLInputElement>(null);
  const dirPopoverTokenRef = useRef<symbol>(Symbol('chat-dir-popover'));

  const [subtasksOpen, setSubtasksOpen] = useState(false);
  const [subtasksPosition, setSubtasksPosition] = useState<{ left: number; top: number } | null>(null);
  const [renamingSubtask, setRenamingSubtask] = useState<{ chatId: string; title: string } | null>(null);
  const renamingSubtaskRef = useRef<{ chatId: string; title: string } | null>(null);
  renamingSubtaskRef.current = renamingSubtask;
  const [subtaskError, setSubtaskError] = useState<string | null>(null);
  const subtasksTriggerRef = useRef<HTMLButtonElement>(null);
  const subtasksPanelRef = useRef<HTMLDivElement>(null);
  const subtasksTokenRef = useRef<symbol>(Symbol('chat-subtasks'));
  const [pinning, setPinning] = useState(false);

  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const contextMenuTokenRef = useRef<symbol>(Symbol('chat-header-copy-menu'));
  const [copyNotice, setCopyNotice] = useState<string | null>(null);

  const parentChat = chat.parentChatId === undefined
    ? undefined
    : chats?.find((item) => item.chatId === chat.parentChatId);
  const childChats = (chats ?? []).filter(
    (item) => item.status === 'active' && item.parentChatId === chat.chatId
  );
  const runningChildCount = childChats.filter((item) => isChatRunning(item)).length;

  useEffect(() => {
    setRenameDraft(chat.title);
  }, [chat.title]);

  useEffect(() => {
    if (!renaming) return;
    renameRef.current?.focus();
    renameRef.current?.select();
  }, [renaming]);

  const startRename = () => {
    setRenameDraft(chat.title);
    setRenameError(null);
    setRenaming(true);
  };

  const commitRename = async () => {
    if (renameSubmittingRef.current) return;
    const title = renameDraft.trim();
    if (title === '' || title === chat.title) {
      setRenaming(false);
      setRenameError(null);
      return;
    }
    renameSubmittingRef.current = true;
    try {
      const next = await chatApi.renameChat(chat.chatId, { title });
      onChatChanged(next);
      setRenaming(false);
      setRenameError(null);
    } catch (error) {
      setRenameError(`重命名失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      renameSubmittingRef.current = false;
    }
  };

  useEffect(() => {
    if (!dirPopoverOpen) return;
    pushOverlay(dirPopoverTokenRef.current);
    onRequestDirectorySuggestions();
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target === null) return;
      if (
        dirPopoverRef.current?.contains(target) ||
        dirTriggerRef.current?.contains(target)
      ) {
        return;
      }
      const hadFocusInside = Boolean(dirPopoverRef.current?.contains(document.activeElement));
      const interactiveSelector =
        'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
      const clickedInteractive =
        target instanceof Element && target.closest(interactiveSelector) !== null;
      setDirPopoverOpen(false);
      if (hadFocusInside && !clickedInteractive) {
        dirTriggerRef.current?.focus();
        window.requestAnimationFrame(() => {
          if (
            dirTriggerRef.current?.isConnected &&
            (document.activeElement === null || document.activeElement === document.body)
          ) {
            dirTriggerRef.current.focus();
          }
        });
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isComposingKey(event)) return;
      if (!isTopOverlay(dirPopoverTokenRef.current)) return;
      const activeEl = document.activeElement as HTMLElement | null;
      const activeDialog = activeEl?.closest?.('[role="dialog"]');
      if (activeDialog && activeDialog !== dirPopoverRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      setDirPopoverOpen(false);
      dirTriggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      removeOverlay(dirPopoverTokenRef.current);
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [dirPopoverOpen, onRequestDirectorySuggestions]);

  const submitDirectory = async (rawPath: string) => {
    if (dirSwitchBlockedReason !== null) return;
    const path = rawPath.trim();
    if (!path.startsWith('/')) {
      setDirPopoverError('请输入以 / 开头的本机绝对路径。');
      dirInputRef.current?.focus();
      return;
    }
    const cmd = formatDirectoryCommand(path);
    const parsed =
      cmd === null
        ? ({ kind: 'invalid', message: '路径包含非法换行或引号组合。' } as const)
        : parseDirectoryCommandInput(cmd);
    if (cmd === null || parsed.kind !== 'valid') {
      setDirPopoverError(
        parsed.kind === 'invalid' ? parsed.message : '请输入有效的本机绝对路径。'
      );
      dirInputRef.current?.focus();
      return;
    }
    setDirPopoverError(null);
    const ok = await onSubmitDirectoryCommand(cmd);
    if (ok) {
      setCustomDirInput('');
      setDirPopoverOpen(false);
      dirTriggerRef.current?.focus();
    }
  };

  const openSubtasks = (event: ReactMouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const width = Math.min(360, window.innerWidth - 16);
    setSubtasksPosition({
      left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
      top: rect.bottom + 6
    });
    setSubtaskError(null);
    setSubtasksOpen(true);
  };

  useEffect(() => {
    if (!subtasksOpen) return;
    pushOverlay(subtasksTokenRef.current);
    const onPointerDown = (event: PointerEvent) => {
      const node = event.target as Node | null;
      if (node === null) return;
      if (
        subtasksPanelRef.current?.contains(node) ||
        subtasksTriggerRef.current?.contains(node)
      ) {
        return;
      }
      setSubtasksOpen(false);
      setRenamingSubtask(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !isTopOverlay(subtasksTokenRef.current)) return;
      if (isComposingKey(event)) return;
      if (renamingSubtaskRef.current !== null) return;
      event.preventDefault();
      event.stopPropagation();
      setSubtasksOpen(false);
      setRenamingSubtask(null);
      subtasksTriggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      removeOverlay(subtasksTokenRef.current);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [subtasksOpen]);

  useEffect(() => {
    if (!contextMenu) return;
    pushOverlay(contextMenuTokenRef.current);
    const onPointerDown = (event: PointerEvent) => {
      const node = event.target as Node | null;
      if (node === null) return;
      if (contextMenuRef.current?.contains(node)) return;
      setContextMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !isTopOverlay(contextMenuTokenRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      const trigger = contextMenu.trigger;
      setContextMenu(null);
      trigger.focus();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.requestAnimationFrame(() => {
      contextMenuRef.current
        ?.querySelector<HTMLButtonElement>('[role="menuitem"]:not([disabled])')
        ?.focus();
    });
    return () => {
      removeOverlay(contextMenuTokenRef.current);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [contextMenu]);

  useEffect(() => {
    if (copyNotice === null) return;
    const timer = window.setTimeout(() => setCopyNotice(null), 1600);
    return () => window.clearTimeout(timer);
  }, [copyNotice]);

  const openContextMenu = (event: ReactMouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setCopyNotice(null);
    setContextMenu({
      x: Math.max(8, Math.min(event.clientX, window.innerWidth - 236)),
      y: Math.max(8, Math.min(event.clientY, window.innerHeight - 120)),
      trigger: event.currentTarget
    });
  };

  const copyToClipboard = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopyNotice(`已复制${label}`);
    } catch {
      setCopyNotice('复制失败');
    }
    setContextMenu(null);
  };

  const commitSubtaskRename = async (chatId: string, title: string, originalTitle: string) => {
    const trimmed = title.trim();
    setRenamingSubtask(null);
    if (trimmed === '' || trimmed === originalTitle) return;
    try {
      const updated = await chatApi.renameChat(chatId, { title: trimmed });
      onChatChanged(updated);
      setSubtaskError(null);
    } catch (error) {
      setSubtaskError(`重命名子任务失败：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const togglePin = async () => {
    if (pinning) return;
    setPinning(true);
    try {
      const updated = await chatApi.pinChat(chat.chatId, chat.pinnedAt === undefined);
      onChatChanged(updated);
    } catch (error) {
      onError(`置顶操作失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setPinning(false);
    }
  };

  const diffSummary = (turnDiffReview ?? latestTurnDiff)?.summary;
  const showDiffTrigger = latestTurnDiff !== null || gitDirtyCount > 0;
  const git = workspaceSummary?.git ?? null;
  const branchName = git !== null ? gitBranchLabel(git) : null;
  const copyableBranch = copyableGitBranch(git);

  return (
    <header className="chat-header">
      <div className="chat-header__left">
        {onOpenMobileSidebar !== undefined ? (
          <button
            ref={mobileMenuButtonRef}
            type="button"
            className="workbench-sidebar__icon-btn chat-header__mobile-menu"
            aria-label="打开工作台侧栏"
            title="打开工作台侧栏"
            onClick={onOpenMobileSidebar}
          >
            <Menu size={15} aria-hidden="true" />
          </button>
        ) : null}
        {onToggleLeftSidebar !== undefined ? (
          <button
            type="button"
            className="workbench-sidebar__icon-btn chat-header__sidebar-toggle"
            aria-label={leftSidebarOpen ? '收起对话侧栏' : '展开对话侧栏'}
            aria-expanded={leftSidebarOpen}
            title={leftSidebarOpen ? '收起对话侧栏 (⌘B)' : '展开对话侧栏 (⌘B)'}
            onClick={onToggleLeftSidebar}
          >
            {leftSidebarOpen ? (
              <PanelLeftClose size={15} aria-hidden="true" />
            ) : (
              <PanelLeftOpen size={15} aria-hidden="true" />
            )}
          </button>
        ) : null}
        <span className="chat-header__brand" aria-hidden="true">
          {role?.avatar !== undefined && role.avatar.trim() !== '' ? (
            <ActorAvatar name={role.name} avatar={role.avatar} size={16} />
          ) : headerRuntime !== undefined ? (
            <RuntimeBrandIcon kind={headerRuntime.kind} brand={headerRuntime.brand} size={16} />
          ) : (
            <Bot size={15} />
          )}
        </span>
        <div className="chat-header__breadcrumb">
          <span className="chat-header__project-group">
            <span className="chat-header__project" title={chat.directory ?? projectLabel}>
              {projectLabel}
            </span>
            {role?.name !== undefined && role.name !== projectLabel && role.name !== chat.title ? (
              <>
                <span className="chat-header__sep chat-header__sep--role" aria-hidden="true">/</span>
                <span className="chat-header__role" title={role.name}>
                  {role.name}
                </span>
              </>
            ) : null}
          </span>
          {chat.parentChatId !== undefined ? (
            <>
              <span className="chat-header__sep chat-header__sep--parent" aria-hidden="true">/</span>
              <button
                type="button"
                className="chat-header__parent-link"
                aria-label={`返回父会话 ${parentChat?.title ?? '父会话'}`}
                title={parentChat?.title ?? '父会话'}
                onClick={() => onOpenChat?.(chat.parentChatId!)}
              >
                {parentChat?.title ?? '父会话'}
              </button>
            </>
          ) : null}
          <span className="chat-header__sep chat-header__sep--title" aria-hidden="true">/</span>
          {renaming ? (
            <input
              ref={renameRef}
              className="rename-input"
              aria-label="聊天标题"
              value={renameDraft}
              maxLength={200}
              onChange={(event) => {
                setRenameDraft(event.target.value);
                setRenameError(null);
              }}
              onKeyDown={(event) => {
                if (isComposingKey(event)) return;
                if (event.key === 'Enter') {
                  event.preventDefault();
                  renameCancelRef.current = false;
                  void commitRename();
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  renameCancelRef.current = true;
                  setRenameDraft(chat.title);
                  setRenameError(null);
                  setRenaming(false);
                  window.requestAnimationFrame(() => titleButtonRef.current?.focus());
                }
              }}
              onBlur={() => {
                if (renameCancelRef.current) {
                  renameCancelRef.current = false;
                  return;
                }
                if (!renameError) void commitRename();
              }}
            />
          ) : (
            <button
              ref={titleButtonRef}
              type="button"
              className="chat-header__title"
              title="重命名聊天"
              onClick={startRename}
              onDoubleClick={startRename}
            >
              {chat.title}
            </button>
          )}
          {childChats.length > 0 ? (
            <button
              ref={subtasksTriggerRef}
              type="button"
              className={`chat-header__subtasks-btn${subtasksOpen ? ' is-open' : ''}`}
              aria-haspopup="dialog"
              aria-expanded={subtasksOpen}
              title={`查看 ${childChats.length} 个子任务`}
              onClick={(event) => {
                if (subtasksOpen) {
                  setSubtasksOpen(false);
                  setRenamingSubtask(null);
                  return;
                }
                openSubtasks(event);
              }}
            >
              <span aria-hidden="true">🔀</span>
              <span className="chat-header__subtasks-label">子任务</span>{' '}
              {childChats.length}
              {runningChildCount > 0 ? (
                <span className="chat-header__subtasks-running">
                  <span className="chat-header__pulse-dot" aria-hidden="true" />
                  · {runningChildCount} 运行中
                </span>
              ) : null}
            </button>
          ) : null}
          {renameError !== null ? (
            <span className="chat-header__inline-error" role="alert">
              {renameError}
            </span>
          ) : null}
        </div>
      </div>

      <div className="chat-header__actions">
        <div className="chat-header__dir-anchor">
          <button
            ref={dirTriggerRef}
            type="button"
            className={`chat-header__dir-btn${dirPopoverOpen ? ' is-open' : ''}`}
            aria-label="切换工作区目录"
            aria-haspopup="dialog"
            aria-expanded={dirPopoverOpen}
            disabled={dirSwitchBlockedReason !== null}
            title={dirSwitchBlockedReason ?? chat.directory ?? '选择或切换工作区目录'}
            onClick={() => {
              setDirPopoverOpen((open) => !open);
              setDirPopoverError(null);
            }}
            onContextMenu={(event) => openContextMenu(event)}
          >
            <Folder size={13} aria-hidden="true" />
            <span>{chat.directory === undefined ? '选择目录' : projectLabel}</span>
            <ChevronDown size={12} aria-hidden="true" />
          </button>

          {dirPopoverOpen ? (
            <div
              ref={dirPopoverRef}
              className="chat-dir-popover"
              role="dialog"
              aria-label="选择工作区目录"
            >
              <div className="chat-dir-popover__head">
                <strong>选择工作区目录</strong>
                <button
                  type="button"
                  className="chat-dir-popover__close"
                  aria-label="关闭目录选择"
                  onClick={() => {
                    setDirPopoverOpen(false);
                    dirTriggerRef.current?.focus();
                  }}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </div>

              {dirSwitchBlockedReason !== null ? (
                <p className="chat-dir-popover__blocked" role="status">
                  {dirSwitchBlockedReason}
                </p>
              ) : null}

              <div className="chat-dir-popover__section-label">已授权工作区根目录</div>
              {directorySuggestionsState === 'loading' || directorySuggestionsState === 'idle' ? (
                <p className="chat-dir-popover__status" role="status">
                  正在读取授权目录根…
                </p>
              ) : directorySuggestionsState === 'error' ? (
                <p className="chat-dir-popover__status" role="status">
                  目录根建议暂不可用；可在下方输入绝对路径。
                </p>
              ) : directorySuggestions.length === 0 ? (
                <p className="chat-dir-popover__status" role="status">
                  暂无预设授权根目录；可在下方输入绝对路径。
                </p>
              ) : (
                <ul className="chat-dir-popover__list" aria-label="授权工作区目录列表">
                  {directorySuggestions.map((suggestion) => {
                    const isCurrent = chat.directory === suggestion.path;
                    return (
                      <li key={suggestion.path}>
                        <button
                          type="button"
                          className={`chat-dir-popover__option${isCurrent ? ' is-current' : ''}`}
                          disabled={dirSwitchBlockedReason !== null}
                          onClick={() => void submitDirectory(suggestion.path)}
                        >
                          <Folder size={13} aria-hidden="true" />
                          <span className="chat-dir-popover__option-text">
                            <span className="chat-dir-popover__option-label">
                              {suggestion.label}
                            </span>
                            <code className="chat-dir-popover__option-path" title={suggestion.path}>
                              {suggestion.path}
                            </code>
                          </span>
                          {isCurrent ? (
                            <span className="chat-dir-popover__check" aria-hidden="true">✓</span>
                          ) : null}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}

              <div className="chat-dir-popover__custom">
                <input
                  ref={dirInputRef}
                  type="text"
                  className="chat-dir-popover__input"
                  aria-label="自定义工作区绝对路径"
                  placeholder="/绝对路径/项目目录"
                  value={customDirInput}
                  spellCheck={false}
                  disabled={dirSwitchBlockedReason !== null}
                  onChange={(event) => {
                    setCustomDirInput(event.target.value);
                    setDirPopoverError(null);
                  }}
                  onKeyDown={(event) => {
                    if (isComposingKey(event)) return;
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      void submitDirectory(customDirInput);
                    }
                  }}
                />
                <button
                  type="button"
                  className="primary-button"
                  disabled={dirSwitchBlockedReason !== null || customDirInput.trim() === ''}
                  onClick={() => void submitDirectory(customDirInput)}
                >
                  切换目录
                </button>
              </div>
              {dirPopoverError !== null ? (
                <p className="chat-dir-popover__error" role="alert">
                  {dirPopoverError}
                </p>
              ) : null}
              {chat.directory !== undefined &&
              chat.nativeSessionRef !== undefined &&
              headerRuntime !== undefined &&
              headerRuntime.capabilities.move?.status !== 'supported' ? (
                <div className="chat-dir-popover__blocked" role="status">
                  <span>
                    当前运行时不支持在已开始的对话中切换目录；你可以直接在此目录新建对话。
                  </span>
                  {onStartNewChatInDirectory !== undefined ? (
                    <button
                      type="button"
                      className="quiet-button"
                      onClick={() => onStartNewChatInDirectory(chat.directory!)}
                    >
                      在此目录新建对话
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        {chat.directory !== undefined ? (
          <OpenInAppButton chatId={chat.chatId} className="open-in-app--header" />
        ) : null}

        {workspaceSummary?.isGitRepo && git !== null ? (
          <div
            className="chat-header__git"
            aria-label="Git 仓库状态"
            onContextMenu={(event) => openContextMenu(event)}
          >
            <span className="chat-git-pill">
              <GitBranch size={11} aria-hidden="true" />
              <span className="chat-header__git-branch">{branchName}</span>
            </span>
            {git.isWorktree ? (
              <span
                className="chat-git-pill chat-git-pill--worktree"
                title={`独立 Git Worktree · 主仓库：${git.repoRoot}`}
              >
                worktree
              </span>
            ) : null}
            {!git.statusAvailable ? (
              <span className="chat-git-pill chat-git-pill--muted">状态暂不可用</span>
            ) : git.dirtySummary.total > 0 ? (
              <button
                type="button"
                className="chat-git-pill chat-git-pill--dirty chat-git-pill--btn"
                title="打开右侧面板查看 Git 变更"
                onClick={() => onOpenWorkspaceTab('git')}
              >
                {git.dirtySummary.total} 项变更
              </button>
            ) : (
              <button
                type="button"
                className="chat-git-pill chat-git-pill--clean chat-git-pill--btn"
                title="打开右侧 Git 变更页签"
                onClick={() => onOpenWorkspaceTab('git')}
              >
                工作区干净
              </button>
            )}
          </div>
        ) : null}

        <span className="chat-header__meta sr-only">
          当前目录：{chat.directory ?? '未关联项目目录'}
        </span>

        {showDiffTrigger ? (
          <button
            type="button"
            className={`chat-header__diff-trigger${
              workspaceDrawerOpen && workspaceTab === 'diff' && !workspaceFilePreviewOpen
                ? ' is-open'
                : ''
            }`}
            aria-label="变更对比"
            aria-expanded={workspaceDrawerOpen && workspaceTab === 'diff'}
            title="打开或收起变更对比"
            onClick={onToggleTurnDiff}
          >
            <FileDiff size={13} aria-hidden="true" />
            {diffSummary !== undefined ? (
              <span className="chat-header__diff-stats tabular-nums">
                <span className="chat-header__diff-add">+{diffSummary.additions}</span>
                <span className="chat-header__diff-del">-{diffSummary.deletions}</span>
              </span>
            ) : (
              <span className="chat-header__diff-stats tabular-nums">± {gitDirtyCount}</span>
            )}
          </button>
        ) : null}

        <button
          ref={workspaceToggleRef}
          type="button"
          className={`chat-terminal-trigger${workspaceDrawerOpen ? ' is-open' : ''}`}
          aria-expanded={workspaceDrawerOpen}
          aria-label="工作区文件"
          title="打开或收起工作区文件树与 Git 变更面板"
          onClick={onToggleWorkspaceFiles}
        >
          <FolderTree size={14} aria-hidden="true" />
          <span>工作区文件</span>
        </button>

        <div className="chat-header__menu" ref={menuRef}>
          <button
            ref={menuTriggerRef}
            type="button"
            className="icon-button"
            aria-label="聊天菜单"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            title="更多操作（重命名、置顶、导出、本轮设置、归档）"
            onClick={() => onMenuOpenChange(!menuOpen)}
          >
            <MoreHorizontal size={18} aria-hidden="true" />
          </button>
          {menuOpen ? (
            <div className="chat-menu" role="menu" onKeyDown={onMenuKeyDown}>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onMenuOpenChange(false);
                  startRename();
                }}
              >
                <SquarePen size={15} aria-hidden="true" />
                重命名
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={roleSwitchBlocked || settingsOpen || chat.status !== 'active'}
                title={
                  chat.status !== 'active'
                    ? '归档聊天不能更换智能体'
                    : roleSwitchBlocked
                      ? '先核对或完成当前更换'
                      : settingsOpen
                        ? '先关闭本轮设置'
                        : undefined
                }
                onClick={(event) => {
                  onOpenRolePicker(event.currentTarget);
                }}
              >
                <Users size={15} aria-hidden="true" />
                更换智能体
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={roleSwitchBlocked}
                title={roleSwitchBlocked ? '先核对或完成当前更换' : undefined}
                onClick={() => {
                  onMenuOpenChange(false);
                  onOpenSettings();
                }}
              >
                <Settings2 size={15} aria-hidden="true" />
                本轮设置
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onMenuOpenChange(false);
                  onOpenTrajectory();
                }}
              >
                <Terminal size={15} aria-hidden="true" />
                查看原始执行轨迹
              </button>
              {unknown ? (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onMenuOpenChange(false);
                    onReconcile();
                  }}
                >
                  <RotateCcw size={15} aria-hidden="true" />
                  核对原执行
                </button>
              ) : null}
              <div className="chat-menu__separator" />
              <button
                type="button"
                role="menuitem"
                disabled={pinning}
                onClick={() => {
                  onMenuOpenChange(false);
                  void togglePin();
                }}
              >
                {chat.pinnedAt === undefined ? (
                  <Pin size={15} aria-hidden="true" />
                ) : (
                  <PinOff size={15} aria-hidden="true" />
                )}
                {chat.pinnedAt === undefined ? '置顶对话' : '取消置顶'}
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onMenuOpenChange(false);
                  onExportMarkdown();
                }}
              >
                <Download size={15} aria-hidden="true" />
                导出对话为 Markdown
              </button>
              <div className="chat-menu__separator" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onMenuOpenChange(false);
                  onArchive();
                }}
              >
                <Trash2 size={15} aria-hidden="true" />
                归档聊天
              </button>
            </div>
          ) : null}
        </div>
      </div>

      {subtasksOpen && subtasksPosition !== null && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={subtasksPanelRef}
              className="chat-subtasks-popover"
              role="dialog"
              aria-label="子任务列表"
              style={{
                left: subtasksPosition.left,
                top: subtasksPosition.top,
                width: Math.min(360, window.innerWidth - 16)
              }}
            >
              <div className="chat-subtasks-popover__head">
                <strong>子任务 {childChats.length}</strong>
                <button
                  type="button"
                  className="chat-subtasks-popover__close"
                  aria-label="关闭子任务列表"
                  onClick={() => {
                    setSubtasksOpen(false);
                    setRenamingSubtask(null);
                    subtasksTriggerRef.current?.focus();
                  }}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </div>
              {subtaskError !== null ? (
                <p className="chat-subtasks-popover__error" role="alert">
                  {subtaskError}
                </p>
              ) : null}
              <ul className="chat-subtasks-popover__list">
                {childChats.map((subtask) => {
                  const status = subtaskStatus(subtask);
                  const workspace = workspaceByChatId?.[subtask.chatId];
                  const workspaceGit = workspace?.git;
                  const branch =
                    workspaceGit !== undefined && workspaceGit !== null
                      ? gitBranchLabel(workspaceGit)
                      : directoryBaseName(subtask.directory);
                  const isRenaming = renamingSubtask?.chatId === subtask.chatId;
                  return (
                    <li className="chat-subtasks-popover__row" key={subtask.chatId}>
                      <span
                        className={`chat-subtasks-popover__dot chat-subtasks-popover__dot--${status}`}
                        aria-hidden="true"
                      />
                      <span className="chat-subtasks-popover__status">
                        {SUBTASK_STATUS_LABEL[status]}
                      </span>
                      {isRenaming ? (
                        <span className="chat-subtasks-popover__rename">
                          <InlineTitleInput
                            initialValue={subtask.title}
                            ariaLabel={`重命名子任务 ${subtask.title}`}
                            onSubmit={(value) =>
                              void commitSubtaskRename(
                                subtask.chatId,
                                value,
                                renamingSubtask?.title ?? subtask.title
                              )
                            }
                            onCancel={() => setRenamingSubtask(null)}
                          />
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="chat-subtasks-popover__title"
                          title={subtask.title}
                          onClick={() => {
                            setSubtasksOpen(false);
                            onOpenChat?.(subtask.chatId);
                          }}
                        >
                          {subtask.title}
                        </button>
                      )}
                      {branch !== '' && !isRenaming ? (
                        <span
                          className={`chat-subtasks-popover__branch${
                            workspaceGit?.isWorktree === true ? ' is-worktree' : ''
                          }`}
                          title={branch}
                        >
                          {workspaceGit?.isWorktree === true ? '🌿 ' : ''}
                          {branch}
                        </span>
                      ) : null}
                      <button
                        type="button"
                        className="chat-subtasks-popover__rename-btn"
                        aria-label={`重命名子任务 ${subtask.title}`}
                        title="行内重命名子任务"
                        onClick={() =>
                          setRenamingSubtask({ chatId: subtask.chatId, title: subtask.title })
                        }
                      >
                        <Pencil size={12} aria-hidden="true" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>,
            document.body
          )
        : null}

      {contextMenu !== null && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={contextMenuRef}
              className="composer-popover chat-header__copy-menu"
              role="menu"
              aria-label="工作区快捷复制"
              style={{
                left: contextMenu.x,
                top: contextMenu.y,
                right: 'auto',
                bottom: 'auto',
                position: 'fixed',
                width: 228,
                zIndex: 150
              }}
              onKeyDown={(event) => {
                const items = [
                  ...(contextMenuRef.current?.querySelectorAll<HTMLButtonElement>(
                    '[role="menuitem"]:not([disabled])'
                  ) ?? [])
                ];
                if (items.length === 0) return;
                const current = items.indexOf(document.activeElement as HTMLButtonElement);
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  items[(current + 1 + items.length) % items.length]?.focus();
                } else if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  items[(current - 1 + items.length) % items.length]?.focus();
                }
              }}
            >
              <button
                type="button"
                role="menuitem"
                disabled={chat.directory === undefined}
                onClick={() => {
                  if (chat.directory === undefined) return;
                  void copyToClipboard(chat.directory, '完整目录路径');
                }}
              >
                <Folder size={13} aria-hidden="true" />
                复制完整目录路径
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={copyableBranch === null}
                onClick={() => {
                  if (copyableBranch === null) return;
                  void copyToClipboard(copyableBranch, '分支名');
                }}
              >
                <GitBranch size={13} aria-hidden="true" />
                复制分支名
              </button>
            </div>,
            document.body
          )
        : null}

      {copyNotice !== null ? (
        <span className="chat-header__copy-toast" role="status">
          {copyNotice}
        </span>
      ) : null}
    </header>
  );
}
