import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import {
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
  RotateCcw,
  Sparkles,
  SquarePen,
  Tag,
  Terminal,
  Trash2,
  X
} from 'lucide-react';

import { chatApi } from '../../shared/api/client.js';
import { Dialog } from '../../shared/ui/Dialog.js';
import { isComposingKey } from '../../shared/ui/imeGuard.js';
import { isTopOverlay, pushOverlay, removeOverlay } from '../../shared/ui/overlayStack.js';
import { InlineTitleInput } from '../../shared/ui/InlineTitleInput.js';
import { middleEllipsis } from '../../shared/ui/middleEllipsis.js';
import type { WorkspaceDrawerTab } from './ChatWorkspaceDrawer.js';
import { WorkspaceDirectoryPicker } from './WorkspaceDirectoryPicker.js';
import {
  mergeRecentWorkspaces,
  readRecentWorkspaces
} from './recentWorkspaces.js';
import type { TurnDiffReviewRequest } from './TurnChangesCard.js';
import { isChatRunning } from './chatOverview.js';
import { ShareConversationTrigger } from '../task-space/index.js';
import { WorkspaceTerminalTrigger } from '../workspace-terminal/index.js';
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
  readonly headerRuntime?: RuntimeInstallation | undefined;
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
  readonly onSelectDirectory: (directory: string) => Promise<boolean>;
  readonly directoryBusy?: boolean;
  readonly rightRailVisible?: boolean;
  readonly onStartNewChat?: () => void;

  readonly menuOpen: boolean;
  readonly menuRef: RefObject<HTMLDivElement | null>;
  readonly menuTriggerRef: RefObject<HTMLButtonElement | null>;
  readonly onMenuOpenChange: (open: boolean) => void;
  readonly onMenuKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  readonly onOpenRolePicker: (trigger: HTMLButtonElement) => void;
  readonly roleSwitchBlocked: boolean;
  readonly settingsOpen: boolean;
  readonly onOpenTrajectory: () => void;
  readonly unknown: boolean;
  readonly onReconcile: () => void;
  readonly onArchive: () => void;
  readonly onExportMarkdown: () => void;
  readonly onStartNewChatInDirectory?: (
    directory: string,
    options?: { readonly topic?: string; readonly subtopic?: string }
  ) => void;
  readonly onUpdateChatMetadata?: (
    chatId: string,
    patch: {
      readonly title?: string;
      readonly topic?: string | null;
      readonly subtopic?: string | null;
    }
  ) => Promise<ChatSummary | undefined> | void;
  readonly onSummarizeChatTitle?: (chatId: string) => Promise<ChatSummary | undefined> | void;
  readonly onChatChanged: (chat: ChatSummary) => void;
  readonly onError: (message: string) => void;
}

export function ChatHeaderBar({
  chat,
  role,
  headerRuntime: _headerRuntime,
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
  onSelectDirectory,
  directoryBusy = false,
  rightRailVisible = false,
  onStartNewChat,
  menuOpen,
  menuRef,
  menuTriggerRef,
  onMenuOpenChange,
  onMenuKeyDown,
  onOpenRolePicker,
  roleSwitchBlocked,
  settingsOpen,
  onOpenTrajectory,
  unknown,
  onReconcile,
  onArchive,
  onExportMarkdown,
  onStartNewChatInDirectory,
  onUpdateChatMetadata,
  onSummarizeChatTitle,
  onChatChanged,
  onError
}: ChatHeaderBarProps) {
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState(chat.title);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [topicDialogOpen, setTopicDialogOpen] = useState(false);
  const [topicDraft, setTopicDraft] = useState(chat.topic ?? '');
  const [subtopicDraft, setSubtopicDraft] = useState(chat.subtopic ?? '');
  const [topicSaving, setTopicSaving] = useState(false);
  const [topicError, setTopicError] = useState<string | null>(null);
  const [summarizingTitle, setSummarizingTitle] = useState(false);
  const renameRef = useRef<HTMLInputElement>(null);
  const renameCancelRef = useRef(false);
  const renameSubmittingRef = useRef(false);
  const titleButtonRef = useRef<HTMLButtonElement>(null);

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

  const submitDirectory = async (rawPath: string): Promise<boolean> => {
    if (dirSwitchBlockedReason !== null) return false;
    const path = rawPath.trim();
    if (!path.startsWith('/')) return false;
    return onSelectDirectory(path);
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

  const openTopicDialog = () => {
    setTopicDraft(chat.topic ?? '');
    setSubtopicDraft(chat.subtopic ?? '');
    setTopicError(null);
    setTopicDialogOpen(true);
  };

  const saveTopicMetadata = async () => {
    if (topicSaving) return;
    setTopicSaving(true);
    setTopicError(null);
    const nextTopic = topicDraft.trim() === '' ? null : topicDraft.trim();
    const nextSubtopic = subtopicDraft.trim() === '' ? null : subtopicDraft.trim();
    try {
      if (onUpdateChatMetadata !== undefined) {
        const updated = await onUpdateChatMetadata(chat.chatId, {
          topic: nextTopic,
          subtopic: nextSubtopic
        });
        if (updated !== undefined) onChatChanged(updated);
      } else {
        const updated = await chatApi.updateChatMetadata(chat.chatId, {
          topic: nextTopic,
          subtopic: nextSubtopic
        });
        onChatChanged(updated);
      }
      setTopicDialogOpen(false);
    } catch (error) {
      setTopicError(`保存话题失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setTopicSaving(false);
    }
  };

  const runSummarizeTitle = async () => {
    if (summarizingTitle || chat.status !== 'active') return;
    setSummarizingTitle(true);
    try {
      if (onSummarizeChatTitle !== undefined) {
        const updated = await onSummarizeChatTitle(chat.chatId);
        if (updated !== undefined) onChatChanged(updated);
      } else {
        const receipt = await chatApi.summarizeChatTitle(chat.chatId);
        onChatChanged(receipt.chat);
      }
    } catch (error) {
      onError(`智能总结标题失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setSummarizingTitle(false);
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
        <div className="chat-header__breadcrumb">
          <span className="chat-header__project-group">
            <WorkspaceDirectoryPicker
              value={chat.directory}
              triggerAriaLabel="切换工作区目录"
              dialogAriaLabel="选择工作区目录"
              inputAriaLabel="自定义工作区绝对路径"
              submitLabel="切换目录"
              emptyLabel="选择目录…"
              buttonClassName="chat-header__dir-btn chat-header__project"
              blockedReason={dirSwitchBlockedReason}
              busy={directoryBusy}
              recentDirectories={mergeRecentWorkspaces(readRecentWorkspaces(), chats ?? [])}
              suggestedRoots={directorySuggestions}
              onOpen={onRequestDirectorySuggestions}
              onSelect={(directory) => submitDirectory(directory)}
              onTriggerContextMenu={(event) => openContextMenu(event)}
            />
            {role?.name !== undefined && role.name !== projectLabel && role.name !== chat.title ? (
              <>
                <span className="chat-header__sep chat-header__sep--role" aria-hidden="true">/</span>
                <button
                  type="button"
                  className="chat-header__role chat-header__role-btn"
                  aria-label="切换智能体"
                  title={
                    chat.status !== 'active'
                      ? '归档聊天不能更换智能体'
                      : roleSwitchBlocked
                        ? '先核对或完成当前更换'
                        : settingsOpen
                          ? '先关闭本轮设置'
                          : role.name
                  }
                  disabled={roleSwitchBlocked || settingsOpen || chat.status !== 'active'}
                  onClick={(event) => onOpenRolePicker(event.currentTarget)}
                >
                  {role.name}
                </button>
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
        {workspaceSummary?.isGitRepo && git !== null ? (
          <div
            className="chat-header__git"
            aria-label="Git 仓库状态"
            onContextMenu={(event) => openContextMenu(event)}
          >
            <button
              type="button"
              className={`chat-git-pill chat-git-pill--btn${
                git.dirtySummary.total > 0 ? ' chat-git-pill--dirty' : ''
              }`}
              aria-label="变更对比"
              aria-expanded={
                workspaceDrawerOpen &&
                workspaceTab === (latestTurnDiff !== null ? 'diff' : 'git') &&
                !workspaceFilePreviewOpen
              }
              title={
                git.dirtySummary.total > 0
                  ? '打开右侧 Git 变更'
                  : latestTurnDiff !== null
                    ? diffSummary !== undefined
                      ? `工作区已干净 · 本轮累计变更 +${diffSummary.additions} -${diffSummary.deletions}（点击查看变更对比）`
                      : '打开本轮变更对比'
                    : '打开右侧 Git 变更'
              }
              onClick={() => {
                const targetTab = latestTurnDiff !== null ? 'diff' : 'git';
                if (
                  workspaceDrawerOpen &&
                  workspaceTab === targetTab &&
                  !workspaceFilePreviewOpen
                ) {
                  onToggleTurnDiff();
                  return;
                }
                onOpenWorkspaceTab(targetTab);
              }}
            >
              {git.isWorktree ? (
                <span className="chat-git-pill__emoji" aria-hidden="true">
                  🌿
                </span>
              ) : (
                <GitBranch size={11} aria-hidden="true" />
              )}
              <span className="chat-header__git-branch" title={branchName ?? undefined}>
                {branchName === null ? null : middleEllipsis(branchName, 18)}
              </span>
              {!git.statusAvailable ? (
                <span className="chat-git-pill__muted">状态暂不可用</span>
              ) : git.dirtySummary.total > 0 ? (
                <span className="tabular-nums">
                  {diffSummary !== undefined
                    ? `+${diffSummary.additions} -${diffSummary.deletions}`
                    : `${git.dirtySummary.total} 项变更`}
                </span>
              ) : null}
            </button>
          </div>
        ) : null}

        <span className="chat-header__meta sr-only">
          当前目录：{chat.directory ?? '未关联项目目录'}
        </span>

        {showDiffTrigger && !(workspaceSummary?.isGitRepo === true && git !== null) ? (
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

        {!rightRailVisible ? (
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
        ) : null}

        <WorkspaceTerminalTrigger
          chatId={chat.chatId}
          chatDirectory={chat.directory}
        />

        <ShareConversationTrigger
          chatId={chat.chatId}
          chatTitle={chat.title}
          chatDirectory={workspaceSummary?.git?.repoRoot ?? chat.directory}
          chats={chats}
          onOpenChat={onOpenChat}
        />

        <button
          type="button"
          className={`icon-button chat-header__pin${chat.pinnedAt !== undefined ? ' is-pinned' : ''}`}
          aria-label={chat.pinnedAt !== undefined ? '取消置顶对话' : '置顶对话'}
          aria-pressed={chat.pinnedAt !== undefined}
          title={chat.pinnedAt !== undefined ? '取消置顶对话' : '置顶对话'}
          disabled={pinning}
          onClick={() => void togglePin()}
        >
          <Pin
            size={15}
            fill={chat.pinnedAt !== undefined ? 'currentColor' : 'none'}
            aria-hidden="true"
          />
        </button>

        <div className="chat-header__menu" ref={menuRef}>
          <button
            ref={menuTriggerRef}
            type="button"
            className="icon-button"
            aria-label="聊天菜单"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            title="更多操作（导出、新建、轨迹、归档）"
            onClick={() => onMenuOpenChange(!menuOpen)}
          >
            <MoreHorizontal size={18} aria-hidden="true" />
          </button>
          {menuOpen ? (
            <div className="chat-menu" role="menu" onKeyDown={onMenuKeyDown}>
              <button
                type="button"
                role="menuitem"
                disabled={chat.status !== 'active'}
                onClick={() => {
                  onMenuOpenChange(false);
                  startRename();
                }}
              >
                <Pencil size={15} aria-hidden="true" />
                重命名对话
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={chat.status !== 'active'}
                onClick={() => {
                  onMenuOpenChange(false);
                  openTopicDialog();
                }}
              >
                <Tag size={15} aria-hidden="true" />
                设置主话题 / 子话题
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={chat.status !== 'active' || summarizingTitle}
                onClick={() => {
                  onMenuOpenChange(false);
                  void runSummarizeTitle();
                }}
              >
                <Sparkles size={15} aria-hidden="true" />
                {summarizingTitle ? '正在总结标题…' : '智能总结标题'}
              </button>
              <div className="chat-menu__separator" />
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
                onClick={() => {
                  onMenuOpenChange(false);
                  onExportMarkdown();
                }}
              >
                <Download size={15} aria-hidden="true" />
                导出对话为 Markdown
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onMenuOpenChange(false);
                  if (chat.directory !== undefined && onStartNewChatInDirectory !== undefined) {
                    onStartNewChatInDirectory(chat.directory, {
                      ...(chat.topic === undefined ? {} : { topic: chat.topic }),
                      ...(chat.subtopic === undefined ? {} : { subtopic: chat.subtopic })
                    });
                  } else {
                    onStartNewChat?.();
                  }
                }}
              >
                <SquarePen size={15} aria-hidden="true" />
                {chat.directory !== undefined ? '在此目录新建对话' : '新建对话'}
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

      {topicDialogOpen ? (
        <Dialog
          title="设置主话题 / 子话题"
          description="主话题用于一级分组展示，子话题用于同 Worktree 分泳道或自定义分支显示名，绝不修改真实 Git 分支。"
          busy={topicSaving}
          onClose={() => {
            if (!topicSaving) setTopicDialogOpen(false);
          }}
          footer={
            <>
              <button
                type="button"
                className="quiet-button chat-topic-dialog__reset"
                disabled={topicSaving || (topicDraft === '' && subtopicDraft === '')}
                onClick={() => {
                  setTopicDraft('');
                  setSubtopicDraft('');
                }}
              >
                恢复默认
              </button>
              <button
                type="button"
                className="quiet-button"
                disabled={topicSaving}
                onClick={() => setTopicDialogOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="primary-button"
                disabled={topicSaving}
                onClick={() => void saveTopicMetadata()}
              >
                {topicSaving ? '保存中…' : '保存'}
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
                placeholder={projectLabel || '例如：TaskPulse v0.3 多端编排'}
                value={topicDraft}
                maxLength={120}
                onChange={(event) => setTopicDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (isComposingKey(event)) return;
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    void saveTopicMetadata();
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
                placeholder={branchName ?? '例如：需求与架构评审'}
                value={subtopicDraft}
                maxLength={120}
                onChange={(event) => setSubtopicDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (isComposingKey(event)) return;
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    void saveTopicMetadata();
                  }
                }}
              />
            </label>
            {topicError !== null ? (
              <p className="form-error" role="alert">
                {topicError}
              </p>
            ) : null}
          </div>
        </Dialog>
      ) : null}

      {copyNotice !== null ? (
        <span className="chat-header__copy-toast" role="status">
          {copyNotice}
        </span>
      ) : null}
    </header>
  );
}
