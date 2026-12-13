import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Archive,
  ArrowRightLeft,
  BookOpen,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  GitBranch,
  History,
  Info,
  Search,
  ShieldOff,
  X
} from 'lucide-react';

import type { RoleSummary } from '../chat/types.js';
import { ChatMarkdown } from '../chat/ChatMarkdown.js';
import { isComposingKey } from '../../shared/ui/imeGuard.js';
import { isTopOverlay, pushOverlay, removeOverlay } from '../../shared/ui/overlayStack.js';
import { StudioSelect, type StudioSelectOption } from '../../shared/ui/StudioSelect.js';
import {
  TaskSpaceApiError,
  notifyTaskSpaceUpdated,
  subscribeTaskSpaceUpdated,
  taskSpaceApi
} from './api.js';
import {
  TASK_CATEGORIES,
  TASK_CATEGORY_LABELS,
  TASK_HANDOFF_KIND_LABELS,
  TASK_NEEDS_ME_REASONS,
  TASK_NEEDS_ME_REASON_LABELS,
  TASK_STATUSES,
  TASK_STATUS_LABELS,
  type TaskCategory,
  type TaskConversationTurn,
  type TaskDetailView,
  type TaskNeedsMeReason,
  type TaskShare,
  type TaskSharedTurnHit,
  type TaskStatus
} from './types.js';
import './task-space.css';

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  }).format(date);
}

function formatShareSnippet(raw: string): string {
  return raw
    .replace(/^User:\s*/, '用户：')
    .replace(/^Assistant:\s*/, '助手：');
}

function getDrawerFocusableElements(root: HTMLElement): HTMLElement[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])'
    )
  );
}

export interface TaskShareCardProps {
  readonly share: TaskShare;
  readonly onRevoked?: (updated: TaskShare) => void;
}

export function TaskShareCard({ share, onRevoked }: TaskShareCardProps) {
  const [turnsExpanded, setTurnsExpanded] = useState(false);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [hits, setHits] = useState<readonly TaskSharedTurnHit[] | null>(null);
  const [expandedWindowTurn, setExpandedWindowTurn] = useState<number | null>(null);
  const [windowTurns, setWindowTurns] = useState<readonly TaskConversationTurn[]>([]);
  const [windowLoading, setWindowLoading] = useState(false);
  const [windowError, setWindowError] = useState<string | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const searchReqIdRef = useRef(0);
  const windowReqIdRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isRevoked = share.revokedAt !== null;
  const canSearch = share.searchable && !isRevoked;

  const runSearch = async () => {
    const trimmed = query.trim();
    if (trimmed === '' || !canSearch) return;
    const reqId = ++searchReqIdRef.current;
    windowReqIdRef.current += 1;
    setSearching(true);
    setSearchError(null);
    setExpandedWindowTurn(null);
    setWindowTurns([]);
    setWindowError(null);
    setWindowLoading(false);
    try {
      const result = await taskSpaceApi.searchShare(share.shareId, trimmed, 10);
      if (!mountedRef.current || reqId !== searchReqIdRef.current) return;
      setHits(result.hits);
    } catch (err) {
      if (!mountedRef.current || reqId !== searchReqIdRef.current) return;
      setSearchError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && reqId === searchReqIdRef.current) {
        setSearching(false);
      }
    }
  };

  const toggleTurnWindow = async (turnIndex: number) => {
    if (expandedWindowTurn === turnIndex) {
      windowReqIdRef.current += 1;
      setExpandedWindowTurn(null);
      setWindowTurns([]);
      setWindowError(null);
      setWindowLoading(false);
      return;
    }
    const reqId = ++windowReqIdRef.current;
    setExpandedWindowTurn(turnIndex);
    setWindowLoading(true);
    setWindowError(null);
    try {
      const result = await taskSpaceApi.readShareTurns(share.shareId, turnIndex, 1);
      if (!mountedRef.current || reqId !== windowReqIdRef.current) return;
      setWindowTurns(result.turns);
    } catch (err) {
      if (!mountedRef.current || reqId !== windowReqIdRef.current) return;
      setWindowError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && reqId === windowReqIdRef.current) {
        setWindowLoading(false);
      }
    }
  };

  const handleRevoke = async () => {
    if (revoking || isRevoked) return;
    setRevoking(true);
    setRevokeError(null);
    try {
      const updated = await taskSpaceApi.revokeShare(share.shareId);
      if (!mountedRef.current) return;
      searchReqIdRef.current += 1;
      windowReqIdRef.current += 1;
      setHits(null);
      setExpandedWindowTurn(null);
      setWindowTurns([]);
      onRevoked?.(updated);
      notifyTaskSpaceUpdated({
        reason: 'local_mutation',
        ...(updated.projectKey !== null ? { projectKey: updated.projectKey } : {}),
        ...(updated.taskId !== null ? { taskId: updated.taskId } : {})
      });
    } catch (err) {
      if (!mountedRef.current) return;
      setRevokeError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) {
        setRevoking(false);
      }
    }
  };

  return (
    <article className="ts-share-card" data-share-id={share.shareId}>
      <div className="ts-share-card__head">
        <div>
          <div className="ts-share-card__title">{share.title || share.sourceTitle || '共享上下文'}</div>
          <div className="ts-share-card__sub">
            来源：{share.sourceTitle || share.sourceChatId} · {share.snapshotTurnCount} 轮 ·{' '}
            {formatTimestamp(share.createdAt)}
          </div>
        </div>
        <div className="ts-pill-group">
          <span className="ts-badge">
            {share.mode === 'selected_turns' ? '勾选原话' : '总结 + 回搜'}
          </span>
          {isRevoked ? (
            <span className="ts-badge ts-badge--detached">已吊销检索权</span>
          ) : share.searchable ? (
            <span className="ts-badge ts-badge--complete">可按需回搜</span>
          ) : null}
        </div>
      </div>

      {share.summaryMarkdown.trim() !== '' ? (
        <div className="ts-share-card__summary">
          <ChatMarkdown source={share.summaryMarkdown} />
        </div>
      ) : null}

      {share.selectedTurns.length > 0 ? (
        <div>
          <button
            type="button"
            className="ts-btn-xs"
            aria-expanded={turnsExpanded}
            onClick={() => setTurnsExpanded((prev) => !prev)}
          >
            {turnsExpanded ? <ChevronUp size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}
            <span>
              {turnsExpanded ? '收起已选原话' : `展开已选原话（${share.selectedTurns.length} 轮）`}
            </span>
          </button>
          {turnsExpanded ? (
            <div className="ts-turn-window" style={{ marginTop: 8 }}>
              {share.selectedTurns.map((turn) => (
                <div key={turn.turnIndex} className="ts-turn-bubble">
                  <div className="ts-share-card__sub">第 {turn.turnIndex} 轮</div>
                  <p className="ts-turn-bubble__line">
                    <strong>用户：</strong>
                    {turn.userText}
                  </p>
                  <p className="ts-turn-bubble__line">
                    <strong>助手：</strong>
                    {turn.assistantText}
                  </p>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {canSearch ? (
        <>
          <div className="ts-share-search">
            <input
              type="search"
              name={`shareSearch-${share.shareId}`}
              autoComplete="off"
              className="ts-input"
              aria-label={`检索共享对话 ${share.title || share.sourceTitle}`}
              placeholder="按关键词检索原对话…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (isComposingKey(event)) return;
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void runSearch();
                }
              }}
            />
            <button
              type="button"
              className="ts-btn-xs ts-btn-xs--primary"
              disabled={searching || query.trim() === ''}
              onClick={() => void runSearch()}
            >
              <Search size={12} aria-hidden="true" />
              <span>{searching ? '检索中…' : '检索'}</span>
            </button>
            <button
              type="button"
              className="ts-btn-xs ts-btn-xs--danger"
              disabled={revoking}
              onClick={() => void handleRevoke()}
            >
              <ShieldOff size={12} aria-hidden="true" />
              <span>{revoking ? '吊销中…' : '吊销检索权'}</span>
            </button>
          </div>

          {searchError !== null ? (
            <p className="form-error" role="alert">
              检索失败：{searchError}
            </p>
          ) : null}
          {revokeError !== null ? (
            <p className="form-error" role="alert">
              吊销失败：{revokeError}
            </p>
          ) : null}

          {hits !== null ? (
            <div className="ts-share-hits" role="region" aria-label="原对话检索命中">
              {hits.length === 0 ? (
                <p className="ts-blackboard-empty">未在原对话中找到匹配轮次。</p>
              ) : (
                hits.map((hit) => {
                  const isOpen = expandedWindowTurn === hit.turnIndex;
                  return (
                    <div key={`${hit.shareId}:${hit.turnIndex}`} className="ts-share-hit">
                      <div className="ts-timeline-item__top">
                        <span className="ts-share-card__sub">
                          第 {hit.turnIndex} 轮 · {hit.matchedVia === 'fts5' ? '全文索引' : '关键词匹配'}
                        </span>
                        <button
                          type="button"
                          className="ts-btn-xs"
                          aria-expanded={isOpen}
                          onClick={() => void toggleTurnWindow(hit.turnIndex)}
                        >
                          {isOpen ? '收起前后轮' : '查看前后轮上下文'}
                        </button>
                      </div>
                      <p className="ts-share-hit__snippet">
                        {formatShareSnippet(hit.snippet || hit.assistantText || hit.userText)}
                      </p>
                      {isOpen ? (
                        <div className="ts-turn-window">
                          {windowLoading ? (
                            <span className="ts-share-card__sub">正在读取前后轮上下文…</span>
                          ) : windowError !== null ? (
                            <span className="form-error" role="alert">
                              读取失败：{windowError}
                            </span>
                          ) : (
                            windowTurns.map((turn) => (
                              <div
                                key={turn.turnIndex}
                                className={`ts-turn-bubble${
                                  turn.turnIndex === hit.turnIndex ? ' is-center' : ''
                                }`}
                              >
                                <div className="ts-share-card__sub">第 {turn.turnIndex} 轮</div>
                                <p className="ts-turn-bubble__line">
                                  <strong>用户：</strong>
                                  {turn.userText}
                                </p>
                                <p className="ts-turn-bubble__line">
                                  <strong>助手：</strong>
                                  {turn.assistantText}
                                </p>
                              </div>
                            ))
                          )}
                        </div>
                      ) : null}
                    </div>
                  );
                })
              )}
            </div>
          ) : null}
        </>
      ) : isRevoked ? (
        <span className="ts-share-card__sub">原对话回搜权限已吊销，仍保留历史总结摘要。</span>
      ) : null}
    </article>
  );
}

export interface TaskDetailDrawerProps {
  readonly taskId: string;
  readonly roles: readonly RoleSummary[];
  readonly initialSection?: 'details' | 'handoff';
  readonly returnFocusTo?: HTMLElement | null;
  readonly onClose: () => void;
  readonly onOpenChat?: (chatId: string) => void;
  readonly onTaskUpdated?: () => void;
}

export function TaskDetailDrawer({
  taskId,
  roles,
  initialSection = 'details',
  returnFocusTo = null,
  onClose,
  onOpenChat,
  onTaskUpdated
}: TaskDetailDrawerProps) {
  const drawerRef = useRef<HTMLDivElement>(null);
  const handoffSectionRef = useRef<HTMLElement>(null);
  const token = useRef(Symbol('task-detail-drawer')).current;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const returnFocusRef = useRef<HTMLElement | null>(
    returnFocusTo ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
  );
  const taskIdRef = useRef(taskId);
  taskIdRef.current = taskId;
  const mountedRef = useRef(true);
  const detailReqIdRef = useRef(0);
  const hydratedTaskRef = useRef<TaskDetailView['task'] | null>(null);

  const [detail, setDetail] = useState<TaskDetailView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [remoteNewerRevision, setRemoteNewerRevision] = useState<number | null>(null);

  // Editable detail fields
  const [titleDraft, setTitleDraft] = useState('');
  const [categoryDraft, setCategoryDraft] = useState<TaskCategory>('feature');
  const [statusDraft, setStatusDraft] = useState<TaskStatus>('backlog');
  const [needsMeReasonDraft, setNeedsMeReasonDraft] = useState<TaskNeedsMeReason>('manual');
  const [ownerRoleDraft, setOwnerRoleDraft] = useState('');
  const [goalDraft, setGoalDraft] = useState('');
  const [progressDraft, setProgressDraft] = useState('');
  const [branchDraft, setBranchDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveConflict, setSaveConflict] = useState(false);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [confirmingArchive, setConfirmingArchive] = useState(false);

  // Handoff fields
  const [handoffRoleId, setHandoffRoleId] = useState('');
  const [handoffWorktree, setHandoffWorktree] = useState('');
  const [handoffBranch, setHandoffBranch] = useState('');
  const [handoffNote, setHandoffNote] = useState('');
  const [shareSourceChat, setShareSourceChat] = useState(true);
  const [handingOff, setHandingOff] = useState(false);
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const [handoffResultChatId, setHandoffResultChatId] = useState<string | null>(null);

  const activeRoles = useMemo(() => roles.filter((role) => !role.archived), [roles]);
  const roleNameById = useMemo(
    () => new Map(roles.map((role) => [role.roleId, role.name])),
    [roles]
  );

  const ownerRoleOptions = useMemo<readonly StudioSelectOption[]>(
    () => [
      { value: '', label: '未指派' },
      ...activeRoles.map((role) => ({
        value: role.roleId,
        label: role.name,
        ...(role.description ? { description: role.description } : {})
      }))
    ],
    [activeRoles]
  );

  const handoffRoleOptions = useMemo<readonly StudioSelectOption[]>(
    () =>
      activeRoles.map((role) => ({
        value: role.roleId,
        label: role.name,
        ...(role.description ? { description: role.description } : {})
      })),
    [activeRoles]
  );

  const isDraftDirtyRef = useRef(false);
  const saveConflictRef = useRef(false);
  saveConflictRef.current = saveConflict;

  const hydrated = hydratedTaskRef.current;
  isDraftDirtyRef.current =
    hydrated !== null &&
    (titleDraft !== hydrated.title ||
      categoryDraft !== hydrated.category ||
      statusDraft !== hydrated.status ||
      (statusDraft === 'needs_me' &&
        needsMeReasonDraft !== (hydrated.needsMeReason ?? 'manual')) ||
      ownerRoleDraft !== (hydrated.ownerRoleId ?? '') ||
      goalDraft !== hydrated.goalSummary ||
      progressDraft !== hydrated.progressSummary ||
      branchDraft !== (hydrated.branch ?? '') ||
      handoffRoleId !== '' ||
      handoffNote !== '' ||
      handoffWorktree !== (hydrated.worktreePath ?? '') ||
      handoffBranch !== (hydrated.branch ?? '') ||
      shareSourceChat !== (hydrated.activeChatId !== null));

  const hydrateFromDetail = useCallback((next: TaskDetailView) => {
    hydratedTaskRef.current = next.task;
    setDetail(next);
    setTitleDraft(next.task.title);
    setCategoryDraft(next.task.category);
    setStatusDraft(next.task.status);
    setNeedsMeReasonDraft(next.task.needsMeReason ?? 'manual');
    setOwnerRoleDraft(next.task.ownerRoleId ?? '');
    setGoalDraft(next.task.goalSummary);
    setProgressDraft(next.task.progressSummary);
    setBranchDraft(next.task.branch ?? '');
    setHandoffWorktree(next.task.worktreePath ?? '');
    setHandoffBranch(next.task.branch ?? '');
    setShareSourceChat(next.task.activeChatId !== null);
    setSaveConflict(false);
    setRemoteNewerRevision(null);
  }, []);

  const loadDetail = useCallback(
    async (mode: 'initial' | 'background' | 'force' = 'initial') => {
      const reqId = ++detailReqIdRef.current;
      if (mode === 'initial') setLoading(true);
      try {
        const next = await taskSpaceApi.getTaskDetail(taskId);
        if (!mountedRef.current || reqId !== detailReqIdRef.current) return;
        if (
          mode === 'background' &&
          hydratedTaskRef.current !== null &&
          (isDraftDirtyRef.current || saveConflictRef.current)
        ) {
          setDetail((current) =>
            current === null
              ? next
              : {
                  ...current,
                  task: {
                    ...current.task,
                    pulse: next.task.pulse,
                    sessionDetached: next.task.sessionDetached,
                    effectiveStatus: next.task.effectiveStatus,
                    effectiveNeedsMeReason: next.task.effectiveNeedsMeReason
                  },
                  handoffs: next.handoffs,
                  shares: next.shares
                }
          );
          if (next.task.revision !== hydratedTaskRef.current.revision) {
            setRemoteNewerRevision(next.task.revision);
          }
        } else {
          hydrateFromDetail(next);
        }
        setLoadError(null);
      } catch (err) {
        if (!mountedRef.current || reqId !== detailReqIdRef.current) return;
        setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        if (mountedRef.current && reqId === detailReqIdRef.current) {
          setLoading(false);
        }
      }
    },
    [hydrateFromDetail, taskId]
  );

  useEffect(() => {
    mountedRef.current = true;
    hydratedTaskRef.current = null;
    void loadDetail('initial');
    return () => {
      mountedRef.current = false;
    };
  }, [loadDetail]);

  useEffect(() => {
    return subscribeTaskSpaceUpdated((event) => {
      if (event.taskId !== undefined && event.taskId !== taskId) return;
      void loadDetail('background');
    });
  }, [loadDetail, taskId]);

  useEffect(() => {
    if (initialSection === 'handoff' && !loading && detail !== null) {
      handoffSectionRef.current?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [detail, initialSection, loading]);

  useEffect(() => {
    pushOverlay(token);
    drawerRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isTopOverlay(token)) return;
      if (event.key === 'Escape') {
        if (isComposingKey(event)) return;
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab' || !drawerRef.current) return;
      const elements = getDrawerFocusableElements(drawerRef.current);
      if (elements.length === 0) {
        event.preventDefault();
        drawerRef.current.focus();
        return;
      }
      const first = elements[0]!;
      const last = elements[elements.length - 1]!;
      const active = document.activeElement;
      if (!drawerRef.current.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && (active === first || active === drawerRef.current)) {
        event.preventDefault();
        last.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      removeOverlay(token);
      document.removeEventListener('keydown', onKeyDown, true);
      if (returnFocusRef.current?.isConnected) {
        returnFocusRef.current.focus();
      } else {
        const escaped =
          typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
            ? CSS.escape(taskIdRef.current)
            : taskIdRef.current;
        const fallback =
          document.querySelector<HTMLElement>(
            `[data-task-id="${escaped}"] .ts-card__title-btn, [data-needs-me-task-id="${escaped}"] .ts-needs-me-card__title`
          ) ??
          document.querySelector<HTMLElement>('.ts-header button:not([disabled])');
        fallback?.focus();
      }
    };
  }, [token]);

  const handleSave = async () => {
    if (detail === null || saving) return;
    const trimmedTitle = titleDraft.trim();
    if (trimmedTitle === '') {
      setSaveError('任务标题不能为空。');
      return;
    }
    setSaving(true);
    setSaveError(null);
    setSaveConflict(false);
    setSaveNotice(null);
    try {
      await taskSpaceApi.updateTask(detail.task.taskId, {
        title: trimmedTitle,
        category: categoryDraft,
        status: statusDraft,
        needsMeReason: statusDraft === 'needs_me' ? needsMeReasonDraft : null,
        ownerRoleId: ownerRoleDraft === '' ? null : ownerRoleDraft,
        goalSummary: goalDraft,
        progressSummary: progressDraft,
        branch: branchDraft.trim() === '' ? null : branchDraft.trim(),
        expectedRevision: detail.task.revision
      });
      await loadDetail('force');
      setSaveNotice('任务更改已保存');
      notifyTaskSpaceUpdated({
        reason: 'local_mutation',
        projectKey: detail.task.projectKey,
        taskId: detail.task.taskId
      });
      onTaskUpdated?.();
    } catch (err) {
      if (err instanceof TaskSpaceApiError && err.status === 409) {
        setSaveConflict(true);
        setSaveError('任务已被其他操作更新（版本冲突），请重新加载最新内容后再保存。');
      } else {
        setSaveError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setSaving(false);
    }
  };

  const handleArchive = async () => {
    if (detail === null || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      await taskSpaceApi.updateTask(detail.task.taskId, {
        archived: true,
        expectedRevision: detail.task.revision
      });
      notifyTaskSpaceUpdated({
        reason: 'local_mutation',
        projectKey: detail.task.projectKey,
        taskId: detail.task.taskId
      });
      onTaskUpdated?.();
      onClose();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleHandoff = async () => {
    if (detail === null || handingOff) return;
    if (handoffRoleId === '') {
      setHandoffError('请先选择要转交的目标角色。');
      return;
    }
    setHandingOff(true);
    setHandoffError(null);
    setHandoffResultChatId(null);
    try {
      const kind = detail.task.activeChatId !== null ? 'role_relay' : 'assign_role';
      const result = await taskSpaceApi.handoffTask(detail.task.taskId, {
        kind,
        toRoleId: handoffRoleId,
        ...(handoffWorktree.trim() === '' ? {} : { worktreePath: handoffWorktree.trim() }),
        ...(handoffBranch.trim() === '' ? {} : { branch: handoffBranch.trim() }),
        ...(handoffNote.trim() === '' ? {} : { note: handoffNote.trim() }),
        ...(detail.task.activeChatId !== null ? { shareSourceChat } : {}),
        expectedRevision: detail.task.revision
      });
      setHandoffRoleId('');
      setHandoffNote('');
      setHandoffResultChatId(result.deliveredChatId ?? result.task.activeChatId ?? null);
      await loadDetail('force');
      notifyTaskSpaceUpdated({
        reason: 'local_mutation',
        projectKey: detail.task.projectKey,
        taskId: detail.task.taskId
      });
      onTaskUpdated?.();
    } catch (err) {
      setHandoffError(err instanceof Error ? err.message : String(err));
    } finally {
      setHandingOff(false);
    }
  };

  const orderedHandoffs = useMemo(() => {
    if (detail === null) return [];
    return [...detail.handoffs].sort((left, right) =>
      right.createdAt.localeCompare(left.createdAt)
    );
  }, [detail]);

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="ts-drawer-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={drawerRef}
        className="ts-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={detail ? `任务详情：${detail.task.title}` : '任务详情'}
        tabIndex={-1}
      >
        <header className="ts-drawer__head">
          <h2 className="ts-drawer__title">
            {detail ? detail.task.title : '任务详情'}
          </h2>
          <button
            type="button"
            className="icon-button"
            aria-label="关闭任务详情抽屉"
            onClick={onClose}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </header>

        <div className="ts-drawer__body">
          {loading && detail === null ? (
            <p className="ts-blackboard-empty">正在加载任务详情…</p>
          ) : loadError !== null && detail === null ? (
            <div className="ts-inline-notice ts-inline-notice--error" role="alert">
              <span>加载任务详情失败：{loadError}</span>
              <button type="button" className="ts-btn-xs" onClick={() => void loadDetail('initial')}>
                重试
              </button>
            </div>
          ) : detail !== null ? (
            <>
              {detail.task.sessionDetached ? (
                <div className="ts-inline-notice ts-inline-notice--info" role="status">
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Info size={14} aria-hidden="true" />
                    关联会话已归档，可指派角色继续
                  </span>
                </div>
              ) : null}

              <section className="ts-drawer__section" aria-label="基本信息与状态">
                <div className="ts-field">
                  <label className="ts-field__label" htmlFor="ts-detail-title">
                    任务标题
                  </label>
                  <input
                    id="ts-detail-title"
                    type="text"
                    name="taskTitle"
                    autoComplete="off"
                    className="ts-input"
                    value={titleDraft}
                    maxLength={160}
                    onChange={(event) => setTitleDraft(event.target.value)}
                  />
                </div>

                <div className="ts-field">
                  <span className="ts-field__label">任务分类</span>
                  <div className="ts-pill-group" role="group" aria-label="任务分类">
                    {TASK_CATEGORIES.map((category) => (
                      <button
                        key={category}
                        type="button"
                        className={`ts-pill-choice${categoryDraft === category ? ' is-selected' : ''}`}
                        aria-pressed={categoryDraft === category}
                        onClick={() => setCategoryDraft(category)}
                      >
                        {TASK_CATEGORY_LABELS[category]}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="ts-field">
                  <span className="ts-field__label">任务状态</span>
                  <div className="ts-pill-group" role="group" aria-label="任务状态">
                    {TASK_STATUSES.map((status) => (
                      <button
                        key={status}
                        type="button"
                        className={`ts-pill-choice${statusDraft === status ? ' is-selected' : ''}`}
                        aria-pressed={statusDraft === status}
                        onClick={() => setStatusDraft(status)}
                      >
                        {TASK_STATUS_LABELS[status]}
                      </button>
                    ))}
                  </div>
                </div>

                {statusDraft === 'needs_me' ? (
                  <div className="ts-field">
                    <span className="ts-field__label">需要处理原因</span>
                    <div className="ts-pill-group" role="group" aria-label="需要处理原因">
                      {TASK_NEEDS_ME_REASONS.map((reason) => (
                        <button
                          key={reason}
                          type="button"
                          className={`ts-pill-choice${
                            needsMeReasonDraft === reason ? ' is-selected' : ''
                          }`}
                          aria-pressed={needsMeReasonDraft === reason}
                          onClick={() => setNeedsMeReasonDraft(reason)}
                        >
                          {TASK_NEEDS_ME_REASON_LABELS[reason]}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}

                <div className="ts-field-row">
                  <div className="ts-field">
                    <span className="ts-field__label">当前负责角色</span>
                    <StudioSelect
                      ariaLabel="负责角色"
                      size="sm"
                      options={ownerRoleOptions}
                      value={ownerRoleDraft}
                      onChange={setOwnerRoleDraft}
                      placeholder="未指派"
                    />
                  </div>
                  <div className="ts-field">
                    <label className="ts-field__label" htmlFor="ts-detail-branch">
                      关联分支
                    </label>
                    <input
                      id="ts-detail-branch"
                      type="text"
                      name="taskBranch"
                      autoComplete="off"
                      className="ts-input"
                      placeholder="例如：feat/task-space"
                      value={branchDraft}
                      onChange={(event) => setBranchDraft(event.target.value)}
                    />
                  </div>
                </div>

                <div className="ts-field">
                  <label className="ts-field__label" htmlFor="ts-detail-goal">
                    目标摘要
                  </label>
                  <textarea
                    id="ts-detail-goal"
                    name="goalSummary"
                    className="ts-textarea"
                    value={goalDraft}
                    placeholder="描述这张任务卡的目标与验收边界…"
                    onChange={(event) => setGoalDraft(event.target.value)}
                  />
                </div>

                <div className="ts-field">
                  <label className="ts-field__label" htmlFor="ts-detail-progress">
                    最新进展
                  </label>
                  <textarea
                    id="ts-detail-progress"
                    name="progressSummary"
                    className="ts-textarea"
                    value={progressDraft}
                    placeholder="记录当前进展或关键结论…"
                    onChange={(event) => setProgressDraft(event.target.value)}
                  />
                </div>

                {remoteNewerRevision !== null && !saveConflict ? (
                  <div className="ts-inline-notice ts-inline-notice--info" role="status">
                    <span>远端任务已有新版本，已保留你当前未保存草稿。</span>
                    <button
                      type="button"
                      className="ts-btn-xs"
                      onClick={() => void loadDetail('force')}
                    >
                      重新加载最新内容
                    </button>
                  </div>
                ) : null}
                {saveError !== null ? (
                  <div className="ts-inline-notice ts-inline-notice--error" role="alert">
                    <span>{saveError}</span>
                    {saveConflict ? (
                      <button
                        type="button"
                        className="ts-btn-xs"
                        onClick={() => void loadDetail('force')}
                      >
                        重新加载最新内容
                      </button>
                    ) : null}
                  </div>
                ) : null}
                {saveNotice !== null ? (
                  <span className="ts-share-card__sub" role="status">
                    {saveNotice}
                  </span>
                ) : null}

                <div className="ts-needs-me-card__actions">
                  <button
                    type="button"
                    className="primary-button"
                    disabled={saving}
                    onClick={() => void handleSave()}
                  >
                    {saving ? '保存中…' : '保存修改'}
                  </button>
                  {detail.task.activeChatId !== null && !detail.task.sessionDetached ? (
                    <button
                      type="button"
                      className="quiet-button"
                      onClick={() => onOpenChat?.(detail.task.activeChatId!)}
                    >
                      <ExternalLink size={13} aria-hidden="true" />
                      <span>进入关联对话</span>
                    </button>
                  ) : null}
                  {confirmingArchive ? (
                    <>
                      <button
                        type="button"
                        className="ts-btn-xs ts-btn-xs--danger"
                        disabled={saving}
                        onClick={() => void handleArchive()}
                      >
                        确认归档
                      </button>
                      <button
                        type="button"
                        className="ts-btn-xs"
                        onClick={() => setConfirmingArchive(false)}
                      >
                        取消
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="ts-btn-xs"
                      onClick={() => setConfirmingArchive(true)}
                    >
                      <Archive size={12} aria-hidden="true" />
                      <span>归档任务</span>
                    </button>
                  )}
                </div>
              </section>

              <section
                ref={handoffSectionRef}
                className="ts-drawer__section"
                aria-label="转交下一棒角色"
              >
                <h3 className="ts-drawer__section-title">
                  <ArrowRightLeft size={14} aria-hidden="true" />
                  <span>转交下一棒角色</span>
                </h3>
                <div className="ts-field">
                  <span className="ts-field__label">目标角色</span>
                  <StudioSelect
                    ariaLabel="选择下一棒角色"
                    size="sm"
                    options={handoffRoleOptions}
                    value={handoffRoleId}
                    onChange={setHandoffRoleId}
                    placeholder="选择要接手的角色…"
                    emptyMessage="暂无可用角色"
                  />
                </div>
                <div className="ts-field-row">
                  <div className="ts-field">
                    <label className="ts-field__label" htmlFor="ts-handoff-worktree">
                      Worktree 路径（可选）
                    </label>
                    <input
                      id="ts-handoff-worktree"
                      type="text"
                      name="handoffWorktree"
                      autoComplete="off"
                      className="ts-input"
                      placeholder="留空沿用当前目录"
                      value={handoffWorktree}
                      onChange={(event) => setHandoffWorktree(event.target.value)}
                    />
                  </div>
                  <div className="ts-field">
                    <label className="ts-field__label" htmlFor="ts-handoff-branch">
                      目标分支（可选）
                    </label>
                    <input
                      id="ts-handoff-branch"
                      type="text"
                      name="handoffBranch"
                      autoComplete="off"
                      className="ts-input"
                      placeholder="例如：feat/review"
                      value={handoffBranch}
                      onChange={(event) => setHandoffBranch(event.target.value)}
                    />
                  </div>
                </div>
                <div className="ts-field">
                  <label className="ts-field__label" htmlFor="ts-handoff-note">
                    交接说明
                  </label>
                  <textarea
                    id="ts-handoff-note"
                    name="handoffNote"
                    className="ts-textarea"
                    placeholder="说明下一棒需要完成的动作、重点检查项或背景…"
                    value={handoffNote}
                    onChange={(event) => setHandoffNote(event.target.value)}
                  />
                </div>
                {detail.task.activeChatId !== null ? (
                  <label className="ts-checkbox-row">
                    <input
                      type="checkbox"
                      checked={shareSourceChat}
                      onChange={(event) => setShareSourceChat(event.target.checked)}
                    />
                    <span>同时把当前对话以「总结 + 可回搜索引」共享给下一棒</span>
                  </label>
                ) : null}
                {handoffError !== null ? (
                  <p className="form-error" role="alert">
                    {handoffError}
                  </p>
                ) : null}
                {handoffResultChatId !== null ? (
                  <div className="ts-share-success" role="status">
                    <span>已转交并派发给下一棒角色。</span>
                    <div className="ts-share-success__actions">
                      <button
                        type="button"
                        className="ts-btn-xs ts-btn-xs--primary"
                        onClick={() => onOpenChat?.(handoffResultChatId)}
                      >
                        打开接手对话
                      </button>
                    </div>
                  </div>
                ) : null}
                <div>
                  <button
                    type="button"
                    className="quiet-button"
                    disabled={handingOff || handoffRoleId === ''}
                    onClick={() => void handleHandoff()}
                  >
                    {handingOff ? '转交派发中…' : '确认转交'}
                  </button>
                </div>
              </section>

              <section className="ts-drawer__section" aria-label="关联共享上下文">
                <h3 className="ts-drawer__section-title">
                  <BookOpen size={14} aria-hidden="true" />
                  <span>关联共享上下文（{detail.shares.length}）</span>
                </h3>
                {detail.shares.length === 0 ? (
                  <p className="ts-blackboard-empty">暂无挂接的共享对话上下文。</p>
                ) : (
                  detail.shares.map((share) => (
                    <TaskShareCard
                      key={share.shareId}
                      share={share}
                      onRevoked={(updated) => {
                        setDetail((current) =>
                          current === null
                            ? null
                            : {
                                ...current,
                                shares: current.shares.map((item) =>
                                  item.shareId === updated.shareId ? updated : item
                                )
                              }
                        );
                      }}
                    />
                  ))
                )}
              </section>

              <section className="ts-drawer__section" aria-label="交接轨迹">
                <h3 className="ts-drawer__section-title">
                  <History size={14} aria-hidden="true" />
                  <span>交接轨迹（{orderedHandoffs.length}）</span>
                </h3>
                {orderedHandoffs.length === 0 ? (
                  <p className="ts-blackboard-empty">还没有交接或批复记录。</p>
                ) : (
                  <ol className="ts-timeline">
                    {orderedHandoffs.map((handoff) => {
                      const targetRoleName =
                        handoff.toRoleId !== null
                          ? roleNameById.get(handoff.toRoleId) ?? handoff.toRoleId
                          : null;
                      return (
                        <li key={handoff.handoffId} className="ts-timeline-item">
                          <div className="ts-timeline-item__top">
                            <span className="ts-pill-group">
                              <span className="ts-badge">
                                {TASK_HANDOFF_KIND_LABELS[handoff.kind]}
                              </span>
                              <span className="ts-share-card__sub">
                                {handoff.fromActor}
                                {targetRoleName !== null ? ` → ${targetRoleName}` : ''}
                              </span>
                              {handoff.branch !== null ? (
                                <span className="ts-branch-chip">
                                  <GitBranch size={10} aria-hidden="true" />
                                  {handoff.branch}
                                </span>
                              ) : null}
                            </span>
                            <time className="ts-timeline-item__time" dateTime={handoff.createdAt}>
                              {formatTimestamp(handoff.createdAt)}
                            </time>
                          </div>
                          {handoff.note.trim() !== '' ? (
                            <p className="ts-timeline-item__note">{handoff.note}</p>
                          ) : null}
                          {handoff.toChatId !== null ? (
                            <div>
                              <button
                                type="button"
                                className="ts-btn-xs"
                                onClick={() => onOpenChat?.(handoff.toChatId!)}
                              >
                                <ExternalLink size={11} aria-hidden="true" />
                                <span>查看目标对话</span>
                              </button>
                            </div>
                          ) : null}
                        </li>
                      );
                    })}
                  </ol>
                )}
              </section>
            </>
          ) : null}
        </div>
      </div>
    </div>,
    document.body
  );
}
