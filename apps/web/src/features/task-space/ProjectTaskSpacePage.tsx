import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Archive,
  ArrowRightLeft,
  BookOpen,
  Check,
  CheckCircle2,
  CircleDot,
  ExternalLink,
  FileText,
  GitBranch,
  Info,
  Kanban,
  List,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  RotateCcw,
  Send,
  Sparkles,
  UserCheck
} from 'lucide-react';

import type { RoleSummary } from '../chat/types.js';
import { projectNameFromPath } from '../chat/chatOverview.js';
import { ChatMarkdown } from '../chat/ChatMarkdown.js';
import { ActorAvatar } from '../roles/ActorAvatar.js';
import { Dialog } from '../../shared/ui/Dialog.js';
import { isComposingKey } from '../../shared/ui/imeGuard.js';
import { isTopOverlay, pushOverlay, removeOverlay } from '../../shared/ui/overlayStack.js';
import { StudioSelect, type StudioSelectOption } from '../../shared/ui/StudioSelect.js';
import {
  StudioContextMenu,
  useContextMenuTrigger,
  type StudioContextMenuAnchor,
  type StudioContextMenuItem
} from '../../shared/ui/StudioContextMenu.js';
import {
  TaskSpaceApiError,
  notifyTaskSpaceUpdated,
  taskSpaceApi,
  useProjectTaskBoard
} from './api.js';
import { TaskDetailDrawer, TaskShareCard } from './TaskDetailDrawer.js';
import {
  TASK_CATEGORIES,
  TASK_CATEGORY_LABELS,
  TASK_NEEDS_ME_REASON_LABELS,
  type TaskCategory,
  type TaskItemView
} from './types.js';
import './task-space.css';

export interface ProjectTaskSpacePageProps {
  readonly project: string;
  readonly roles: readonly RoleSummary[];
  readonly onOpenChat?: (chatId: string) => void;
  readonly onChatMutated?: () => void;
}

type ViewMode = 'kanban' | 'list';
type NewTaskDispatchMode = 'backlog' | 'manager' | 'role';

function renderPulseBadge(task: TaskItemView) {
  // Session detached takes top priority over archived chat's queuePaused / paused_error pulse.
  if (task.sessionDetached) {
    return (
      <span className="ts-badge ts-badge--detached" title="关联会话已归档，可指派角色继续">
        关联会话已归档
      </span>
    );
  }
  const state = task.pulse?.runState;
  if (state === 'running') {
    return (
      <span className="ts-badge ts-badge--running">
        <span className="ts-pulse-dot" aria-hidden="true" />
        运行中
      </span>
    );
  }
  if (state === 'queued') {
    return <span className="ts-badge ts-badge--attention">排队中</span>;
  }
  if (state === 'waiting_answer') {
    return <span className="ts-badge ts-badge--blocked">待回复</span>;
  }
  if (state === 'paused_error') {
    return <span className="ts-badge ts-badge--attention">已暂停</span>;
  }
  return null;
}

export function ProjectTaskSpacePage({
  project,
  roles,
  onOpenChat,
  onChatMutated
}: ProjectTaskSpacePageProps) {
  const { board, loading, error, reload } = useProjectTaskBoard(project);
  const [viewMode, setViewMode] = useState<ViewMode>('kanban');
  const [isNarrowSidePanel, setIsNarrowSidePanel] = useState<boolean>(() =>
    typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth < 1200 : false
  );
  const [sidePanelOpen, setSidePanelOpen] = useState<boolean>(() =>
    typeof window === 'undefined' || window.innerWidth === 0 ? true : window.innerWidth >= 1200
  );
  const sidePanelToggleRef = useRef<HTMLButtonElement>(null);
  const sidePanelToken = useRef(Symbol('task-space-side-panel')).current;
  const [drawerState, setDrawerState] = useState<{
    readonly taskId: string;
    readonly initialSection: 'details' | 'handoff';
    readonly trigger: HTMLElement | null;
  } | null>(null);
  const [taskContextMenu, setTaskContextMenu] = useState<{
    readonly task: TaskItemView;
    readonly anchor: StudioContextMenuAnchor;
  } | null>(null);
  const openTaskContextMenu = useCallback(
    (task: TaskItemView, anchor: StudioContextMenuAnchor) => {
      setTaskContextMenu({ task, anchor });
    },
    []
  );
  const bindTaskContextMenu = useContextMenuTrigger(openTaskContextMenu);

  // Action feedback
  const [actionBusyTaskId, setActionBusyTaskId] = useState<string | null>(null);
  const [pageNotice, setPageNotice] = useState<{
    readonly kind: 'error' | 'info';
    readonly text: string;
  } | null>(null);

  // Needs-Me inline reply & rework drafts keyed by taskId
  const [replyDraftByTaskId, setReplyDraftByTaskId] = useState<Readonly<Record<string, string>>>({});
  const [reworkOpenTaskId, setReworkOpenTaskId] = useState<string | null>(null);
  const [reworkNoteDraft, setReworkNoteDraft] = useState('');

  // Right blackboard & Manager state
  const [managerSaving, setManagerSaving] = useState(false);
  const [quickDelegateText, setQuickDelegateText] = useState('');
  const [quickDelegating, setQuickDelegating] = useState(false);
  const [blackboardEditing, setBlackboardEditing] = useState(false);
  const [blackboardDraft, setBlackboardDraft] = useState('');
  const [blackboardSaving, setBlackboardSaving] = useState(false);
  const [blackboardError, setBlackboardError] = useState<string | null>(null);
  const [blackboardConflict, setBlackboardConflict] = useState(false);
  const quickDelegateInputRef = useRef<HTMLInputElement>(null);

  // New Task Dialog state
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newCategory, setNewCategory] = useState<TaskCategory>('feature');
  const [newGoal, setNewGoal] = useState('');
  const [newDispatchMode, setNewDispatchMode] = useState<NewTaskDispatchMode>('backlog');
  const [newAssignRoleId, setNewAssignRoleId] = useState('');
  const [creatingTask, setCreatingTask] = useState(false);
  const [createTaskError, setCreateTaskError] = useState<string | null>(null);

  const activeRoles = useMemo(() => roles.filter((role) => !role.archived), [roles]);
  const roleById = useMemo(() => new Map(roles.map((role) => [role.roleId, role])), [roles]);

  const managerRoleOptions = useMemo<readonly StudioSelectOption[]>(
    () => [
      { value: '', label: '未绑定（手动指派）' },
      ...activeRoles.map((role) => ({
        value: role.roleId,
        label: role.name,
        ...(role.description ? { description: role.description } : {})
      }))
    ],
    [activeRoles]
  );

  const assignRoleOptions = useMemo<readonly StudioSelectOption[]>(
    () =>
      activeRoles.map((role) => ({
        value: role.roleId,
        label: role.name,
        ...(role.description ? { description: role.description } : {})
      })),
    [activeRoles]
  );

  useEffect(() => {
    if (!blackboardEditing && board !== null) {
      setBlackboardDraft(board.space.blackboardMarkdown);
    }
  }, [blackboardEditing, board]);

  useEffect(() => {
    setDrawerState(null);
    setBlackboardEditing(false);
    setBlackboardError(null);
    setBlackboardConflict(false);
    setReworkOpenTaskId(null);
    setReworkNoteDraft('');
    setPageNotice(null);
    setReplyDraftByTaskId({});
  }, [project]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncNarrowMode = () => {
      if (window.innerWidth <= 0) return;
      const narrow = window.innerWidth < 1200;
      setIsNarrowSidePanel((prev) => {
        if (!prev && narrow) {
          setSidePanelOpen(false);
        }
        return narrow;
      });
    };
    window.addEventListener('resize', syncNarrowMode);
    return () => window.removeEventListener('resize', syncNarrowMode);
  }, []);

  useEffect(() => {
    if (!isNarrowSidePanel || !sidePanelOpen) return;
    pushOverlay(sidePanelToken);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !isTopOverlay(sidePanelToken)) return;
      if (isComposingKey(event)) return;
      event.preventDefault();
      event.stopPropagation();
      setSidePanelOpen(false);
      sidePanelToggleRef.current?.focus();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      removeOverlay(sidePanelToken);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [isNarrowSidePanel, sidePanelOpen, sidePanelToken]);

  const tasks = board?.tasks ?? [];
  const needsMeTasks = useMemo(
    () => tasks.filter((task) => task.effectiveStatus === 'needs_me'),
    [tasks]
  );
  const backlogTasks = useMemo(
    () => tasks.filter((task) => task.effectiveStatus === 'backlog'),
    [tasks]
  );
  const inProgressTasks = useMemo(
    () => tasks.filter((task) => task.effectiveStatus === 'in_progress'),
    [tasks]
  );
  const doneTasks = useMemo(
    () => tasks.filter((task) => task.effectiveStatus === 'done'),
    [tasks]
  );

  const displayName = board?.space.displayName || projectNameFromPath(project);
  const managerRoleId = board?.space.managerRoleId ?? null;
  const stats = board?.stats ?? { total: 0, backlog: 0, inProgress: 0, needsMe: 0, done: 0 };

  const afterMutation = async (taskId?: string) => {
    notifyTaskSpaceUpdated({
      reason: 'local_mutation',
      projectKey: board?.space.projectKey ?? project,
      ...(taskId !== undefined ? { taskId } : {})
    });
    await reload();
    onChatMutated?.();
  };

  const handleManagerChange = async (nextRoleId: string) => {
    if (board === null || managerSaving) return;
    setManagerSaving(true);
    setPageNotice(null);
    try {
      await taskSpaceApi.updateBoard({
        project,
        managerRoleId: nextRoleId === '' ? null : nextRoleId,
        ...(board.space.revision > 0 ? { expectedRevision: board.space.revision } : {})
      });
      await afterMutation();
    } catch (err) {
      setPageNotice({
        kind: 'error',
        text: `更新默认 Manager 失败：${err instanceof Error ? err.message : String(err)}`
      });
    } finally {
      setManagerSaving(false);
    }
  };

  const handleSaveBlackboard = async () => {
    if (board === null || blackboardSaving) return;
    setBlackboardSaving(true);
    setBlackboardError(null);
    setBlackboardConflict(false);
    try {
      await taskSpaceApi.updateBoard({
        project,
        blackboardMarkdown: blackboardDraft,
        ...(board.space.revision > 0 ? { expectedRevision: board.space.revision } : {})
      });
      setBlackboardEditing(false);
      await afterMutation();
    } catch (err) {
      if (err instanceof TaskSpaceApiError && err.status === 409) {
        setBlackboardConflict(true);
        setBlackboardError('黑板已被其他角色更新（版本冲突），请重新加载后再编辑。');
      } else {
        setBlackboardError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setBlackboardSaving(false);
    }
  };

  const handleQuickDelegate = async () => {
    const trimmed = quickDelegateText.trim();
    if (trimmed === '' || quickDelegating) return;
    setQuickDelegating(true);
    setPageNotice(null);
    try {
      const hasManager = managerRoleId !== null;
      const created = await taskSpaceApi.createTask({
        project,
        title: trimmed.length > 80 ? `${trimmed.slice(0, 77)}…` : trimmed,
        goalSummary: trimmed,
        category: 'feature',
        ...(hasManager ? { dispatchToManager: true } : {})
      });
      setQuickDelegateText('');
      await afterMutation(created.taskId);
      if (!hasManager) {
        setPageNotice({
          kind: 'info',
          text: '已创建至「待规划」；在右侧绑定默认 Manager 后，一句话即可直接交给 Manager 拆卡推进。'
        });
      }
    } catch (err) {
      setPageNotice({
        kind: 'error',
        text: `快捷建卡失败：${err instanceof Error ? err.message : String(err)}`
      });
    } finally {
      setQuickDelegating(false);
    }
  };

  const handleHumanReply = async (task: TaskItemView) => {
    const answer = (replyDraftByTaskId[task.taskId] ?? '').trim();
    if (answer === '' || actionBusyTaskId !== null) return;
    const pending = task.pulse?.pendingQuestion;
    setActionBusyTaskId(task.taskId);
    setPageNotice(null);
    try {
      await taskSpaceApi.handoffTask(task.taskId, {
        kind: 'human_reply',
        note: answer,
        ...(pending !== undefined
          ? { dispatchId: pending.dispatchId, questionId: pending.questionId }
          : {}),
        expectedRevision: task.revision
      });
      setReplyDraftByTaskId((current) => {
        const next = { ...current };
        delete next[task.taskId];
        return next;
      });
      await afterMutation(task.taskId);
    } catch (err) {
      setPageNotice({
        kind: 'error',
        text: `发送批复失败：${err instanceof Error ? err.message : String(err)}`
      });
    } finally {
      setActionBusyTaskId(null);
    }
  };

  const handleReviewVerdict = async (
    task: TaskItemView,
    verdict: 'approve' | 'rework',
    note?: string
  ) => {
    if (actionBusyTaskId !== null) return;
    setActionBusyTaskId(task.taskId);
    setPageNotice(null);
    try {
      await taskSpaceApi.handoffTask(task.taskId, {
        kind: 'review_verdict',
        verdict,
        ...(note !== undefined && note.trim() !== '' ? { note: note.trim() } : {}),
        expectedRevision: task.revision
      });
      if (reworkOpenTaskId === task.taskId) {
        setReworkOpenTaskId(null);
        setReworkNoteDraft('');
      }
      await afterMutation(task.taskId);
    } catch (err) {
      setPageNotice({
        kind: 'error',
        text: `提交验收裁定失败：${err instanceof Error ? err.message : String(err)}`
      });
    } finally {
      setActionBusyTaskId(null);
    }
  };

  const handleAssignManager = async (task: TaskItemView) => {
    if (actionBusyTaskId !== null) return;
    if (managerRoleId === null) {
      setSidePanelOpen(true);
      setPageNotice({
        kind: 'info',
        text: '请先在右侧「项目概况 & 共享黑板」中为该项目绑定默认 Manager 角色，或点击「指派角色」手动选择。'
      });
      return;
    }
    setActionBusyTaskId(task.taskId);
    setPageNotice(null);
    try {
      await taskSpaceApi.handoffTask(task.taskId, {
        kind: 'assign_manager',
        expectedRevision: task.revision
      });
      await afterMutation(task.taskId);
    } catch (err) {
      setPageNotice({
        kind: 'error',
        text: `交给 Manager 失败：${err instanceof Error ? err.message : String(err)}`
      });
    } finally {
      setActionBusyTaskId(null);
    }
  };

  const handleQuickStatusChange = async (
    task: TaskItemView,
    nextStatus: 'backlog' | 'done' | 'in_progress'
  ) => {
    if (actionBusyTaskId !== null) return;
    setActionBusyTaskId(task.taskId);
    setPageNotice(null);
    try {
      await taskSpaceApi.updateTask(task.taskId, {
        status: nextStatus,
        needsMeReason: null,
        expectedRevision: task.revision
      });
      await afterMutation(task.taskId);
    } catch (err) {
      setPageNotice({
        kind: 'error',
        text: `更新状态失败：${err instanceof Error ? err.message : String(err)}`
      });
    } finally {
      setActionBusyTaskId(null);
    }
  };

  const handleArchiveTask = async (task: TaskItemView) => {
    if (actionBusyTaskId !== null) return;
    setActionBusyTaskId(task.taskId);
    setPageNotice(null);
    try {
      await taskSpaceApi.updateTask(task.taskId, {
        archived: true,
        expectedRevision: task.revision
      });
      await afterMutation(task.taskId);
    } catch (err) {
      setPageNotice({
        kind: 'error',
        text: `归档任务失败：${err instanceof Error ? err.message : String(err)}`
      });
    } finally {
      setActionBusyTaskId(null);
    }
  };

  const openNewTaskDialog = () => {
    setNewTitle('');
    setNewCategory('feature');
    setNewGoal('');
    setNewDispatchMode('backlog');
    setNewAssignRoleId('');
    setCreateTaskError(null);
    setNewTaskOpen(true);
  };

  const handleCreateTask = async () => {
    const trimmedTitle = newTitle.trim();
    if (trimmedTitle === '' || creatingTask) return;
    if (newDispatchMode === 'role' && newAssignRoleId === '') {
      setCreateTaskError('请选择要立即指派的角色。');
      return;
    }
    setCreatingTask(true);
    setCreateTaskError(null);
    try {
      const created = await taskSpaceApi.createTask({
        project,
        title: trimmedTitle,
        category: newCategory,
        ...(newGoal.trim() !== '' ? { goalSummary: newGoal.trim() } : {}),
        ...(newDispatchMode === 'manager' && managerRoleId !== null
          ? { dispatchToManager: true }
          : {}),
        ...(newDispatchMode === 'role' && newAssignRoleId !== ''
          ? { assignRoleId: newAssignRoleId }
          : {})
      });
      setNewTaskOpen(false);
      await afterMutation(created.taskId);
    } catch (err) {
      setCreateTaskError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingTask(false);
    }
  };

  const openDrawer = (
    taskId: string,
    initialSection: 'details' | 'handoff',
    trigger: HTMLElement | null
  ) => {
    setDrawerState({ taskId, initialSection, trigger });
  };

  const renderTaskCard = (task: TaskItemView) => {
    const owner = task.ownerRoleId !== null ? roleById.get(task.ownerRoleId) : undefined;
    const summaryText = task.progressSummary.trim() || task.goalSummary.trim();
    const todo = task.pulse?.todoSummary;
    const busy = actionBusyTaskId === task.taskId;
    const canOpenChat = task.activeChatId !== null && !task.sessionDetached;

    return (
      <article
        key={task.taskId}
        className="ts-card"
        data-task-id={task.taskId}
        {...bindTaskContextMenu(task)}
      >
        <div className="ts-card__top">
          <span className={`ts-badge ts-badge--${task.category}`}>
            {TASK_CATEGORY_LABELS[task.category]}
          </span>
          {renderPulseBadge(task)}
        </div>

        <button
          type="button"
          className="ts-card__title-btn"
          title={task.title}
          onClick={(event) => openDrawer(task.taskId, 'details', event.currentTarget)}
        >
          {task.title}
        </button>

        {summaryText !== '' ? (
          <p className="ts-card__summary">{summaryText}</p>
        ) : task.sessionDetached ? (
          <p className="ts-card__summary">关联会话已归档，可指派角色继续</p>
        ) : null}

        {todo !== undefined && todo.total > 0 ? (
          <div className="ts-todo-bar" aria-label={`待办进度 ${todo.completed}/${todo.total}`}>
            <span>
              Todo {todo.completed}/{todo.total}
            </span>
            <span className="ts-todo-bar__track" aria-hidden="true">
              <span
                className="ts-todo-bar__fill"
                style={{ width: `${Math.round((todo.completed / todo.total) * 100)}%` }}
              />
            </span>
          </div>
        ) : null}

        <div className="ts-card__meta">
          {owner !== undefined ? (
            <span className="ts-owner-chip" title={owner.name}>
              <ActorAvatar name={owner.name} avatar={owner.avatar} size={18} />
              <span className="ts-owner-chip__name">{owner.name}</span>
            </span>
          ) : null}
          {task.branch !== null ? (
            <span className="ts-branch-chip" title={task.branch}>
              <GitBranch size={10} aria-hidden="true" />
              {task.branch}
            </span>
          ) : null}
        </div>

        <div className="ts-card__actions">
          {task.effectiveStatus === 'backlog' ? (
            <>
              <button
                type="button"
                className="ts-btn-xs"
                disabled={busy}
                onClick={() => void handleAssignManager(task)}
              >
                <Sparkles size={11} aria-hidden="true" />
                <span>交给 Manager</span>
              </button>
              <button
                type="button"
                className="ts-btn-xs"
                disabled={busy}
                onClick={(event) => openDrawer(task.taskId, 'handoff', event.currentTarget)}
              >
                <UserCheck size={11} aria-hidden="true" />
                <span>指派角色</span>
              </button>
            </>
          ) : null}

          {task.effectiveStatus === 'in_progress' ? (
            <>
              {canOpenChat ? (
                <button
                  type="button"
                  className="ts-btn-xs"
                  onClick={() => onOpenChat?.(task.activeChatId!)}
                >
                  <ExternalLink size={11} aria-hidden="true" />
                  <span>进入对话</span>
                </button>
              ) : null}
              <button
                type="button"
                className="ts-btn-xs"
                disabled={busy}
                onClick={(event) => openDrawer(task.taskId, 'handoff', event.currentTarget)}
              >
                <ArrowRightLeft size={11} aria-hidden="true" />
                <span>转交</span>
              </button>
              <button
                type="button"
                className="ts-btn-xs ts-btn-xs--complete"
                disabled={busy}
                onClick={() => void handleQuickStatusChange(task, 'done')}
              >
                <Check size={11} aria-hidden="true" />
                <span>完成</span>
              </button>
            </>
          ) : null}

          {task.effectiveStatus === 'done' ? (
            <>
              <button
                type="button"
                className="ts-btn-xs"
                onClick={(event) => openDrawer(task.taskId, 'details', event.currentTarget)}
              >
                <span>查看详情</span>
              </button>
              <button
                type="button"
                className="ts-btn-xs"
                disabled={busy}
                onClick={() => void handleQuickStatusChange(task, 'in_progress')}
              >
                <RotateCcw size={11} aria-hidden="true" />
                <span>重新打开</span>
              </button>
            </>
          ) : null}
        </div>
      </article>
    );
  };

  const renderListGroup = (
    title: string,
    groupTasks: readonly TaskItemView[],
    emptyLabel: string
  ) => (
    <section className="ts-list-group" aria-label={title}>
      <div className="ts-list-group__head">
        <h3 className="ts-column__title">{title}</h3>
        <span className="ts-column__count">{groupTasks.length}</span>
      </div>
      {groupTasks.length === 0 ? (
        <div className="ts-list-row">
          <span className="ts-blackboard-empty">{emptyLabel}</span>
        </div>
      ) : (
        groupTasks.map((task) => {
          const owner = task.ownerRoleId !== null ? roleById.get(task.ownerRoleId) : undefined;
          const canOpenChat = task.activeChatId !== null && !task.sessionDetached;
          return (
            <div
              key={task.taskId}
              className="ts-list-row"
              data-task-id={task.taskId}
              {...bindTaskContextMenu(task)}
            >
              <div className="ts-list-row__main">
                <span className={`ts-badge ts-badge--${task.category}`}>
                  {TASK_CATEGORY_LABELS[task.category]}
                </span>
                <button
                  type="button"
                  className="ts-card__title-btn"
                  title={task.title}
                  onClick={(event) => openDrawer(task.taskId, 'details', event.currentTarget)}
                >
                  {task.title}
                </button>
                {renderPulseBadge(task)}
              </div>
              <div className="ts-list-row__meta">
                {owner !== undefined ? (
                  <span className="ts-owner-chip">
                    <ActorAvatar name={owner.name} avatar={owner.avatar} size={18} />
                    <span className="ts-owner-chip__name">{owner.name}</span>
                  </span>
                ) : null}
                {task.branch !== null ? (
                  <span className="ts-branch-chip">
                    <GitBranch size={10} aria-hidden="true" />
                    {task.branch}
                  </span>
                ) : null}
                {canOpenChat ? (
                  <button
                    type="button"
                    className="ts-btn-xs"
                    onClick={() => onOpenChat?.(task.activeChatId!)}
                  >
                    进入对话
                  </button>
                ) : null}
                <button
                  type="button"
                  className="ts-btn-xs"
                  onClick={(event) => openDrawer(task.taskId, 'handoff', event.currentTarget)}
                >
                  转交
                </button>
              </div>
            </div>
          );
        })
      )}
    </section>
  );

  return (
    <div className="ts-page" data-task-space-page={project}>
      <header className="ts-header">
        <div className="ts-header__identity">
          <div className="ts-header__title-row">
            <h1 className="ts-header__title" title={project}>
              {displayName}
            </h1>
            {board?.currentBranch ? (
              <span className="ts-header__branch" title={board.currentBranch}>
                <GitBranch size={11} aria-hidden="true" />
                <span>{board.currentBranch}</span>
              </span>
            ) : null}
          </div>
          <div className="ts-header__stats" aria-label="项目任务统计">
            <span className="ts-header__stat">
              总计 <strong>{stats.total}</strong>
            </span>
            <span className="ts-header__stat ts-header__stat--running">
              推进中 <strong>{stats.inProgress}</strong>
            </span>
            <span className="ts-header__stat ts-header__stat--needs-me">
              待处理 <strong>{stats.needsMe}</strong>
            </span>
            <span className="ts-header__stat">
              已完成 <strong>{stats.done}</strong>
            </span>
          </div>
        </div>

        <div className="ts-header__controls">
          <div className="ts-segmented" role="group" aria-label="任务视图模式">
            <button
              type="button"
              className={`ts-segmented__btn${viewMode === 'kanban' ? ' is-active' : ''}`}
              aria-pressed={viewMode === 'kanban'}
              onClick={() => setViewMode('kanban')}
            >
              <Kanban size={13} aria-hidden="true" />
              <span>看板</span>
            </button>
            <button
              type="button"
              className={`ts-segmented__btn${viewMode === 'list' ? ' is-active' : ''}`}
              aria-pressed={viewMode === 'list'}
              onClick={() => setViewMode('list')}
            >
              <List size={13} aria-hidden="true" />
              <span>列表</span>
            </button>
          </div>

          <button
            ref={sidePanelToggleRef}
            type="button"
            className="quiet-button"
            aria-expanded={sidePanelOpen}
            aria-label={sidePanelOpen ? '收起共享黑板' : '展开共享黑板'}
            onClick={() => setSidePanelOpen((prev) => !prev)}
          >
            {sidePanelOpen ? (
              <PanelRightClose size={14} aria-hidden="true" />
            ) : (
              <PanelRightOpen size={14} aria-hidden="true" />
            )}
            <span>共享黑板</span>
          </button>

          <button
            type="button"
            className="primary-button"
            onClick={openNewTaskDialog}
          >
            <Plus size={14} aria-hidden="true" />
            <span>新建任务</span>
          </button>
        </div>
      </header>

      <div className="ts-body">
        <div className="ts-main">
          {pageNotice !== null ? (
            <div
              className={`ts-inline-notice${
                pageNotice.kind === 'error'
                  ? ' ts-inline-notice--error'
                  : ' ts-inline-notice--info'
              }`}
              role={pageNotice.kind === 'error' ? 'alert' : 'status'}
            >
              <span>{pageNotice.text}</span>
              <button
                type="button"
                className="ts-btn-xs"
                onClick={() => setPageNotice(null)}
              >
                知道了
              </button>
            </div>
          ) : null}

          {loading && board === null ? (
            <div className="ts-state-box" role="status">
              <strong>正在加载任务空间…</strong>
              <p>正在同步项目任务、执行脉冲与共享黑板。</p>
            </div>
          ) : error !== null && board === null ? (
            <div className="ts-state-box" role="alert">
              <strong>加载项目任务空间失败</strong>
              <p>{error}</p>
              <button type="button" className="quiet-button" onClick={() => void reload()}>
                重试
              </button>
            </div>
          ) : (
            <>
              {needsMeTasks.length > 0 ? (
                <section className="ts-needs-me" aria-label="需要我处理">
                  <div className="ts-needs-me__head">
                    <h2 className="ts-needs-me__title">
                      <AlertCircle size={15} aria-hidden="true" />
                      <span>需要我处理</span>
                      <span className="ts-needs-me__count">{needsMeTasks.length}</span>
                    </h2>
                  </div>

                  <div className="ts-needs-me__list">
                    {needsMeTasks.map((task) => {
                      const reason = task.effectiveNeedsMeReason ?? 'manual';
                      const owner =
                        task.ownerRoleId !== null ? roleById.get(task.ownerRoleId) : undefined;
                      const pending = task.pulse?.pendingQuestion;
                      const busy = actionBusyTaskId === task.taskId;
                      const replyValue = replyDraftByTaskId[task.taskId] ?? '';
                      const isReworkOpen = reworkOpenTaskId === task.taskId;
                      const canOpenChat = task.activeChatId !== null && !task.sessionDetached;

                      return (
                        <article
                          key={task.taskId}
                          className="ts-needs-me-card"
                          data-needs-me-task-id={task.taskId}
                          {...bindTaskContextMenu(task)}
                        >
                          <div className="ts-needs-me-card__top">
                            <div className="ts-needs-me-card__meta">
                              <span className="ts-badge ts-badge--blocked">
                                {TASK_NEEDS_ME_REASON_LABELS[reason]}
                              </span>
                              <button
                                type="button"
                                className="ts-needs-me-card__title"
                                onClick={(event) =>
                                  openDrawer(task.taskId, 'details', event.currentTarget)
                                }
                              >
                                {task.title}
                              </button>
                              {owner !== undefined ? (
                                <span className="ts-owner-chip">
                                  <ActorAvatar name={owner.name} avatar={owner.avatar} size={18} />
                                  <span className="ts-owner-chip__name">{owner.name}</span>
                                </span>
                              ) : null}
                            </div>

                            <div className="ts-needs-me-card__actions">
                              {canOpenChat ? (
                                <button
                                  type="button"
                                  className="ts-btn-xs"
                                  onClick={() => onOpenChat?.(task.activeChatId!)}
                                >
                                  <ExternalLink size={11} aria-hidden="true" />
                                  <span>进入对话</span>
                                </button>
                              ) : null}
                              <button
                                type="button"
                                className="ts-btn-xs"
                                disabled={busy}
                                onClick={(event) =>
                                  openDrawer(task.taskId, 'handoff', event.currentTarget)
                                }
                              >
                                <ArrowRightLeft size={11} aria-hidden="true" />
                                <span>转交角色</span>
                              </button>
                            </div>
                          </div>

                          {task.sessionDetached ? (
                            <div className="ts-inline-notice ts-inline-notice--info" role="status">
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                                <Info size={13} aria-hidden="true" />
                                关联会话已归档，可指派角色继续
                              </span>
                            </div>
                          ) : null}

                          {pending !== undefined ? (
                            <>
                              <p className="ts-needs-me-card__prompt">{pending.prompt}</p>
                              {pending.options !== undefined && pending.options.length > 0 ? (
                                <div className="ts-needs-me-card__options" role="group" aria-label="建议选项">
                                  {pending.options.map((option) => (
                                    <button
                                      key={option}
                                      type="button"
                                      className="ts-needs-me-card__option"
                                      onClick={() =>
                                        setReplyDraftByTaskId((current) => ({
                                          ...current,
                                          [task.taskId]: option
                                        }))
                                      }
                                    >
                                      {option}
                                    </button>
                                  ))}
                                </div>
                              ) : null}
                              <div className="ts-needs-me-card__reply-row">
                                <input
                                  type="text"
                                  name={`reply-${task.taskId}`}
                                  autoComplete="off"
                                  className="ts-input ts-needs-me-card__reply-input"
                                  aria-label={`批复任务 ${task.title}`}
                                  placeholder="输入你的拍板意见或指令，按 Enter 发送…"
                                  value={replyValue}
                                  disabled={busy}
                                  onChange={(event) =>
                                    setReplyDraftByTaskId((current) => ({
                                      ...current,
                                      [task.taskId]: event.target.value
                                    }))
                                  }
                                  onKeyDown={(event) => {
                                    if (isComposingKey(event)) return;
                                    if (event.key === 'Enter') {
                                      event.preventDefault();
                                      void handleHumanReply(task);
                                    }
                                  }}
                                />
                                <button
                                  type="button"
                                  className="ts-btn-xs ts-btn-xs--primary"
                                  disabled={busy || replyValue.trim() === ''}
                                  onClick={() => void handleHumanReply(task)}
                                >
                                  <Send size={11} aria-hidden="true" />
                                  <span>{busy ? '发送中…' : '发送批复'}</span>
                                </button>
                              </div>
                            </>
                          ) : (() => {
                            const hasDeliverableTarget =
                              (!task.sessionDetached && task.activeChatId !== null) ||
                              task.ownerRoleId !== null;
                            const isReview = reason === 'review';
                            const summaryNotice =
                              task.progressSummary.trim() ||
                              (task.pulse?.runState === 'paused_error' && !task.sessionDetached
                                ? '关联执行已暂停，可发送补充指令唤醒继续，或转交其他角色。'
                                : '');
                            return (
                              <>
                                {summaryNotice !== '' ? (
                                  <p className="ts-needs-me-card__prompt">{summaryNotice}</p>
                                ) : null}
                                <div className="ts-needs-me-card__actions">
                                  <button
                                    type="button"
                                    className="ts-btn-xs ts-btn-xs--complete"
                                    disabled={busy}
                                    onClick={() => void handleReviewVerdict(task, 'approve')}
                                  >
                                    <CheckCircle2 size={12} aria-hidden="true" />
                                    <span>通过完成</span>
                                  </button>
                                  {hasDeliverableTarget ? (
                                    <button
                                      type="button"
                                      className="ts-btn-xs ts-btn-xs--danger"
                                      disabled={busy}
                                      onClick={() => {
                                        setReworkOpenTaskId(isReworkOpen ? null : task.taskId);
                                        setReworkNoteDraft('');
                                      }}
                                    >
                                      <span>
                                        {isReview
                                          ? isReworkOpen
                                            ? '取消打回'
                                            : '打回修改'
                                          : isReworkOpen
                                            ? '取消补充'
                                            : '补充指令继续'}
                                      </span>
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      className="ts-btn-xs"
                                      disabled={busy}
                                      onClick={() => void handleQuickStatusChange(task, 'in_progress')}
                                    >
                                      <span>继续推进</span>
                                    </button>
                                  )}
                                </div>
                                {hasDeliverableTarget && isReworkOpen ? (
                                  <div className="ts-needs-me-card__reply-row">
                                    <input
                                      type="text"
                                      name={`rework-${task.taskId}`}
                                      autoComplete="off"
                                      className="ts-input ts-needs-me-card__reply-input"
                                      aria-label={
                                        isReview
                                          ? `打回说明 ${task.title}`
                                          : `补充指令 ${task.title}`
                                      }
                                      placeholder={
                                        isReview
                                          ? '说明需要补充修改的具体点…'
                                          : '输入补充指示或修复要求以唤醒并继续推进…'
                                      }
                                      value={reworkNoteDraft}
                                      disabled={busy}
                                      onChange={(event) => setReworkNoteDraft(event.target.value)}
                                      onKeyDown={(event) => {
                                        if (isComposingKey(event)) return;
                                        if (event.key === 'Enter') {
                                          event.preventDefault();
                                          void handleReviewVerdict(task, 'rework', reworkNoteDraft);
                                        }
                                      }}
                                    />
                                    <button
                                      type="button"
                                      className="ts-btn-xs ts-btn-xs--danger"
                                      disabled={busy || reworkNoteDraft.trim() === ''}
                                      onClick={() =>
                                        void handleReviewVerdict(task, 'rework', reworkNoteDraft)
                                      }
                                    >
                                      {isReview ? '确认打回' : '发送并继续'}
                                    </button>
                                  </div>
                                ) : null}
                              </>
                            );
                          })()}
                        </article>
                      );
                    })}
                  </div>
                </section>
              ) : null}

              {tasks.length === 0 ? (
                <div className="ts-state-box">
                  <strong>当前项目还没有任务卡</strong>
                  <p>
                    日常闲聊不会自动生成任务。需要统筹复杂事项时，可点击右上角「新建任务」，或在右侧绑定默认 Manager 后一句话交给它拆卡推进。
                  </p>
                  <button type="button" className="quiet-button" onClick={openNewTaskDialog}>
                    <Plus size={14} aria-hidden="true" />
                    <span>创建第一张任务卡</span>
                  </button>
                </div>
              ) : viewMode === 'kanban' ? (
                <div className="ts-kanban" aria-label="三态任务看板">
                  <section className="ts-column" aria-label="待规划">
                    <div className="ts-column__head">
                      <h2 className="ts-column__title">
                        <span>待规划</span>
                      </h2>
                      <span className="ts-column__count">{backlogTasks.length}</span>
                    </div>
                    <div className="ts-column__list">
                      {backlogTasks.length === 0 ? (
                        <p className="ts-column__empty">暂无待规划任务</p>
                      ) : (
                        backlogTasks.map(renderTaskCard)
                      )}
                    </div>
                  </section>

                  <section className="ts-column" aria-label="运行与推进中">
                    <div className="ts-column__head">
                      <h2 className="ts-column__title">
                        <CircleDot size={13} aria-hidden="true" />
                        <span>运行·推进中</span>
                      </h2>
                      <span className="ts-column__count">{inProgressTasks.length}</span>
                    </div>
                    <div className="ts-column__list">
                      {inProgressTasks.length === 0 ? (
                        <p className="ts-column__empty">暂无进行中任务</p>
                      ) : (
                        inProgressTasks.map(renderTaskCard)
                      )}
                    </div>
                  </section>

                  <section className="ts-column" aria-label="已完成">
                    <div className="ts-column__head">
                      <h2 className="ts-column__title">
                        <CheckCircle2 size={13} aria-hidden="true" />
                        <span>已完成</span>
                      </h2>
                      <span className="ts-column__count">{doneTasks.length}</span>
                    </div>
                    <div className="ts-column__list">
                      {doneTasks.length === 0 ? (
                        <p className="ts-column__empty">暂无已完成任务</p>
                      ) : (
                        doneTasks.map(renderTaskCard)
                      )}
                    </div>
                  </section>
                </div>
              ) : (
                <div className="ts-list-groups" aria-label="任务列表视图">
                  {renderListGroup('待规划', backlogTasks, '暂无待规划任务')}
                  {renderListGroup('运行·推进中', inProgressTasks, '暂无进行中任务')}
                  {renderListGroup('已完成', doneTasks, '暂无已完成任务')}
                </div>
              )}
            </>
          )}
        </div>

        {sidePanelOpen ? (
          <>
            <div
              className="ts-side-panel__backdrop"
              aria-hidden="true"
              onClick={() => {
                setSidePanelOpen(false);
                if (isNarrowSidePanel) {
                  sidePanelToggleRef.current?.focus();
                }
              }}
            />
            <aside className="ts-side-panel" aria-label="项目概况与共享黑板">
              <div className="ts-side-section">
                <div className="ts-side-section__head">
                  <h2 className="ts-side-section__title">默认 Manager</h2>
                  <button
                    type="button"
                    className="ts-btn-xs"
                    aria-label="收起侧板"
                    onClick={() => {
                      setSidePanelOpen(false);
                      if (isNarrowSidePanel) {
                        sidePanelToggleRef.current?.focus();
                      }
                    }}
                  >
                    收起
                  </button>
                </div>
                <StudioSelect
                  ariaLabel="项目默认 Manager 角色"
                  size="sm"
                  options={managerRoleOptions}
                  value={managerRoleId ?? ''}
                  disabled={managerSaving || board === null}
                  onChange={(value) => void handleManagerChange(value)}
                  placeholder="未绑定（手动指派）"
                />
                <div className="ts-field" style={{ marginTop: 4 }}>
                  <label className="ts-field__label" htmlFor="ts-quick-delegate">
                    一句话交给 Manager 拆卡推进
                  </label>
                  <div className="ts-share-search">
                    <input
                      ref={quickDelegateInputRef}
                      id="ts-quick-delegate"
                      type="text"
                      name="quickDelegate"
                      autoComplete="off"
                      className="ts-input"
                      placeholder="例如：补齐登录页异常兜底与单测…"
                      value={quickDelegateText}
                      disabled={quickDelegating}
                      onChange={(event) => setQuickDelegateText(event.target.value)}
                      onKeyDown={(event) => {
                        if (isComposingKey(event)) return;
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          void handleQuickDelegate();
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="ts-btn-xs ts-btn-xs--primary"
                      disabled={quickDelegating || quickDelegateText.trim() === ''}
                      onClick={() => void handleQuickDelegate()}
                    >
                      <Send size={11} aria-hidden="true" />
                      <span>{quickDelegating ? '提交中…' : '派发'}</span>
                    </button>
                  </div>
                </div>
              </div>

              <div className="ts-side-section">
                <div className="ts-side-section__head">
                  <h2 className="ts-side-section__title">
                    <BookOpen size={13} aria-hidden="true" />
                    <span>项目共享黑板</span>
                  </h2>
                  {blackboardEditing ? (
                    <div className="ts-pill-group">
                      <button
                        type="button"
                        className="ts-btn-xs"
                        disabled={blackboardSaving}
                        onClick={() => {
                          setBlackboardEditing(false);
                          setBlackboardDraft(board?.space.blackboardMarkdown ?? '');
                          setBlackboardError(null);
                          setBlackboardConflict(false);
                        }}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="ts-btn-xs ts-btn-xs--primary"
                        disabled={blackboardSaving}
                        onClick={() => void handleSaveBlackboard()}
                      >
                        {blackboardSaving ? '保存中…' : '保存黑板'}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="ts-btn-xs"
                      onClick={() => {
                        setBlackboardDraft(board?.space.blackboardMarkdown ?? '');
                        setBlackboardError(null);
                        setBlackboardConflict(false);
                        setBlackboardEditing(true);
                      }}
                    >
                      编辑
                    </button>
                  )}
                </div>

                {blackboardError !== null ? (
                  <div className="ts-inline-notice ts-inline-notice--error" role="alert">
                    <span>{blackboardError}</span>
                    {blackboardConflict ? (
                      <button
                        type="button"
                        className="ts-btn-xs"
                        onClick={() => {
                          setBlackboardEditing(false);
                          setBlackboardError(null);
                          setBlackboardConflict(false);
                          void reload();
                        }}
                      >
                        重新加载
                      </button>
                    ) : null}
                  </div>
                ) : null}

                {blackboardEditing ? (
                  <textarea
                    name="blackboardMarkdown"
                    aria-label="项目共享黑板内容"
                    className="ts-textarea"
                    rows={8}
                    placeholder="记录项目全局共识、接口约定、禁止改动项或阶段目标（支持 Markdown）…"
                    value={blackboardDraft}
                    onChange={(event) => setBlackboardDraft(event.target.value)}
                  />
                ) : board?.space.blackboardMarkdown.trim() ? (
                  <div className="ts-blackboard-preview">
                    <ChatMarkdown source={board.space.blackboardMarkdown} />
                  </div>
                ) : (
                  <p className="ts-blackboard-empty">
                    黑板为空。点击「编辑」写入项目全局约定，或在任意对话中点击「分享」将关键决策钉入此处。
                  </p>
                )}
              </div>

              <div className="ts-side-section">
                <div className="ts-side-section__head">
                  <h2 className="ts-side-section__title">
                    钉入黑板的共享上下文（{board?.blackboardShares.length ?? 0}）
                  </h2>
                </div>
                {board === null || board.blackboardShares.length === 0 ? (
                  <p className="ts-blackboard-empty">暂无钉入的对话上下文。</p>
                ) : (
                  board.blackboardShares.map((share) => (
                    <TaskShareCard
                      key={share.shareId}
                      share={share}
                      onRevoked={() => {
                        void reload();
                      }}
                    />
                  ))
                )}
              </div>
            </aside>
          </>
        ) : null}
      </div>

      {drawerState !== null ? (
        <TaskDetailDrawer
          taskId={drawerState.taskId}
          roles={roles}
          initialSection={drawerState.initialSection}
          returnFocusTo={drawerState.trigger}
          onClose={() => setDrawerState(null)}
          onOpenChat={onOpenChat}
          onTaskUpdated={() => {
            void reload();
            onChatMutated?.();
          }}
        />
      ) : null}

      {newTaskOpen ? (
        <Dialog
          title="新建任务"
          description="任务卡只用于统筹需要多步跟进或跨角色协作的工作；普通聊天无需建卡。"
          busy={creatingTask}
          onClose={() => {
            if (!creatingTask) setNewTaskOpen(false);
          }}
          footer={
            <>
              <button
                type="button"
                className="quiet-button"
                disabled={creatingTask}
                onClick={() => setNewTaskOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="primary-button"
                disabled={creatingTask || newTitle.trim() === ''}
                onClick={() => void handleCreateTask()}
              >
                {creatingTask ? '创建中…' : '创建任务'}
              </button>
            </>
          }
        >
          <div className="ts-share-modal__body">
            <div className="ts-field">
              <label className="ts-field__label" htmlFor="ts-new-task-title">
                任务标题
              </label>
              <input
                id="ts-new-task-title"
                type="text"
                name="newTaskTitle"
                autoComplete="off"
                className="ts-input"
                placeholder="例如：为订单导出接口补充并发限流与单测"
                value={newTitle}
                maxLength={160}
                onChange={(event) => setNewTitle(event.target.value)}
                onKeyDown={(event) => {
                  if (isComposingKey(event)) return;
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    void handleCreateTask();
                  }
                }}
              />
            </div>

            <div className="ts-field">
              <span className="ts-field__label">任务分类</span>
              <div className="ts-pill-group" role="group" aria-label="任务分类">
                {TASK_CATEGORIES.map((category) => (
                  <button
                    key={category}
                    type="button"
                    className={`ts-pill-choice${newCategory === category ? ' is-selected' : ''}`}
                    aria-pressed={newCategory === category}
                    onClick={() => setNewCategory(category)}
                  >
                    {TASK_CATEGORY_LABELS[category]}
                  </button>
                ))}
              </div>
            </div>

            <div className="ts-field">
              <label className="ts-field__label" htmlFor="ts-new-task-goal">
                目标与验收说明（可选）
              </label>
              <textarea
                id="ts-new-task-goal"
                name="newTaskGoal"
                className="ts-textarea"
                placeholder="简述目标、背景或预期完成标准…"
                value={newGoal}
                onChange={(event) => setNewGoal(event.target.value)}
              />
            </div>

            <div className="ts-field">
              <span className="ts-field__label">启动方式</span>
              <div className="ts-pill-group" role="group" aria-label="启动方式">
                <button
                  type="button"
                  className={`ts-pill-choice${newDispatchMode === 'backlog' ? ' is-selected' : ''}`}
                  aria-pressed={newDispatchMode === 'backlog'}
                  onClick={() => setNewDispatchMode('backlog')}
                >
                  暂存待规划
                </button>
                <button
                  type="button"
                  className={`ts-pill-choice${newDispatchMode === 'manager' ? ' is-selected' : ''}`}
                  aria-pressed={newDispatchMode === 'manager'}
                  disabled={managerRoleId === null}
                  title={managerRoleId === null ? '请先在右侧绑定默认 Manager' : undefined}
                  onClick={() => setNewDispatchMode('manager')}
                >
                  立即交给 Manager
                </button>
                <button
                  type="button"
                  className={`ts-pill-choice${newDispatchMode === 'role' ? ' is-selected' : ''}`}
                  aria-pressed={newDispatchMode === 'role'}
                  onClick={() => setNewDispatchMode('role')}
                >
                  立即指派角色
                </button>
              </div>
              {newDispatchMode === 'role' ? (
                <StudioSelect
                  ariaLabel="选择立即指派的角色"
                  size="sm"
                  options={assignRoleOptions}
                  value={newAssignRoleId}
                  onChange={setNewAssignRoleId}
                  placeholder="选择执行角色…"
                  emptyMessage="暂无可用角色"
                />
              ) : null}
            </div>

            {createTaskError !== null ? (
              <p className="form-error" role="alert">
                {createTaskError}
              </p>
            ) : null}
          </div>
        </Dialog>
      ) : null}

      <StudioContextMenu
        open={taskContextMenu !== null}
        anchor={taskContextMenu?.anchor ?? null}
        ariaLabel={
          taskContextMenu !== null ? `${taskContextMenu.task.title} 的任务操作` : '任务操作'
        }
        items={
          taskContextMenu === null
            ? []
            : (() => {
                const task = taskContextMenu.task;
                const busy = actionBusyTaskId === task.taskId;
                const canOpenChat = task.activeChatId !== null && !task.sessionDetached;
                const triggerEl = taskContextMenu.anchor.returnFocusEl ?? null;
                const items: StudioContextMenuItem[] = [];
                if (canOpenChat && onOpenChat !== undefined) {
                  items.push({
                    key: 'open-task-chat',
                    label: '打开关联对话',
                    icon: <ExternalLink size={13} />,
                    onSelect: () => onOpenChat(task.activeChatId!)
                  });
                }
                items.push({
                  key: 'open-task-details',
                  label: '查看任务详情',
                  icon: <FileText size={13} />,
                  onSelect: () => openDrawer(task.taskId, 'details', triggerEl)
                });
                items.push({
                  key: 'handoff-task',
                  label: '转交其他角色…',
                  icon: <ArrowRightLeft size={13} />,
                  disabled: busy,
                  onSelect: () => openDrawer(task.taskId, 'handoff', triggerEl)
                });
                items.push({
                  key: 'move-backlog',
                  label: '移至待规划',
                  icon: <RotateCcw size={13} />,
                  dividerBefore: true,
                  disabled: busy || task.effectiveStatus === 'backlog',
                  onSelect: () => void handleQuickStatusChange(task, 'backlog')
                });
                items.push({
                  key: 'move-in-progress',
                  label: '移至推进中',
                  icon: <CircleDot size={13} />,
                  disabled: busy || task.effectiveStatus === 'in_progress',
                  onSelect: () => void handleQuickStatusChange(task, 'in_progress')
                });
                items.push({
                  key: 'move-done',
                  label: '移至已完成',
                  icon: <Check size={13} />,
                  disabled: busy || task.effectiveStatus === 'done',
                  onSelect: () => void handleQuickStatusChange(task, 'done')
                });
                items.push({
                  key: 'archive-task',
                  label: '归档任务',
                  icon: <Archive size={13} />,
                  danger: true,
                  dividerBefore: true,
                  disabled: busy,
                  onSelect: () => void handleArchiveTask(task)
                });
                return items;
              })()
        }
        onClose={() => setTaskContextMenu(null)}
      />
    </div>
  );
}
