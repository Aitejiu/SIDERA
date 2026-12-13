import { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, ExternalLink, Share2 } from 'lucide-react';

import { chatApi } from '../../shared/api/client.js';
import { Dialog } from '../../shared/ui/Dialog.js';
import { StudioSelect, type StudioSelectOption } from '../../shared/ui/StudioSelect.js';
import { projectNameFromPath } from '../chat/chatOverview.js';
import { mergeRecentWorkspaces, readRecentWorkspaces } from '../chat/recentWorkspaces.js';
import type { ChatSummary, RoleSummary } from '../chat/types.js';
import {
  dispatchTaskSpaceNavigate,
  normalizeProjectPath,
  notifyTaskSpaceUpdated,
  taskSpaceApi
} from './api.js';
import {
  buildFallbackEnvelopeFromShare,
  extractSharePreviewLines,
  setStagedShareDraft
} from './shareEnvelope.js';
import {
  TASK_CATEGORIES,
  TASK_CATEGORY_LABELS,
  type ConversationSharePreview,
  type CreateConversationShareInput,
  type CreateConversationShareResult,
  type ProjectTaskSpaceSummary,
  type TaskCategory,
  type TaskItemView,
  type TaskShareDeliveryMode,
  type TaskShareMode
} from './types.js';
import './task-space.css';

type DeliveryTargetChoice = 'blackboard' | 'task' | 'new_task' | 'chat';
type ChatDeliverySubMode = 'existing_chat' | 'new_role_chat';

export interface ShareConversationModalProps {
  readonly chatId: string;
  readonly chatTitle: string;
  readonly chatDirectory?: string | null;
  readonly knownChats?: readonly ChatSummary[];
  readonly knownRoles?: readonly RoleSummary[];
  readonly initialMode?: TaskShareMode;
  readonly initialSelectedTurnIndices?: readonly number[];
  readonly initialTargetKind?: DeliveryTargetChoice;
  readonly onClose: () => void;
  readonly onOpenChat?: (chatId: string) => void;
}

function truncatePreview(text: string, limit = 220): string {
  const chars = Array.from(text.trim());
  if (chars.length <= limit) return text.trim();
  return `${chars.slice(0, limit).join('')}…`;
}

export function ShareConversationModal({
  chatId,
  chatTitle,
  chatDirectory,
  knownChats,
  knownRoles,
  initialMode,
  initialSelectedTurnIndices,
  initialTargetKind,
  onClose,
  onOpenChat
}: ShareConversationModalProps) {
  const initialProject = normalizeProjectPath(chatDirectory);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [preview, setPreview] = useState<ConversationSharePreview | null>(null);
  const [summaries, setSummaries] = useState<readonly ProjectTaskSpaceSummary[]>([]);
  const [roles, setRoles] = useState<readonly RoleSummary[]>(knownRoles ?? []);
  const [chats, setChats] = useState<readonly ChatSummary[]>(knownChats ?? []);

  // Mode & content state
  const [mode, setMode] = useState<TaskShareMode>(initialMode ?? 'summary_and_index');
  const [shareTitle, setShareTitle] = useState(chatTitle);
  const [summaryMarkdown, setSummaryMarkdown] = useState('');
  const [searchable, setSearchable] = useState(true);
  const [turnFilter, setTurnFilter] = useState('');
  const [selectedTurns, setSelectedTurns] = useState<ReadonlySet<number>>(
    () => new Set(initialSelectedTurnIndices ?? [])
  );
  const [expandedTurnIndices, setExpandedTurnIndices] = useState<ReadonlySet<number>>(
    () => new Set()
  );

  // Target state
  const [targetChoice, setTargetChoice] = useState<DeliveryTargetChoice>(
    initialTargetKind ?? (initialProject !== '' ? 'blackboard' : 'new_task')
  );
  const [selectedProject, setSelectedProject] = useState(initialProject);
  const [customProjectPath, setCustomProjectPath] = useState('');
  const [projectTasks, setProjectTasks] = useState<readonly TaskItemView[]>([]);
  const [loadingTasks, setLoadingTasks] = useState(false);
  const [selectedTaskId, setSelectedTaskId] = useState('');
  const [newTaskTitle, setNewTaskTitle] = useState(chatTitle);
  const [newTaskCategory, setNewTaskCategory] = useState<TaskCategory>('feature');
  const [chatSubMode, setChatSubMode] = useState<ChatDeliverySubMode>('existing_chat');
  const [chatDeliveryMode, setChatDeliveryMode] = useState<TaskShareDeliveryMode>('stage_draft');
  const [chatDeliveryNote, setChatDeliveryNote] = useState('');
  const [targetChatId, setTargetChatId] = useState('');
  const [targetRoleId, setTargetRoleId] = useState('');

  // Submission state
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [result, setResult] = useState<CreateConversationShareResult | null>(null);

  const knownChatsRef = useRef(knownChats);
  knownChatsRef.current = knownChats;
  const knownRolesRef = useRef(knownRoles);
  knownRolesRef.current = knownRoles;
  const chatDirectoryRef = useRef(chatDirectory);
  chatDirectoryRef.current = chatDirectory;
  const chatTitleRef = useRef(chatTitle);
  chatTitleRef.current = chatTitle;
  const initialSelectedTurnIndicesRef = useRef(initialSelectedTurnIndices);
  initialSelectedTurnIndicesRef.current = initialSelectedTurnIndices;

  useEffect(() => {
    if (knownChats !== undefined) {
      setChats(Array.isArray(knownChats) ? knownChats : []);
    }
  }, [knownChats]);

  useEffect(() => {
    if (knownRoles !== undefined) {
      setRoles(Array.isArray(knownRoles) ? knownRoles : []);
    }
  }, [knownRoles]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError(null);
    const initialKnownRoles = knownRolesRef.current;
    const initialKnownChats = knownChatsRef.current;
    const initialDir = chatDirectoryRef.current;
    const initialTitle = chatTitleRef.current;
    void (async () => {
      try {
        const [previewRes, summariesRes, rolesRes, chatsRes] = await Promise.all([
          taskSpaceApi.previewShare({ chatId, generateSummary: true }),
          taskSpaceApi.listSummaries().catch(() => [] as readonly ProjectTaskSpaceSummary[]),
          initialKnownRoles !== undefined
            ? Promise.resolve(initialKnownRoles)
            : chatApi.listRoles(false).catch(() => [] as readonly RoleSummary[]),
          initialKnownChats !== undefined
            ? Promise.resolve(initialKnownChats)
            : chatApi.listChats(false).catch(() => [] as readonly ChatSummary[])
        ]);
        if (!active) return;
        const safeSummaries = Array.isArray(summariesRes) ? summariesRes : [];
        const safeRoles = Array.isArray(rolesRes) ? rolesRes : [];
        const safeChats = Array.isArray(chatsRes) ? chatsRes : [];
        setPreview(previewRes);
        setSummaries(safeSummaries);
        setRoles(safeRoles);
        setChats(safeChats);
        setShareTitle(previewRes.title || initialTitle);
        setNewTaskTitle(previewRes.title || initialTitle);
        setSummaryMarkdown(previewRes.summaryDraft ?? '');
        const availableTurnSet = new Set(previewRes.turns.map((turn) => turn.turnIndex));
        const requestedTurns = (initialSelectedTurnIndicesRef.current ?? []).filter((idx) =>
          availableTurnSet.has(idx)
        );
        const defaultRecentTurns = previewRes.turns
          .slice(-3)
          .map((turn) => turn.turnIndex);
        setSelectedTurns(
          new Set(requestedTurns.length > 0 ? requestedTurns : defaultRecentTurns)
        );

        const normalizedChatDir = normalizeProjectPath(initialDir);
        const normalizedPreviewDir = normalizeProjectPath(previewRes.directory);
        const matchedSummaryForDir = (candidate: string): string => {
          if (candidate === '') return '';
          const hit = safeSummaries.find((summary) => {
            const key = normalizeProjectPath(summary.projectKey);
            return key !== '' && (candidate === key || candidate.startsWith(`${key}/`));
          });
          return hit ? normalizeProjectPath(hit.projectKey) : candidate;
        };
        const preferredSourceProject =
          normalizedChatDir !== ''
            ? matchedSummaryForDir(normalizedChatDir)
            : matchedSummaryForDir(normalizedPreviewDir);
        const resolvedInitial =
          preferredSourceProject ||
          normalizeProjectPath(safeSummaries[0]?.projectKey) ||
          normalizeProjectPath(safeChats.find((c) => c.directory)?.directory) ||
          normalizeProjectPath(readRecentWorkspaces()[0]);
        if (resolvedInitial !== '') {
          setSelectedProject((current) =>
            current !== '' && current === preferredSourceProject ? current : resolvedInitial
          );
        }
      } catch (err) {
        if (!active) return;
        setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [chatId]);

  const effectiveProject = useMemo(() => {
    const custom = normalizeProjectPath(customProjectPath);
    if (custom !== '') return custom;
    return normalizeProjectPath(selectedProject);
  }, [customProjectPath, selectedProject]);

  useEffect(() => {
    if (targetChoice !== 'task' || effectiveProject === '') {
      setProjectTasks([]);
      return;
    }
    let active = true;
    setLoadingTasks(true);
    void taskSpaceApi
      .listTasks(effectiveProject)
      .then((res) => {
        if (!active) return;
        setProjectTasks(res.tasks);
        setSelectedTaskId((current) =>
          res.tasks.some((t) => t.taskId === current) ? current : (res.tasks[0]?.taskId ?? '')
        );
      })
      .catch(() => {
        if (active) setProjectTasks([]);
      })
      .finally(() => {
        if (active) setLoadingTasks(false);
      });
    return () => {
      active = false;
    };
  }, [effectiveProject, targetChoice]);

  const projectOptions = useMemo<readonly StudioSelectOption[]>(() => {
    const seen = new Set<string>();
    const options: StudioSelectOption[] = [];
    const displayNameByKey = new Map<string, string>();
    for (const summary of summaries) {
      const normalized = normalizeProjectPath(summary.projectKey);
      if (normalized !== '' && summary.displayName.trim() !== '') {
        displayNameByKey.set(normalized, summary.displayName.trim());
      }
    }
    const addProject = (rawPath: string | null | undefined, label?: string) => {
      const normalized = normalizeProjectPath(rawPath);
      if (normalized === '' || seen.has(normalized)) return;
      seen.add(normalized);
      options.push({
        value: normalized,
        label: label || displayNameByKey.get(normalized) || projectNameFromPath(normalized),
        description: normalized
      });
    };
    const normalizedChatDir = normalizeProjectPath(chatDirectory);
    if (normalizedChatDir !== '') {
      addProject(normalizedChatDir);
    } else {
      addProject(preview?.directory);
    }
    for (const summary of summaries) {
      addProject(summary.projectKey, summary.displayName);
    }
    for (const dir of mergeRecentWorkspaces(readRecentWorkspaces(), chats, 12)) {
      addProject(dir);
    }
    return options;
  }, [chatDirectory, chats, preview?.directory, summaries]);

  const taskOptions = useMemo<readonly StudioSelectOption[]>(
    () =>
      projectTasks.map((task) => ({
        value: task.taskId,
        label: task.title,
        description: task.progressSummary || task.goalSummary || undefined
      })),
    [projectTasks]
  );

  const activeOtherChatOptions = useMemo<readonly StudioSelectOption[]>(
    () =>
      chats
        .filter((item) => item.status === 'active' && item.chatId !== chatId)
        .map((item) => ({
          value: item.chatId,
          label: item.title || '未命名对话',
          description: item.directory ? projectNameFromPath(item.directory) : '日常对话'
        })),
    [chatId, chats]
  );

  const activeRoleOptions = useMemo<readonly StudioSelectOption[]>(
    () =>
      roles
        .filter((role) => !role.archived)
        .map((role) => ({
          value: role.roleId,
          label: role.name,
          ...(role.description ? { description: role.description } : {})
        })),
    [roles]
  );

  const filteredTurns = useMemo(() => {
    const turns = preview?.turns ?? [];
    const q = turnFilter.trim().toLowerCase();
    if (q === '') return turns;
    return turns.filter(
      (turn) =>
        turn.userText.toLowerCase().includes(q) ||
        turn.assistantText.toLowerCase().includes(q) ||
        String(turn.turnIndex).includes(q)
    );
  }, [preview?.turns, turnFilter]);

  const toggleTurn = (turnIndex: number) => {
    setSelectedTurns((current) => {
      const next = new Set(current);
      if (next.has(turnIndex)) next.delete(turnIndex);
      else next.add(turnIndex);
      return next;
    });
  };

  const toggleExpandTurn = (turnIndex: number) => {
    setExpandedTurnIndices((current) => {
      const next = new Set(current);
      if (next.has(turnIndex)) next.delete(turnIndex);
      else next.add(turnIndex);
      return next;
    });
  };

  const selectRecentThree = () => {
    const turns = preview?.turns ?? [];
    setSelectedTurns(new Set(turns.slice(-3).map((turn) => turn.turnIndex)));
  };

  const selectAllTurns = () => {
    setSelectedTurns(new Set(filteredTurns.map((turn) => turn.turnIndex)));
  };

  const clearSelectedTurns = () => {
    setSelectedTurns(new Set());
  };

  const canSubmit = useMemo(() => {
    if (loading || submitting || result !== null || preview === null) return false;
    if (mode === 'selected_turns' && selectedTurns.size === 0) return false;
    if (mode === 'summary_and_index' && summaryMarkdown.trim() === '') return false;
    if (targetChoice === 'blackboard') return effectiveProject !== '';
    if (targetChoice === 'task') return effectiveProject !== '' && selectedTaskId !== '';
    if (targetChoice === 'new_task') {
      return effectiveProject !== '' && newTaskTitle.trim() !== '';
    }
    if (targetChoice === 'chat') {
      return chatSubMode === 'existing_chat' ? targetChatId !== '' : targetRoleId !== '';
    }
    return false;
  }, [
    chatSubMode,
    effectiveProject,
    loading,
    mode,
    newTaskTitle,
    preview,
    result,
    selectedTaskId,
    selectedTurns.size,
    submitting,
    summaryMarkdown,
    targetChatId,
    targetChoice,
    targetRoleId
  ]);

  const handleSubmit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const sortedIndices = [...selectedTurns].sort((a, b) => a - b);
      const base: Omit<CreateConversationShareInput, 'targetKind'> = {
        sourceChatId: chatId,
        mode,
        title: shareTitle.trim() || chatTitle,
        ...(mode === 'selected_turns'
          ? { selectedTurnIndices: sortedIndices, searchable: false }
          : { summaryMarkdown: summaryMarkdown.trim(), searchable })
      };

      let payload: CreateConversationShareInput;
      if (targetChoice === 'blackboard') {
        payload = {
          ...base,
          targetKind: 'blackboard',
          project: effectiveProject
        };
      } else if (targetChoice === 'task') {
        payload = {
          ...base,
          targetKind: 'task',
          project: effectiveProject,
          taskId: selectedTaskId
        };
      } else if (targetChoice === 'new_task') {
        payload = {
          ...base,
          targetKind: 'task',
          project: effectiveProject,
          createTask: {
            title: newTaskTitle.trim(),
            category: newTaskCategory,
            ...(mode === 'summary_and_index' && summaryMarkdown.trim() !== ''
              ? { goalSummary: summaryMarkdown.trim() }
              : {})
          }
        };
      } else {
        const sourceProject =
          normalizeProjectPath(chatDirectory) || normalizeProjectPath(preview?.directory);
        const trimmedNote = chatDeliveryNote.trim();
        payload =
          chatSubMode === 'existing_chat'
            ? {
                ...base,
                targetKind: 'chat',
                targetChatId,
                deliveryMode: chatDeliveryMode,
                ...(chatDeliveryMode === 'send_now' && trimmedNote !== ''
                  ? { note: trimmedNote }
                  : {})
              }
            : {
                ...base,
                targetKind: 'chat',
                deliveryMode: chatDeliveryMode,
                ...(chatDeliveryMode === 'send_now' && trimmedNote !== ''
                  ? { note: trimmedNote }
                  : {}),
                ...(sourceProject !== '' ? { project: sourceProject } : {}),
                createTargetChat: {
                  roleId: targetRoleId,
                  ...(sourceProject !== '' ? { directory: sourceProject } : {}),
                  title: shareTitle.trim() || chatTitle
                }
              };
      }

      const created = await taskSpaceApi.createShare(payload);
      notifyTaskSpaceUpdated({
        reason: 'local_mutation',
        ...(created.share.projectKey !== null ? { projectKey: created.share.projectKey } : {}),
        ...(created.share.taskId !== null ? { taskId: created.share.taskId } : {})
      });
      if (targetChoice === 'chat' && chatDeliveryMode === 'stage_draft') {
        const resolvedTargetChatId =
          created.targetChatId ??
          created.deliveredChatId ??
          (chatSubMode === 'existing_chat' ? targetChatId : '');
        const envelope =
          created.stagedEnvelopeMarkdown ?? buildFallbackEnvelopeFromShare(created.share);
        const previewSource =
          created.share.summaryMarkdown.trim() !== ''
            ? created.share.summaryMarkdown
            : created.share.selectedTurns
                .map((turn) => turn.userText || turn.assistantText)
                .join('\n');
        const previewLines = extractSharePreviewLines(previewSource, 2);
        const summaryPreview =
          previewLines.length > 0 ? previewLines.join(' · ') : created.share.title;
        if (resolvedTargetChatId !== '') {
          setStagedShareDraft({
            shareId: created.share.shareId,
            targetChatId: resolvedTargetChatId,
            sourceChatId: created.share.sourceChatId,
            sourceTitle: created.share.sourceTitle || chatTitle,
            title: created.share.title,
            mode: created.share.mode,
            turnCount:
              created.share.mode === 'selected_turns'
                ? created.share.selectedTurns.length
                : created.share.snapshotTurnCount,
            searchable: created.share.searchable,
            stagedEnvelopeMarkdown: envelope,
            summaryPreview,
            stagedAt: created.share.createdAt
          });
          onClose();
          if (onOpenChat !== undefined) {
            onOpenChat(resolvedTargetChatId);
          } else {
            dispatchTaskSpaceNavigate({ kind: 'chat', chatId: resolvedTargetChatId });
          }
          return;
        }
      }
      setResult(created);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      title="分享 / 转发对话"
      description="所有分享内容均在落盘前自动完成脱敏；默认保留当前对话不动，绝不打扰日常聊天。"
      className="ts-share-dialog"
      busy={submitting}
      onClose={onClose}
      footer={
        result !== null ? (
          <button type="button" className="primary-button" onClick={onClose}>
            完成
          </button>
        ) : (
          <>
            <button
              type="button"
              className="quiet-button"
              disabled={submitting}
              onClick={onClose}
            >
              取消
            </button>
            <button
              type="button"
              className="primary-button"
              disabled={!canSubmit}
              onClick={() => void handleSubmit()}
            >
              {submitting ? '正在分享…' : '确认分享'}
            </button>
          </>
        )
      }
    >
      <div className="ts-share-modal__body">
        {loading ? (
          <p className="ts-blackboard-empty">正在读取对话轮次并生成摘要草稿…</p>
        ) : loadError !== null ? (
          <div className="ts-inline-notice ts-inline-notice--error" role="alert">
            <span>读取对话预览失败：{loadError}</span>
          </div>
        ) : result !== null ? (
          <div className="ts-share-success" role="status">
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
              <CheckCircle2 size={15} aria-hidden="true" />
              <span>
                {result.task !== undefined
                  ? `已转为任务卡「${result.task.title}」并挂接共享上下文`
                  : result.deliveredChatId !== undefined
                    ? '已将共享上下文发送至目标对话'
                    : '已将共享上下文写入目标位置'}
              </span>
            </div>
            <div className="ts-share-success__actions">
              {result.deliveredChatId !== undefined ? (
                <button
                  type="button"
                  className="ts-btn-xs ts-btn-xs--primary"
                  onClick={() => {
                    const targetId = result.deliveredChatId!;
                    onClose();
                    if (onOpenChat !== undefined) onOpenChat(targetId);
                    else dispatchTaskSpaceNavigate({ kind: 'chat', chatId: targetId });
                  }}
                >
                  <ExternalLink size={12} aria-hidden="true" />
                  <span>打开目标对话</span>
                </button>
              ) : null}
              {result.share.projectKey !== null ? (
                <button
                  type="button"
                  className="ts-btn-xs"
                  onClick={() => {
                    const targetProject = result.share.projectKey!;
                    onClose();
                    dispatchTaskSpaceNavigate({ kind: 'board', project: targetProject });
                  }}
                >
                  <ExternalLink size={12} aria-hidden="true" />
                  <span>打开项目任务空间</span>
                </button>
              ) : null}
            </div>
          </div>
        ) : (
          <>
            <div className="ts-field">
              <label className="ts-field__label" htmlFor="ts-share-title">
                分享标题
              </label>
              <input
                id="ts-share-title"
                type="text"
                name="shareTitle"
                autoComplete="off"
                className="ts-input"
                value={shareTitle}
                maxLength={160}
                onChange={(event) => setShareTitle(event.target.value)}
              />
            </div>

            <div className="ts-share-tabs" role="tablist" aria-label="分享模式">
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'selected_turns'}
                className={`ts-share-tab${mode === 'selected_turns' ? ' is-active' : ''}`}
                onClick={() => setMode('selected_turns')}
              >
                <span className="ts-share-tab__title">勾选原话合并转发</span>
                <span className="ts-share-tab__desc">精选关键轮次原文直传</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'summary_and_index'}
                className={`ts-share-tab${mode === 'summary_and_index' ? ' is-active' : ''}`}
                onClick={() => setMode('summary_and_index')}
              >
                <span className="ts-share-tab__title">精炼总结 + 按需回搜</span>
                <span className="ts-share-tab__desc">默认仅传摘要，按需检索原对话</span>
              </button>
            </div>

            {mode === 'selected_turns' ? (
              <div className="ts-field" role="tabpanel" aria-label="勾选原话合并转发">
                <div className="ts-turns-toolbar">
                  <div className="ts-turns-toolbar__search">
                    <input
                      type="search"
                      name="turnFilter"
                      autoComplete="off"
                      className="ts-input"
                      aria-label="按关键词筛选轮次"
                      placeholder="按关键词筛选对话轮次…"
                      value={turnFilter}
                      onChange={(event) => setTurnFilter(event.target.value)}
                    />
                  </div>
                  <button type="button" className="ts-btn-xs" onClick={selectRecentThree}>
                    最近 3 轮
                  </button>
                  <button type="button" className="ts-btn-xs" onClick={selectAllTurns}>
                    全选
                  </button>
                  <button type="button" className="ts-btn-xs" onClick={clearSelectedTurns}>
                    清空
                  </button>
                  <span className="ts-share-card__sub">
                    已选 {selectedTurns.size} / {preview?.turns.length ?? 0} 轮
                  </span>
                </div>

                {filteredTurns.length === 0 ? (
                  <p className="ts-blackboard-empty">没有符合条件的对话轮次。</p>
                ) : (
                  <div className="ts-turns-list">
                    {filteredTurns.map((turn) => {
                      const checked = selectedTurns.has(turn.turnIndex);
                      const expanded = expandedTurnIndices.has(turn.turnIndex);
                      const isLong = Array.from(turn.assistantText).length > 220;
                      return (
                        <div
                          key={turn.turnIndex}
                          className={`ts-turn-option${checked ? ' is-selected' : ''}`}
                        >
                          <input
                            type="checkbox"
                            aria-label={`选择第 ${turn.turnIndex} 轮`}
                            checked={checked}
                            onChange={() => toggleTurn(turn.turnIndex)}
                            style={{ marginTop: 3 }}
                          />
                          <div
                            className="ts-turn-option__content"
                            onClick={() => toggleTurn(turn.turnIndex)}
                          >
                            <div className="ts-turn-option__head">
                              <span>第 {turn.turnIndex} 轮</span>
                              {isLong ? (
                                <button
                                  type="button"
                                  className="ts-btn-xs"
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    toggleExpandTurn(turn.turnIndex);
                                  }}
                                >
                                  {expanded ? '收起全文' : '展开全文'}
                                </button>
                              ) : null}
                            </div>
                            <p className="ts-turn-option__text">
                              <strong>用户：</strong>
                              {truncatePreview(turn.userText, 180)}
                            </p>
                            <p className="ts-turn-option__assistant">
                              <strong>助手：</strong>
                              {expanded
                                ? turn.assistantText
                                : truncatePreview(turn.assistantText, 220)}
                            </p>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : (
              <div className="ts-field" role="tabpanel" aria-label="精炼总结与回搜授权">
                <label className="ts-field__label" htmlFor="ts-share-summary">
                  摘要内容（可按需修订）
                </label>
                <textarea
                  id="ts-share-summary"
                  name="summaryMarkdown"
                  className="ts-textarea"
                  rows={5}
                  value={summaryMarkdown}
                  placeholder="输入要共享的精炼结论、背景与关键决策…"
                  onChange={(event) => setSummaryMarkdown(event.target.value)}
                />
                <label className="ts-checkbox-row">
                  <input
                    type="checkbox"
                    checked={searchable}
                    onChange={(event) => setSearchable(event.target.checked)}
                  />
                  <span>授权目标按需检索本对话脱敏原文（可随时吊销）</span>
                </label>
              </div>
            )}

            <div className="ts-field">
              <span className="ts-field__label">投递目标</span>
              <div className="ts-target-grid" role="group" aria-label="投递目标">
                <button
                  type="button"
                  className={`ts-pill-choice${targetChoice === 'blackboard' ? ' is-selected' : ''}`}
                  aria-pressed={targetChoice === 'blackboard'}
                  onClick={() => setTargetChoice('blackboard')}
                >
                  钉入项目共享黑板
                </button>
                <button
                  type="button"
                  className={`ts-pill-choice${targetChoice === 'task' ? ' is-selected' : ''}`}
                  aria-pressed={targetChoice === 'task'}
                  onClick={() => setTargetChoice('task')}
                >
                  挂到任务卡下
                </button>
                <button
                  type="button"
                  className={`ts-pill-choice${targetChoice === 'new_task' ? ' is-selected' : ''}`}
                  aria-pressed={targetChoice === 'new_task'}
                  onClick={() => setTargetChoice('new_task')}
                >
                  转为项目「待规划」任务卡
                </button>
                <button
                  type="button"
                  className={`ts-pill-choice${targetChoice === 'chat' ? ' is-selected' : ''}`}
                  aria-pressed={targetChoice === 'chat'}
                  onClick={() => setTargetChoice('chat')}
                >
                  转发给另一个对话
                </button>
              </div>
            </div>

            {targetChoice === 'blackboard' ||
            targetChoice === 'task' ||
            targetChoice === 'new_task' ? (
              <div className="ts-field">
                <span className="ts-field__label">目标项目</span>
                {projectOptions.length > 0 ? (
                  <StudioSelect
                    ariaLabel="选择目标项目"
                    size="sm"
                    options={projectOptions}
                    value={selectedProject}
                    onChange={(value) => {
                      setSelectedProject(value);
                      setCustomProjectPath('');
                    }}
                    placeholder="选择一个项目…"
                  />
                ) : null}
                <input
                  type="text"
                  name="customProjectPath"
                  autoComplete="off"
                  className="ts-input"
                  aria-label="或输入项目绝对路径"
                  placeholder={
                    projectOptions.length > 0
                      ? '或输入其他项目绝对路径（可选）'
                      : '输入目标项目绝对路径，例如 /repos/demo'
                  }
                  value={customProjectPath}
                  onChange={(event) => setCustomProjectPath(event.target.value)}
                />
              </div>
            ) : null}

            {targetChoice === 'task' ? (
              <div className="ts-field">
                <span className="ts-field__label">选择任务卡</span>
                <StudioSelect
                  ariaLabel="选择目标任务卡"
                  size="sm"
                  options={taskOptions}
                  value={selectedTaskId}
                  onChange={setSelectedTaskId}
                  disabled={loadingTasks || effectiveProject === ''}
                  placeholder={loadingTasks ? '正在加载任务卡…' : '选择要挂接的任务卡…'}
                  emptyMessage="该项目暂无活跃任务卡"
                />
              </div>
            ) : null}

            {targetChoice === 'new_task' ? (
              <div className="ts-field-row">
                <div className="ts-field">
                  <label className="ts-field__label" htmlFor="ts-share-new-task-title">
                    新建任务卡标题
                  </label>
                  <input
                    id="ts-share-new-task-title"
                    type="text"
                    name="newTaskTitle"
                    autoComplete="off"
                    className="ts-input"
                    value={newTaskTitle}
                    maxLength={160}
                    onChange={(event) => setNewTaskTitle(event.target.value)}
                  />
                </div>
                <div className="ts-field">
                  <span className="ts-field__label">任务分类</span>
                  <div className="ts-pill-group" role="group" aria-label="新建任务分类">
                    {TASK_CATEGORIES.map((category) => (
                      <button
                        key={category}
                        type="button"
                        className={`ts-pill-choice${
                          newTaskCategory === category ? ' is-selected' : ''
                        }`}
                        aria-pressed={newTaskCategory === category}
                        onClick={() => setNewTaskCategory(category)}
                      >
                        {TASK_CATEGORY_LABELS[category]}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            ) : null}

            {targetChoice === 'chat' ? (
              <div className="ts-field">
                <div className="ts-pill-group" role="group" aria-label="目标对话方式">
                  <button
                    type="button"
                    className={`ts-pill-choice${
                      chatSubMode === 'existing_chat' ? ' is-selected' : ''
                    }`}
                    aria-pressed={chatSubMode === 'existing_chat'}
                    onClick={() => setChatSubMode('existing_chat')}
                  >
                    已有活跃对话
                  </button>
                  <button
                    type="button"
                    className={`ts-pill-choice${
                      chatSubMode === 'new_role_chat' ? ' is-selected' : ''
                    }`}
                    aria-pressed={chatSubMode === 'new_role_chat'}
                    onClick={() => setChatSubMode('new_role_chat')}
                  >
                    新建目标角色对话
                  </button>
                </div>
                {chatSubMode === 'existing_chat' ? (
                  <StudioSelect
                    ariaLabel="选择已有目标对话"
                    size="sm"
                    options={activeOtherChatOptions}
                    value={targetChatId}
                    onChange={setTargetChatId}
                    placeholder="选择目标对话…"
                    emptyMessage="没有其他活跃对话"
                  />
                ) : (
                  <StudioSelect
                    ariaLabel="选择新建对话的角色"
                    size="sm"
                    options={activeRoleOptions}
                    value={targetRoleId}
                    onChange={setTargetRoleId}
                    placeholder="选择接收分享的角色…"
                    emptyMessage="没有可用角色"
                  />
                )}
                <div className="ts-field" style={{ marginTop: 8 }}>
                  <span className="ts-field__label">送达方式</span>
                  <div className="ts-pill-group" role="group" aria-label="目标对话送达方式">
                    <button
                      type="button"
                      className={`ts-pill-choice${
                        chatDeliveryMode === 'stage_draft' ? ' is-selected' : ''
                      }`}
                      aria-pressed={chatDeliveryMode === 'stage_draft'}
                      onClick={() => setChatDeliveryMode('stage_draft')}
                    >
                      放入目标输入框补充指令
                    </button>
                    <button
                      type="button"
                      className={`ts-pill-choice${
                        chatDeliveryMode === 'send_now' ? ' is-selected' : ''
                      }`}
                      aria-pressed={chatDeliveryMode === 'send_now'}
                      onClick={() => setChatDeliveryMode('send_now')}
                    >
                      直接后台发送
                    </button>
                  </div>
                </div>
                {chatDeliveryMode === 'send_now' ? (
                  <div className="ts-field" style={{ marginTop: 6 }}>
                    <label className="ts-field__label" htmlFor="ts-share-delivery-note">
                      附言说明（可选）
                    </label>
                    <input
                      id="ts-share-delivery-note"
                      type="text"
                      name="chatDeliveryNote"
                      autoComplete="off"
                      className="ts-input"
                      maxLength={2000}
                      placeholder="例如：帮我接着排查这里的超时问题…"
                      value={chatDeliveryNote}
                      onChange={(event) => setChatDeliveryNote(event.target.value)}
                    />
                  </div>
                ) : null}
              </div>
            ) : null}

            {submitError !== null ? (
              <p className="form-error" role="alert">
                分享失败：{submitError}
              </p>
            ) : null}
          </>
        )}
      </div>
    </Dialog>
  );
}

export interface ShareConversationTriggerProps {
  readonly chatId: string;
  readonly chatTitle: string;
  readonly chatDirectory?: string | null;
  readonly chats?: readonly ChatSummary[];
  readonly onOpenChat?: (chatId: string) => void;
}

export function ShareConversationTrigger({
  chatId,
  chatTitle,
  chatDirectory,
  chats,
  onOpenChat
}: ShareConversationTriggerProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="ts-share-trigger"
        aria-label="分享对话"
        aria-haspopup="dialog"
        aria-expanded={open}
        title="分享 / 转发对话到黑板、任务卡或其他对话"
        onClick={() => setOpen(true)}
      >
        <Share2 size={14} aria-hidden="true" />
        <span className="ts-share-trigger__label">分享</span>
      </button>
      {open ? (
        <ShareConversationModal
          chatId={chatId}
          chatTitle={chatTitle}
          chatDirectory={chatDirectory}
          knownChats={chats}
          onClose={() => {
            setOpen(false);
            window.requestAnimationFrame(() => triggerRef.current?.focus());
          }}
          onOpenChat={onOpenChat}
        />
      ) : null}
    </>
  );
}
